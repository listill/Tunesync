import crypto from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { getCurrentUserId } from './user-context.js';
import type {
  AiCuratedDroppedItemDto,
  AiCuratedDroppedReason,
  AiCuratedExportRecordDto,
  AiCuratedPlaylistDto,
  AiCuratedPlaylistStatus,
  AiCuratedTrackDto,
  AiCuratorFiltersDto,
  AiCuratorLibraryBlend,
  AiCuratorStatusDto,
  AiCuratorVersionPref,
  CanonicalTrack,
  DailyDiscoveryTrackLinkDto,
  Platform,
} from '@tunesync/shared';
import { fetchWithRetry, type AccountContext, type AdapterRegistry, type PlatformCredentials } from '../adapters/index.js';
import { aiCuratedPlaylists, platformAccounts, type DbContext } from '../db/index.js';
import { classifyTrackByRules, toSimplifiedChinese } from './classifier/rules.js';
import {
  DailyDiscoveryError,
  DailyDiscoveryService,
  isProtectedSystemFavoritePlaylist,
  makeDiscoveryTrackKey,
  normalizeArtistKey,
  normalizeDiscoveryToken,
} from './daily-discovery.js';
import { buildLibraryIndex } from './library.js';
import { matchTrackAcrossPlatforms } from './matcher.js';
import { prematchFreeMetadata } from './prematch.js';
import type { SyncService } from './sync-engine.js';

const QQ_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const PLATFORM_LABELS_ZH: Partial<Record<Platform, string>> = {
  qqmusic: 'QQ 音乐',
  netease: '网易云音乐',
  spotify: 'Spotify',
  apple_music: 'Apple Music',
  youtube_music: 'YouTube Music',
  deezer: 'Deezer',
  tidal: 'Tidal',
  qobuz: 'Qobuz',
  navidrome: 'Navidrome',
  jellyfin: 'Jellyfin',
  plex: 'Plex',
};

function formatPlatformNames(platforms: Platform[]): string {
  return platforms.map((p) => PLATFORM_LABELS_ZH[p] || p).join('、');
}

const VALID_VERIFY_PLATFORMS = new Set<Platform>([
  'qqmusic',
  'netease',
  'spotify',
  'apple_music',
  'youtube_music',
  'deezer',
  'tidal',
  'qobuz',
  'navidrome',
  'jellyfin',
  'plex',
]);

function getQQApiBase(): string {
  return (process.env.QQ_DISCOVERY_API_BASE || 'https://u6.y.qq.com').replace(/\/+$/, '');
}

function getDeezerDiscoveryBase(): string {
  return (process.env.DEEZER_API_BASE || 'https://api.deezer.com').replace(/\/+$/, '');
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function hasCjkChars(text: string): boolean {
  return /[\u3400-\u9fff]/.test(text);
}

function hasKanaChars(text: string): boolean {
  return /[\u3040-\u30ff]/.test(text);
}

function hasHangulChars(text: string): boolean {
  return /[\uac00-\ud7af]/.test(text);
}

interface RawLlmCuratedTrack {
  title: string;
  artist: string;
  reason: string;
  eraTag?: string;
  genreTag?: string;
}

interface RawLlmCurationOutput {
  playlistTitle: string;
  playlistDescription: string;
  tasteAnalysis: string;
  tracks: RawLlmCuratedTrack[];
}

interface VerifiedCatalogCandidate {
  title: string;
  subtitle?: string;
  artists: string[];
  album?: string;
  durationMs?: number;
  isrc?: string;
  coverUrl?: string;
  previewUrl?: string;
  unavailable?: boolean;
  platformLinks: Partial<Record<Platform, DailyDiscoveryTrackLinkDto>>;
}

interface CandidateVerifyOutcome {
  verified: VerifiedCatalogCandidate | null;
  dropReason?: AiCuratedDroppedReason;
  dropDetail?: string;
  checkedPlatforms: Platform[];
}

function isAlwaysJunkTrack(
  title: string,
  subtitle?: string,
  album?: string,
  allowInstrumental = false,
  artists?: string[],
  allowEnsemble = false,
): boolean {
  if (
    !allowEnsemble &&
    artists &&
    (artists.length >= 5 ||
      artists.some((a) => /^(群星|华语群星|群星合唱|various\s*artists?)$/i.test(a.trim())))
  ) {
    return true;
  }
  const combined = `${title} ${subtitle ?? ''} ${album ?? ''}`;
  if (/伴奏|卡拉OK|消音|karaoke|backing\s*track|铃声|ringtone|和声伴奏|试听版|降调|升调|sped\s*up|slowed\s*\+?\s*reverb|8d环绕|翻唱/i.test(combined)) {
    return true;
  }
  if (!allowInstrumental && /纯音乐|instrumental|钢琴伴奏|演奏版/i.test(combined)) {
    return true;
  }
  return false;
}

function scoreCandidateForVersionPref(
  cand: VerifiedCatalogCandidate,
  versionPref: AiCuratorVersionPref,
  allowInstrumental: boolean,
  allowEnsemble = false,
): number {
  if (isAlwaysJunkTrack(cand.title, cand.subtitle, cand.album, allowInstrumental, cand.artists, allowEnsemble)) {
    return -100;
  }
  if (cand.durationMs && (cand.durationMs < 60_000 || cand.durationMs > 12 * 60 * 1000)) {
    return -50;
  }
  const combined = `${cand.title} ${cand.subtitle ?? ''} ${cand.album ?? ''}`;
  const cls = classifyTrackByRules({
    platform: 'qqmusic',
    trackId: 'curate-probe',
    title: cand.title,
    subtitle: cand.subtitle,
    artists: cand.artists,
    album: cand.album,
    durationMs: cand.durationMs,
  });
  const isLive =
    cls.versionType === 'LIVE' ||
    /尊享会|演唱会|音乐会|现场版|\blive\b/i.test(combined);
  const isRemix =
    cls.versionType === 'REMIX' ||
    /\bremix\b|\bdj\b|电音版|串烧|慢摇/i.test(combined);
  const isAcoustic =
    /\bacoustic\b|\bunplugged\b|不插电|木吉他版/i.test(combined);
  const isInstrumental = cls.versionType === 'INSTRUMENTAL';

  if (isInstrumental && !allowInstrumental) return -100;

  if (versionPref === 'STUDIO') {
    if (isLive || isRemix || isAcoustic) return -30;
    return 10;
  }
  if (versionPref === 'LIVE') {
    if (isRemix) return -30;
    return isLive ? 15 : 5;
  }
  if (versionPref === 'DJ_REMIX') {
    if (isLive) return -10;
    return isRemix ? 15 : 5;
  }
  if (versionPref === 'ACOUSTIC') {
    if (isRemix) return -25;
    return isAcoustic ? 15 : isLive ? 4 : 7;
  }
  // ANY
  return isRemix ? 3 : 8;
}

function stripTrailingParens(raw: string): string {
  return raw.replace(/\s*[\(\[（【][^)\]）】]*[\)\]）】]\s*$/g, '').trim();
}

function titlesMatchCurated(wantedTitle: string, actualTitle: string): boolean {
  const w = normalizeDiscoveryToken(wantedTitle);
  const a = normalizeDiscoveryToken(actualTitle);
  if (!w || !a) return false;
  if (w === a) return true;
  const wBase = normalizeDiscoveryToken(stripTrailingParens(wantedTitle));
  const aBase = normalizeDiscoveryToken(stripTrailingParens(actualTitle));
  if (wBase && aBase && wBase === aBase) return true;
  if (w.length >= 2 && a.length >= 2 && (a.startsWith(w) || w.startsWith(a))) {
    const ratio = Math.min(w.length, a.length) / Math.max(w.length, a.length);
    if (ratio >= 0.72) return true;
  }
  return false;
}

function artistsMatchCurated(wantedArtist: string, actualArtists: string[]): boolean {
  const wantedParts = wantedArtist
    .split(/[/,&、×xX]|(?:\s+feat\.?\s+)|(?:\s+ft\.?\s+)/i)
    .map((s) => normalizeArtistKey(s))
    .filter(Boolean);
  if (wantedParts.length === 0) return false;

  const actualNorms = actualArtists.map((a) => normalizeArtistKey(a)).filter(Boolean);
  if (actualNorms.length === 0) return false;

  for (const w of wantedParts) {
    for (const a of actualNorms) {
      if (a === w) return true;
      if (w.length >= 2 && a.length >= 2 && (a.includes(w) || w.includes(a))) {
        const ratio = Math.min(w.length, a.length) / Math.max(w.length, a.length);
        if (ratio >= 0.65) return true;
      }
    }
  }
  return false;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const cleaned = raw
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  const start = cleaned.indexOf('{');
  const end = cleaned.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  const slice = cleaned.slice(start, end + 1);
  try {
    return JSON.parse(slice) as Record<string, unknown>;
  } catch {
    // Attempt forgiving cleanup of trailing commas before ] or }
    const noTrailingComma = slice.replace(/,\s*([}\]])/g, '$1');
    try {
      return JSON.parse(noTrailingComma) as Record<string, unknown>;
    } catch {
      return null;
    }
  }
}

export class AiCuratorService {
  constructor(
    private readonly ctx: DbContext,
    private readonly adapters: AdapterRegistry,
    private readonly syncService: SyncService,
    private readonly dailyDiscoveryService: DailyDiscoveryService,
  ) {
    // Recover any stale GENERATING records left behind by a previous server restart
    try {
      this.ctx.db
        .update(aiCuratedPlaylists)
        .set({
          status: 'FAILED',
          progressMessage: null,
          errorMessage: '服务已重启，上次后台生成任务已中断，请重新生成。',
        })
        .where(eq(aiCuratedPlaylists.status, 'GENERATING'))
        .run();
    } catch {
      // ignore during early init
    }
  }

  private requireCloudLlm(): { baseUrl: string; model: string; apiKey?: string } {
    const full = this.syncService.getAiSettings();
    const cloud = full.cloud;
    const baseUrl = cloud?.baseUrl?.trim() || '';
    const model = cloud?.model?.trim() || '';
    if (!cloud?.enabled || !baseUrl || !model) {
      throw new DailyDiscoveryError(
        '「AI 灵感歌单」强制要求启用外部云端大模型（OpenAI 兼容 API），本地小模型无法保证乐库知识与选曲品质。请先前往「系统设置 -> AI 设置」开启并配置云端大模型后再试。',
        400,
      );
    }
    return {
      baseUrl: baseUrl.replace(/\/+$/, ''),
      model,
      ...(cloud.apiKey?.trim() ? { apiKey: cloud.apiKey.trim() } : {}),
    };
  }

  private buildLibraryDna() {
    const affinity = this.dailyDiscoveryService.computeArtistAffinities(60);
    const lib = buildLibraryIndex(this.ctx);

    let cjkCount = 0;
    let jpCount = 0;
    let krCount = 0;
    let westernCount = 0;
    const sampleTracks: string[] = [];
    const seenSampleArtists = new Set<string>();

    // Prefer starred entries first for richer personal taste signal
    const sortedEntries = [...lib.entries].sort((a, b) => {
      if (a.dto.starred !== b.dto.starred) return a.dto.starred ? -1 : 1;
      return b.platforms.size - a.platforms.size;
    });

    for (const entry of sortedEntries) {
      const title = entry.dto.title?.trim() || '';
      const artist = entry.dto.artists[0]?.trim() || '';
      const text = `${title} ${artist}`;
      if (hasKanaChars(text)) jpCount += 1;
      else if (hasHangulChars(text)) krCount += 1;
      else if (hasCjkChars(text)) cjkCount += 1;
      else if (/[a-zA-Z]/.test(text)) westernCount += 1;

      const aKey = normalizeArtistKey(artist);
      if (sampleTracks.length < 18 && title && artist && !seenSampleArtists.has(aKey)) {
        seenSampleArtists.add(aKey);
        sampleTracks.push(`${title} - ${artist}`);
      }
    }

    const totalLang = Math.max(1, cjkCount + jpCount + krCount + westernCount);
    const langParts: string[] = [];
    const addPct = (label: string, n: number) => {
      const pct = Math.round((n / totalLang) * 100);
      if (pct >= 5) langParts.push(`${label} ${pct}%`);
    };
    addPct('华语', cjkCount);
    addPct('欧美', westernCount);
    addPct('日系', jpCount);
    addPct('韩语', krCount);
    const languageSummary = langParts.join(' · ') || '多元曲库';

    const topArtists = affinity.artists
      .filter((a) => !a.blocked)
      .slice(0, 18);

    return {
      affinity,
      totalTracks: lib.entries.length,
      topArtists,
      sampleTracks,
      languageSummary,
    };
  }

  getStatus(): AiCuratorStatusDto {
    const full = this.syncService.getAiSettings();
    const cloud = full.cloud;
    const cloudReady = Boolean(cloud?.enabled && cloud.baseUrl?.trim() && cloud.model?.trim());
    const dna = this.buildLibraryDna();
    return {
      cloudReady,
      cloudModel: cloudReady ? cloud!.model.trim() : null,
      cloudBaseUrl: cloudReady ? cloud!.baseUrl.trim() : null,
      totalLibraryTracks: dna.totalTracks,
      topArtists: dna.topArtists.slice(0, 10).map((a) => a.name),
      languageSummary: dna.languageSummary,
    };
  }

  private mapRow(row: typeof aiCuratedPlaylists.$inferSelect): AiCuratedPlaylistDto {
    const rawStatus = row.status;
    const status: AiCuratedPlaylistStatus =
      rawStatus === 'GENERATING' || rawStatus === 'FAILED' ? rawStatus : 'READY';
    return {
      id: row.id,
      status,
      progressMessage: row.progressMessage ?? null,
      errorMessage: row.errorMessage ?? null,
      title: row.title === 'AI 灵感歌单生成中...' ? '' : row.title,
      description: row.description,
      tasteAnalysis: row.tasteAnalysis,
      modelName: row.modelName,
      filters: safeParseJson<AiCuratorFiltersDto>(row.filtersJson, {
        languages: [],
        eras: [],
        genres: [],
        moods: [],
        versionPref: 'STUDIO',
        libraryBlend: 'balanced',
        excludeLibrary: true,
        trackCount: 20,
      }),
      requestedCount: row.requestedCount,
      verifiedCount: row.verifiedCount,
      droppedUnverifiedCount: row.droppedUnverifiedCount,
      droppedCandidates: safeParseJson<AiCuratedDroppedItemDto[]>(row.droppedCandidatesJson, []),
      tracks: safeParseJson<AiCuratedTrackDto[]>(row.tracksJson, []),
      exportedTargets: safeParseJson<AiCuratedExportRecordDto[]>(row.exportedTargetsJson, []),
      createdAt: row.createdAt,
    };
  }

  listHistory(limit = 30): AiCuratedPlaylistDto[] {
    const safeLimit = Math.max(1, Math.min(60, limit));
    const rows = this.ctx.db
      .select()
      .from(aiCuratedPlaylists)
      .where(eq(aiCuratedPlaylists.userId, getCurrentUserId()))
      .orderBy(desc(aiCuratedPlaylists.createdAt))
      .limit(safeLimit)
      .all();
    return rows.map((r) => this.mapRow(r));
  }

  getById(id: string): AiCuratedPlaylistDto | null {
    const row = this.ctx.db
      .select()
      .from(aiCuratedPlaylists)
      .where(and(eq(aiCuratedPlaylists.id, id), eq(aiCuratedPlaylists.userId, getCurrentUserId())))
      .get();
    return row ? this.mapRow(row) : null;
  }

  deletePlaylist(id: string): boolean {
    const res = this.ctx.db
      .delete(aiCuratedPlaylists)
      .where(and(eq(aiCuratedPlaylists.id, id), eq(aiCuratedPlaylists.userId, getCurrentUserId())))
      .run();
    return res.changes > 0;
  }

  private async callCloudLlmCurator(params: {
    cloud: { baseUrl: string; model: string; apiKey?: string };
    filters: AiCuratorFiltersDto;
    dna: ReturnType<AiCuratorService['buildLibraryDna']>;
    blockedArtists: string[];
    recentExcludedTracks: string[];
    onStreamProgress?: (draftedCount: number) => void;
  }): Promise<RawLlmCurationOutput> {
    const { cloud, filters, dna, blockedArtists, recentExcludedTracks, onStreamProgress } = params;
    const oversampleCount = Math.min(40, Math.max(filters.trackCount + 5, Math.ceil(filters.trackCount * 1.3)));

    const blendText: Record<AiCuratorLibraryBlend, string> = {
      close: '深度贴合用户现有曲库品味（70% 贴近曲库常见流派/年代/声线气质 + 30% 温和拓展）',
      balanced: '平衡探索（50% 延续曲库听感基因 + 50% 带来新鲜未听过的宝藏歌手与好歌）',
      adventurous: '大胆破圈发现新大陆（20% 保留潜意识审美底色 + 80% 探索全新歌手、小众神曲与惊喜曲风）',
    };

    const versionText: Record<AiCuratorVersionPref, string> = {
      STUDIO: '严格优先正式录音室原版（不要伴奏、不要翻唱、不要 Live 现场版、不要 DJ 串烧）',
      LIVE: '优先推荐经典的现场 Live / 演唱会 / 音乐节名场面版本（或极具现场感染力的曲目）',
      DJ_REMIX: '偏好节奏感强、适合舞动或电子 Remix / DJ 氛围的曲目',
      ACOUSTIC: '偏好不插电 Acoustic / 抒情木吉他 / 钢琴人声等细腻温暖版本',
      ANY: '版本不限（录音室、经典现场均可，但严禁伴奏、卡拉OK与低质翻唱）',
    };

    const topArtistsLine =
      dna.topArtists.length > 0
        ? dna.topArtists
            .slice(0, 15)
            .map(
              (a) =>
                `${a.name}(${a.trackCount}首${a.sampleTitles.length ? `: ${a.sampleTitles.slice(0, 2).join('、')}` : ''})`,
            )
            .join('；')
        : '曲库暂无记录（请按用户所选维度做高质量精选）';

    const sampleTracksLine =
      dna.sampleTracks.length > 0 ? dna.sampleTracks.slice(0, 14).join(' / ') : '无';

    const userPrompt = [
      `请作为资深音乐策展人，结合用户的曲库 DNA 与本次探索偏好，策划一张令人耳目一新的歌单。`,
      ``,
      `【用户当前曲库画像】`,
      `- 曲库规模：${dna.totalTracks} 首（语种分布：${dna.languageSummary}）`,
      `- 常听高关注歌手：${topArtistsLine}`,
      `- 代表收藏曲目抽样：${sampleTracksLine}`,
      `- 禁止出现的歌手黑名单：${blockedArtists.slice(0, 30).join('、') || '无'}`,
      ``,
      `【本次灵感探索维度】`,
      `- 期望语种/地区：${filters.languages.length > 0 ? filters.languages.join('、') : '不限（顺应曲库偏好）'}`,
      `- 期望年代：${filters.eras.length > 0 ? filters.eras.join('、') : '不限'}`,
      `- 期望曲风/流派：${filters.genres.length > 0 ? filters.genres.join('、') : '不限（结合曲库延伸）'}`,
      `- 期望情绪/场景：${filters.moods.length > 0 ? filters.moods.join('、') : '不限'}`,
      `- 版本偏好：${versionText[filters.versionPref]}`,
      `- 曲库贴合度：${blendText[filters.libraryBlend]}`,
      `- 是否排除用户曲库已有歌曲：${filters.excludeLibrary ? '是，请尽量推荐用户没听过的新歌/遗珠，不要重复上面抽样里的歌' : '否，允许少量经典呼应'}`,
      ...(recentExcludedTracks.length > 0
        ? [
            `- 刚刚推荐过（本次「再来一批」严禁重复的歌）：${recentExcludedTracks.slice(0, 45).join(' / ')}`,
          ]
        : []),
      ...(filters.customPrompt?.trim()
        ? [`- 用户补充灵感描述：「${filters.customPrompt.trim()}」`]
        : []),
      ``,
      `【硬性质量与格式要求】`,
      `1. 请输出 ${oversampleCount} 首候选曲目（系统将逐首去真实音乐平台核验，多余曲目用于剔除无版权曲后凑齐 ${filters.trackCount} 首）。`,
      `2. 每一首歌的 title 与 artist 必须是 100% 真实存在、正式发行过的原唱作品；严禁编造歌名、严禁张冠李戴、严禁推荐无名翻唱或山寨账号。`,
      `3. 同一位歌手最多出现 2 首，优先个人独唱或经典双人合唱，尽量避免晚会群星大合唱/综艺多人主题曲，注重整张歌单的氛围连贯性与惊喜感。`,
      `4. 严格只输出一个合法 JSON 对象（不要输出任何解释或 markdown 之外的文字）：`,
      `{"playlistTitle":"不超过18字的精美中文歌单标题","playlistDescription":"不超过55字的歌单导语","tasteAnalysis":"不超过80字的品味分析与选曲思路","tracks":[{"title":"官方原曲名","artist":"原唱歌手或乐队","reason":"不超过28字的推荐理由","eraTag":"如2000s/2010s/2020s","genreTag":"如华语R&B/City Pop"}]}`,
    ].join('\n');

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (cloud.apiKey) {
      headers.Authorization = `Bearer ${cloud.apiKey}`;
    }

    const endpoint = cloud.baseUrl.endsWith('/v1')
      ? `${cloud.baseUrl}/chat/completions`
      : `${cloud.baseUrl}/v1/chat/completions`;

    const messages = [
      {
        role: 'system',
        content:
          'You are an expert music curator with deep knowledge of Mandopop, Cantopop, J-Pop, K-Pop, Western pop, rock, R&B, City Pop, folk, electronic, and film soundtracks. Output ONLY valid JSON matching the exact schema requested. Every track title and artist MUST be a real, officially released song by the original artist. Never invent song titles.',
      },
      { role: 'user', content: userPrompt },
    ];

    const sendChatRequest = async (useStream: boolean): Promise<Response> => {
      try {
        return await fetchWithRetry(
          endpoint,
          {
            method: 'POST',
            headers,
            body: JSON.stringify({
              model: cloud.model,
              temperature: 0.75,
              stream: useStream,
              messages,
            }),
          },
          { retries: 0, timeoutMs: 180_000, retryOn5xx: false },
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/timeout|aborted/i.test(msg)) {
          throw new DailyDiscoveryError(
            '云端大模型响应超时，请稍后重试或适当减少生成曲目数',
            504,
          );
        }
        throw err;
      }
    };

    let res = await sendChatRequest(true);
    if (res.status === 400) {
      const errPreview = await res.text().catch(() => '');
      if (/stream/i.test(errPreview)) {
        res = await sendChatRequest(false);
      } else {
        throw new DailyDiscoveryError(
          `云端大模型接口调用失败 (HTTP 400): ${errPreview.slice(0, 180) || '请检查系统设置中的 API Base URL、Model 与 API Key'}`,
          502,
        );
      }
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new DailyDiscoveryError(
        `云端大模型接口调用失败 (HTTP ${res.status}): ${errText.slice(0, 180) || '请检查系统设置中的 API Base URL、Model 与 API Key'}`,
        502,
      );
    }

    const contentType = (res.headers.get('content-type') || '').toLowerCase();
    let content = '';

    if (contentType.includes('text/event-stream') && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let lastReportedDrafts = 0;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';

          for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) continue;
            const payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              const chunk = JSON.parse(payload) as {
                choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>;
                error?: { message?: string };
              };
              if (chunk.error?.message) {
                throw new DailyDiscoveryError(`云端大模型返回错误：${chunk.error.message}`, 502);
              }
              const delta = chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content;
              if (delta) {
                content += delta;
                if (onStreamProgress) {
                  const drafted = (content.match(/"title"\s*:/g) ?? []).length;
                  if (drafted >= lastReportedDrafts + 4) {
                    lastReportedDrafts = drafted;
                    onStreamProgress(drafted);
                  }
                }
              }
            } catch (parseErr) {
              if (parseErr instanceof DailyDiscoveryError) throw parseErr;
              // ignore non-JSON SSE keepalive fragments
            }
          }
        }
      } catch (err) {
        if (err instanceof DailyDiscoveryError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (/timeout|aborted/i.test(msg)) {
          throw new DailyDiscoveryError(
            '云端大模型响应超时，请稍后重试或适当减少生成曲目数',
            504,
          );
        }
        throw err;
      } finally {
        reader.releaseLock();
      }
      content = content.trim();
    } else {
      const rawText = await res.text();
      if (rawText.trimStart().startsWith('data:')) {
        for (const rawLine of rawText.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line.startsWith('data:')) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const chunk = JSON.parse(payload) as {
              choices?: Array<{ delta?: { content?: string }; message?: { content?: string } }>;
            };
            const delta = chunk.choices?.[0]?.delta?.content ?? chunk.choices?.[0]?.message?.content;
            if (delta) content += delta;
          } catch {
            // skip malformed SSE fragment
          }
        }
        content = content.trim();
      } else {
        const json = safeParseJson<{
          choices?: Array<{ message?: { content?: string } }>;
          error?: { message?: string };
        }>(rawText, {});
        if (json.error?.message) {
          throw new DailyDiscoveryError(`云端大模型返回错误：${json.error.message}`, 502);
        }
        content = json.choices?.[0]?.message?.content?.trim() || '';
      }
    }

    const parsed = extractJsonObject(content);
    if (!parsed || !Array.isArray(parsed.tracks)) {
      throw new DailyDiscoveryError(
        '云端大模型未能返回可解析的 JSON 歌单结果，请稍后重试或更换更稳定的模型',
        502,
      );
    }

    const rawTracks: RawLlmCuratedTrack[] = [];
    for (const item of parsed.tracks as Array<Record<string, unknown>>) {
      const title = String(item?.title ?? '').trim();
      const artist = String(item?.artist ?? '').trim();
      if (!title || !artist) continue;
      rawTracks.push({
        title,
        artist,
        reason: String(item?.reason ?? '').trim() || '贴合本次探索氛围的精选曲目',
        eraTag: String(item?.eraTag ?? '').trim() || undefined,
        genreTag: String(item?.genreTag ?? '').trim() || undefined,
      });
    }

    return {
      playlistTitle: String(parsed.playlistTitle ?? '').trim() || 'AI 灵感探索歌单',
      playlistDescription:
        String(parsed.playlistDescription ?? '').trim() ||
        '由云端大模型结合你的曲库品味与偏好维度专属策划',
      tasteAnalysis: String(parsed.tasteAnalysis ?? '').trim() || '',
      tracks: rawTracks,
    };
  }

  private async searchQQCatalog(title: string, artist: string): Promise<VerifiedCatalogCandidate[]> {
    const keyword = toSimplifiedChinese(`${title} ${artist}`).trim();
    try {
      const res = await fetchWithRetry(
        `${getQQApiBase()}/cgi-bin/musicu.fcg`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json;charset=utf-8',
            Referer: 'https://y.qq.com/',
            Origin: 'https://y.qq.com',
            'User-Agent': QQ_USER_AGENT,
          },
          body: JSON.stringify({
            comm: { ct: 19, cv: 1859 },
            req_0: {
              module: 'music.search.SearchCgiService',
              method: 'DoSearchForQQMusicDesktop',
              param: {
                num_per_page: 8,
                page_num: 1,
                query: keyword,
                search_type: 0,
              },
            },
          }),
        },
        { retries: 1, timeoutMs: 8_000 },
      );
      if (!res.ok) return [];
      const json = (await res.json()) as {
        req_0?: {
          data?: {
            body?: {
              song?: {
                list?: Array<{
                  mid?: string;
                  title?: string;
                  name?: string;
                  subtitle?: string;
                  interval?: number;
                  isrc?: string;
                  status?: number;
                  action?: { switch?: number };
                  singer?: Array<{ name?: string }>;
                  album?: { name?: string; mid?: string };
                }>;
              };
            };
          };
        };
      };
      const list = json.req_0?.data?.body?.song?.list ?? [];
      const out: VerifiedCatalogCandidate[] = [];
      for (const s of list) {
        const unavailable = s.action?.switch === 0 || s.status === 2;
        const mid = s.mid?.trim();
        const t = (s.title || s.name || '').trim();
        if (!mid || !t) continue;
        const artists = (s.singer ?? [])
          .map((a) => a.name?.trim())
          .filter((n): n is string => Boolean(n));
        if (artists.length === 0) continue;
        const albumMid = s.album?.mid?.trim();
        out.push({
          title: t,
          ...(s.subtitle?.trim() ? { subtitle: s.subtitle.trim() } : {}),
          artists,
          ...(s.album?.name?.trim() ? { album: s.album.name.trim() } : {}),
          ...(typeof s.interval === 'number' && s.interval > 0
            ? { durationMs: s.interval * 1000 }
            : {}),
          ...(s.isrc?.trim() ? { isrc: s.isrc.trim().toUpperCase() } : {}),
          ...(albumMid
            ? { coverUrl: `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg` }
            : {}),
          ...(unavailable ? { unavailable: true } : {}),
          platformLinks: {
            qqmusic: {
              trackId: mid,
              url: `https://y.qq.com/n/ryqq/songDetail/${mid}`,
            },
          },
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  private async searchDeezerCatalog(title: string, artist: string): Promise<VerifiedCatalogCandidate[]> {
    const q = `${title} ${artist}`.trim();
    try {
      const url = `${getDeezerDiscoveryBase()}/search?q=${encodeURIComponent(q)}&limit=6`;
      const res = await fetchWithRetry(
        url,
        { headers: { Accept: 'application/json' } },
        { retries: 1, timeoutMs: 8_000 },
      );
      if (!res.ok) return [];
      const json = (await res.json()) as {
        data?: Array<{
          id?: number | string;
          title?: string;
          duration?: number;
          link?: string;
          preview?: string;
          artist?: { name?: string };
          album?: { title?: string; cover_medium?: string; cover?: string };
        }>;
      };
      const out: VerifiedCatalogCandidate[] = [];
      for (const s of json.data ?? []) {
        const id = s.id !== undefined && s.id !== null ? String(s.id) : '';
        const t = s.title?.trim() || '';
        const a = s.artist?.name?.trim() || '';
        if (!id || !t || !a) continue;
        out.push({
          title: t,
          artists: [a],
          ...(s.album?.title?.trim() ? { album: s.album.title.trim() } : {}),
          ...(typeof s.duration === 'number' && s.duration > 0
            ? { durationMs: s.duration * 1000 }
            : {}),
          ...(s.album?.cover_medium || s.album?.cover
            ? { coverUrl: s.album.cover_medium || s.album.cover }
            : {}),
          ...(s.preview?.trim() ? { previewUrl: s.preview.trim() } : {}),
          platformLinks: {
            deezer: {
              trackId: id,
              url: s.link?.trim() || `https://www.deezer.com/track/${id}`,
            },
          },
        });
      }
      return out;
    } catch {
      return [];
    }
  }

  private loadAccountMapForVerify(): Map<Platform, AccountContext<PlatformCredentials>> {
    const map = new Map<Platform, AccountContext<PlatformCredentials>>();
    const rows = this.ctx.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.userId, getCurrentUserId()))
      .all();
    for (const row of rows) {
      const plat = row.platform as Platform;
      if (!VALID_VERIFY_PLATFORMS.has(plat) || map.has(plat)) continue;
      try {
        map.set(plat, this.syncService.loadAccountContext(row.id));
      } catch {
        // skip broken account
      }
    }
    return map;
  }

  private async searchViaAdapterCatalog(
    platform: Platform,
    accountMap: Map<Platform, AccountContext<PlatformCredentials>>,
    title: string,
    artist: string,
  ): Promise<VerifiedCatalogCandidate[]> {
    if (platform === 'qqmusic') {
      return this.searchQQCatalog(title, artist);
    }
    if (platform === 'deezer') {
      return this.searchDeezerCatalog(title, artist);
    }
    const account = accountMap.get(platform);
    if (!account) return [];
    try {
      const adapter = this.adapters.get(platform);
      const hits = await adapter.searchTracks(account, {
        title,
        artists: [artist],
        limit: 6,
      });
      return hits.map((h) => ({
        title: h.title,
        ...(h.subtitle ? { subtitle: h.subtitle } : {}),
        artists: h.artists,
        ...(h.album ? { album: h.album } : {}),
        ...(h.durationMs ? { durationMs: h.durationMs } : {}),
        ...(h.isrc ? { isrc: h.isrc.trim().toUpperCase() } : {}),
        ...(h.coverUrl ? { coverUrl: h.coverUrl } : {}),
        ...(h.previewUrl ? { previewUrl: h.previewUrl } : {}),
        ...(h.availability === 'UNAVAILABLE' ? { unavailable: true } : {}),
        platformLinks: {
          [platform]: {
            trackId: h.trackId,
            ...(h.externalUrl ? { url: h.externalUrl } : {}),
          },
        },
      }));
    } catch {
      return [];
    }
  }

  private async verifyCuratedCandidate(
    raw: RawLlmCuratedTrack,
    versionPref: AiCuratorVersionPref,
    allowInstrumental: boolean,
    allowEnsemble: boolean,
    verifyPlatforms: Platform[],
    accountMap: Map<Platform, AccountContext<PlatformCredentials>>,
  ): Promise<CandidateVerifyOutcome> {
    const isCjk = hasCjkChars(raw.title) || hasCjkChars(raw.artist);
    const evaluateList = (candidates: VerifiedCatalogCandidate[]) => {
      let best: VerifiedCatalogCandidate | null = null;
      let bestScore = -999;
      let sawCopyrightUnavailable = false;
      let sawVersionMismatch = false;
      for (const c of candidates) {
        if (!titlesMatchCurated(raw.title, c.title)) continue;
        if (!artistsMatchCurated(raw.artist, c.artists)) continue;
        if (c.unavailable) {
          sawCopyrightUnavailable = true;
          continue;
        }
        const vScore = scoreCandidateForVersionPref(c, versionPref, allowInstrumental, allowEnsemble);
        if (vScore < 0) {
          sawVersionMismatch = true;
          continue;
        }
        const exactTitleBonus =
          normalizeDiscoveryToken(c.title) === normalizeDiscoveryToken(raw.title) ? 6 : 0;
        const total = vScore + exactTitleBonus;
        if (total > bestScore) {
          bestScore = total;
          best = c;
        }
      }
      return { best, sawCopyrightUnavailable, sawVersionMismatch };
    };

    const platformsToCheck: Platform[] =
      verifyPlatforms.length > 0
        ? verifyPlatforms
        : isCjk
          ? ['qqmusic', 'deezer']
          : ['deezer', 'qqmusic'];

    let mergedBest: VerifiedCatalogCandidate | null = null;
    const copyrightPlatforms: Platform[] = [];
    const versionMismatchPlatforms: Platform[] = [];

    for (const plat of platformsToCheck) {
      const list = await this.searchViaAdapterCatalog(plat, accountMap, raw.title, raw.artist);
      const ev = evaluateList(list);
      if (ev.best) {
        if (!mergedBest) {
          mergedBest = {
            ...ev.best,
            platformLinks: { ...ev.best.platformLinks },
          };
        } else {
          mergedBest.platformLinks = {
            ...ev.best.platformLinks,
            ...mergedBest.platformLinks,
          };
          if (!mergedBest.previewUrl && ev.best.previewUrl) mergedBest.previewUrl = ev.best.previewUrl;
          if (!mergedBest.coverUrl && ev.best.coverUrl) mergedBest.coverUrl = ev.best.coverUrl;
          if (!mergedBest.isrc && ev.best.isrc) mergedBest.isrc = ev.best.isrc;
          if (!mergedBest.album && ev.best.album) mergedBest.album = ev.best.album;
          if (!mergedBest.durationMs && ev.best.durationMs) mergedBest.durationMs = ev.best.durationMs;
        }
      } else {
        if (ev.sawCopyrightUnavailable) copyrightPlatforms.push(plat);
        if (ev.sawVersionMismatch) versionMismatchPlatforms.push(plat);
      }
    }

    if (!mergedBest) {
      const checkedLabel = formatPlatformNames(platformsToCheck);
      if (copyrightPlatforms.length > 0) {
        return {
          verified: null,
          dropReason: 'COPYRIGHT_UNAVAILABLE',
          dropDetail: `${formatPlatformNames(copyrightPlatforms)} 版权下架/不可播放（已核验：${checkedLabel}）`,
          checkedPlatforms: platformsToCheck,
        };
      }
      if (versionMismatchPlatforms.length > 0) {
        return {
          verified: null,
          dropReason: 'VERSION_MISMATCH',
          dropDetail: `${formatPlatformNames(versionMismatchPlatforms)} 仅检索到伴奏、Live 或 Remix，不符合当前版本偏好`,
          checkedPlatforms: platformsToCheck,
        };
      }
      return {
        verified: null,
        dropReason: 'NOT_FOUND',
        dropDetail: `${checkedLabel} 均未检索到匹配的原唱曲目`,
        checkedPlatforms: platformsToCheck,
      };
    }

    return { verified: mergedBest, checkedPlatforms: platformsToCheck };
  }

  private normalizeFilters(input: Partial<AiCuratorFiltersDto>): AiCuratorFiltersDto {
    const cleanedVerify = (input.verifyPlatforms ?? [])
      .filter((p): p is Platform => VALID_VERIFY_PLATFORMS.has(p as Platform));
    return {
      languages: (input.languages ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 10),
      eras: (input.eras ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 10),
      genres: (input.genres ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 16),
      moods: (input.moods ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 12),
      versionPref: input.versionPref ?? 'STUDIO',
      libraryBlend: input.libraryBlend ?? 'balanced',
      excludeLibrary: input.excludeLibrary !== false,
      trackCount: Math.max(8, Math.min(40, Math.round(input.trackCount ?? 20))),
      ...(cleanedVerify.length > 0 ? { verifyPlatforms: [...new Set(cleanedVerify)] } : {}),
      ...(input.customPrompt?.trim()
        ? { customPrompt: input.customPrompt.trim().slice(0, 400) }
        : {}),
    };
  }

  private createPendingRecord(
    cloud: { baseUrl: string; model: string; apiKey?: string },
    filters: AiCuratorFiltersDto,
  ): AiCuratedPlaylistDto {
    const now = Date.now();
    const id = `curate_${crypto.randomBytes(8).toString('hex')}`;
    const placeholderTitle = '';
    const progressMessage = '正在策划歌单曲目...';
    const dto: AiCuratedPlaylistDto = {
      id,
      status: 'GENERATING',
      progressMessage,
      errorMessage: null,
      title: placeholderTitle,
      description: '',
      tasteAnalysis: '',
      modelName: cloud.model,
      filters,
      requestedCount: filters.trackCount,
      verifiedCount: 0,
      droppedUnverifiedCount: 0,
      droppedCandidates: [],
      tracks: [],
      exportedTargets: [],
      createdAt: now,
    };

    this.ctx.db
      .insert(aiCuratedPlaylists)
      .values({
        id: dto.id,
        userId: getCurrentUserId(),
        status: 'GENERATING',
        progressMessage,
        errorMessage: null,
        title: dto.title,
        description: '',
        tasteAnalysis: '',
        modelName: dto.modelName,
        filtersJson: JSON.stringify(dto.filters),
        requestedCount: dto.requestedCount,
        verifiedCount: 0,
        droppedUnverifiedCount: 0,
        droppedCandidatesJson: '[]',
        tracksJson: '[]',
        exportedTargetsJson: '[]',
        createdAt: dto.createdAt,
      })
      .run();

    return dto;
  }

  private updateProgress(id: string, message: string, title?: string): void {
    try {
      this.ctx.db
        .update(aiCuratedPlaylists)
        .set({
          progressMessage: message,
          ...(title ? { title } : {}),
        })
        .where(eq(aiCuratedPlaylists.id, id))
        .run();
    } catch {
      // ignore if deleted or db closed
    }
  }

  private collectExcludedFromCurated(excludeCuratedId?: string): {
    keys: Set<string>;
    isrcs: Set<string>;
    labels: string[];
  } {
    const keys = new Set<string>();
    const isrcs = new Set<string>();
    const labels: string[] = [];

    const sourceIds = new Set<string>();
    if (excludeCuratedId) sourceIds.add(excludeCuratedId);

    // Also inspect up to 3 most recent READY curated playlists to maximize freshness on "Another Batch"
    const recentRows = this.ctx.db
      .select()
      .from(aiCuratedPlaylists)
      .where(eq(aiCuratedPlaylists.status, 'READY'))
      .orderBy(desc(aiCuratedPlaylists.createdAt))
      .limit(3)
      .all();

    const targetRows = [...recentRows];
    if (excludeCuratedId && !targetRows.some((r) => r.id === excludeCuratedId)) {
      const exact = this.ctx.db
        .select()
        .from(aiCuratedPlaylists)
        .where(eq(aiCuratedPlaylists.id, excludeCuratedId))
        .get();
      if (exact) targetRows.unshift(exact);
    }

    // Prioritize exact sourceCuratedId tracks first so they appear at the front of the LLM prompt
    targetRows.sort((a, b) => {
      if (a.id === excludeCuratedId) return -1;
      if (b.id === excludeCuratedId) return 1;
      return b.createdAt - a.createdAt;
    });

    for (const row of targetRows) {
      if (excludeCuratedId && row.id !== excludeCuratedId && labels.length >= 40) break;
      if (!excludeCuratedId && labels.length >= 25) break;
      const tracks = safeParseJson<AiCuratedTrackDto[]>(row.tracksJson, []);
      for (const tr of tracks) {
        const primaryArtist = tr.artists[0] ?? '';
        const k = makeDiscoveryTrackKey(tr.title, primaryArtist);
        if (k && !keys.has(k)) {
          keys.add(k);
          labels.push(`${tr.title} - ${primaryArtist}`);
        }
        if (tr.isrc) isrcs.add(tr.isrc.trim().toUpperCase());
      }
    }

    return { keys, isrcs, labels };
  }

  private async runCuratedGenerationForRecord(
    id: string,
    cloud: { baseUrl: string; model: string; apiKey?: string },
    filters: AiCuratorFiltersDto,
    excludeCuratedId?: string,
  ): Promise<AiCuratedPlaylistDto> {
    try {
      const cfg = this.dailyDiscoveryService.getConfig();
      const blockedArtists = [
        ...new Set([...cfg.blockedArtists, ...this.syncService.getBlockedCoverArtists()]),
      ];
      const blockedArtistKeys = new Set(blockedArtists.map(normalizeArtistKey).filter(Boolean));
      const blockedTrackKeys = new Set(cfg.blockedTracks.map((bt) => bt.key));
      const recentExcluded = this.collectExcludedFromCurated(excludeCuratedId);

      const dna = this.buildLibraryDna();
      this.updateProgress(id, '正在策划歌单曲目...');

      const llmResult = await this.callCloudLlmCurator({
        cloud,
        filters,
        dna,
        blockedArtists,
        recentExcludedTracks: recentExcluded.labels,
        onStreamProgress: (draftedCount) => {
          this.updateProgress(id, `正在策划歌单曲目（已构思 ${draftedCount} 首）...`);
        },
      });

      const allowInstrumental = [...filters.languages, ...filters.genres].some((l) =>
        /纯音乐|器乐|instrumental|古典|钢琴|new age|lo-fi|轻音乐|game ost|游戏原声/i.test(l),
      );
      const allowEnsemble = Boolean(
        filters.customPrompt && /群星|大合唱|晚会|多人合唱/i.test(filters.customPrompt),
      );

      // Verify all LLM candidates against real music catalogs in controlled concurrent batches
      const verifiedItems: Array<{ raw: RawLlmCuratedTrack; catalog: VerifiedCatalogCandidate }> = [];
      const droppedCandidates: AiCuratedDroppedItemDto[] = [];
      const totalCandidates = llmResult.tracks.length;
      const accountMap = this.loadAccountMapForVerify();
      const verifyPlatforms = filters.verifyPlatforms ?? [];
      const verifyLabel =
        verifyPlatforms.length > 0 ? formatPlatformNames(verifyPlatforms) : 'QQ 音乐 / Deezer';
      let checkedCount = 0;
      this.updateProgress(
        id,
        `正在匹配 ${verifyLabel}（0/${totalCandidates}）`,
        llmResult.playlistTitle,
      );

      const concurrency = verifyPlatforms.some((p) => p !== 'qqmusic' && p !== 'deezer') ? 2 : 4;
      const queue = [...llmResult.tracks];
      const workers = Array.from(
        { length: Math.min(concurrency, Math.max(1, queue.length)) },
        async () => {
          while (queue.length > 0) {
            const item = queue.shift();
            if (!item) break;
            const aKey = normalizeArtistKey(item.artist);
            if (!aKey || blockedArtistKeys.has(aKey)) {
              droppedCandidates.push({
                title: item.title,
                artist: item.artist,
                reason: 'BLOCKED',
                detail: '命中歌手黑名单',
              });
              checkedCount += 1;
              continue;
            }
            const outcome = await this.verifyCuratedCandidate(
              item,
              filters.versionPref,
              allowInstrumental,
              allowEnsemble,
              verifyPlatforms,
              accountMap,
            );
            checkedCount += 1;
            if (checkedCount % 4 === 0 || checkedCount === totalCandidates) {
              this.updateProgress(
                id,
                `正在匹配 ${verifyLabel}（${checkedCount}/${totalCandidates}）· 已收录 ${verifiedItems.length + (outcome.verified ? 1 : 0)} 首`,
              );
            }
            if (!outcome.verified) {
              droppedCandidates.push({
                title: item.title,
                artist: item.artist,
                reason: outcome.dropReason ?? 'NOT_FOUND',
                detail: outcome.dropDetail ?? `${verifyLabel} 均未检索到匹配曲目`,
                checkedPlatforms: outcome.checkedPlatforms,
              });
              continue;
            }
            verifiedItems.push({ raw: item, catalog: outcome.verified });
          }
        },
      );
      await Promise.all(workers);

      // Filter duplicates, library overlap, blocked tracks, and per-artist cap (max 2)
      const seenKeys = new Set<string>();
      const seenIsrcs = new Set<string>();
      const artistCounts = new Map<string, number>();
      const accepted: Array<{ raw: RawLlmCuratedTrack; catalog: VerifiedCatalogCandidate }> = [];

      for (const item of verifiedItems) {
        if (accepted.length >= filters.trackCount) break;
        const { catalog } = item;
        const primaryArtist = catalog.artists[0] ?? item.raw.artist;
        const aKey = normalizeArtistKey(primaryArtist);
        if (catalog.artists.some((a) => blockedArtistKeys.has(normalizeArtistKey(a)))) {
          droppedCandidates.push({
            title: catalog.title,
            artist: catalog.artists.join(' / '),
            reason: 'BLOCKED',
            detail: '命中歌手黑名单',
          });
          continue;
        }

        const tKey = makeDiscoveryTrackKey(catalog.title, primaryArtist);
        if (!tKey || seenKeys.has(tKey)) continue;
        if (recentExcluded.keys.has(tKey) || (catalog.isrc && recentExcluded.isrcs.has(catalog.isrc))) {
          droppedCandidates.push({
            title: catalog.title,
            artist: catalog.artists.join(' / '),
            reason: 'DUPLICATE_OR_CAP',
            detail: '上一批已推荐',
          });
          continue;
        }
        if (blockedTrackKeys.has(tKey)) {
          droppedCandidates.push({
            title: catalog.title,
            artist: catalog.artists.join(' / '),
            reason: 'BLOCKED',
            detail: '命中单曲屏蔽列表',
          });
          continue;
        }
        if (catalog.isrc && seenIsrcs.has(catalog.isrc)) continue;

        if (filters.excludeLibrary) {
          let inLibrary = false;
          if (catalog.isrc && dna.affinity.ownedIsrcs.has(catalog.isrc)) {
            inLibrary = true;
          } else {
            const normTitle = normalizeDiscoveryToken(catalog.title);
            for (const a of catalog.artists) {
              const k = normalizeArtistKey(a);
              if (dna.affinity.ownedTitleArtistKeys.has(`${normTitle}::${k}`)) {
                inLibrary = true;
                break;
              }
              const ownedTitles = dna.affinity.ownedTitlesByArtist.get(k);
              if (ownedTitles && ownedTitles.has(normTitle)) {
                inLibrary = true;
                break;
              }
            }
          }
          if (inLibrary) {
            droppedCandidates.push({
              title: catalog.title,
              artist: catalog.artists.join(' / '),
              reason: 'IN_LIBRARY',
              detail: '已在曲库中',
            });
            continue;
          }
        }

        if ((artistCounts.get(aKey) ?? 0) >= 2) continue;

        seenKeys.add(tKey);
        if (catalog.isrc) seenIsrcs.add(catalog.isrc);
        artistCounts.set(aKey, (artistCounts.get(aKey) ?? 0) + 1);
        accepted.push(item);
      }

      // Interleave so same artist does not appear back-to-back
      const remaining = [...accepted];
      const interleaved: typeof accepted = [];
      let lastArtist = '';
      while (remaining.length > 0) {
        let idx = remaining.findIndex(
          (x) => normalizeArtistKey(x.catalog.artists[0] ?? '') !== lastArtist,
        );
        if (idx === -1) idx = 0;
        const [picked] = remaining.splice(idx, 1);
        if (picked) {
          interleaved.push(picked);
          lastArtist = normalizeArtistKey(picked.catalog.artists[0] ?? '');
        }
      }

      if (interleaved.length === 0) {
        throw new DailyDiscoveryError(
          '当前条件下未匹配到可用曲目，请调整筛选条件后重试。',
          422,
        );
      }

      const tracks: AiCuratedTrackDto[] = interleaved.map((entry, idx) => ({
        id: `ctrk_${crypto.randomBytes(6).toString('hex')}`,
        position: idx + 1,
        title: entry.catalog.title,
        artists: entry.catalog.artists,
        album: entry.catalog.album ?? null,
        durationMs: entry.catalog.durationMs ?? null,
        isrc: entry.catalog.isrc ?? null,
        coverUrl: entry.catalog.coverUrl ?? null,
        previewUrl: entry.catalog.previewUrl ?? null,
        reason: entry.raw.reason,
        eraTag: entry.raw.eraTag ?? null,
        genreTag: entry.raw.genreTag ?? null,
        platformLinks: entry.catalog.platformLinks,
      }));

      // Record might have been deleted by the user while generating
      const stillExists = this.getById(id);
      if (stillExists) {
        this.ctx.db
          .update(aiCuratedPlaylists)
          .set({
            status: 'READY',
            progressMessage: null,
            errorMessage: null,
            title: llmResult.playlistTitle,
            description: llmResult.playlistDescription,
            tasteAnalysis: llmResult.tasteAnalysis,
            verifiedCount: tracks.length,
            droppedUnverifiedCount: droppedCandidates.length,
            droppedCandidatesJson: JSON.stringify(droppedCandidates),
            tracksJson: JSON.stringify(tracks),
          })
          .where(eq(aiCuratedPlaylists.id, id))
          .run();
      }

      return (
        this.getById(id) ?? {
          id,
          status: 'READY',
          progressMessage: null,
          errorMessage: null,
          title: llmResult.playlistTitle,
          description: llmResult.playlistDescription,
          tasteAnalysis: llmResult.tasteAnalysis,
          modelName: cloud.model,
          filters,
          requestedCount: filters.trackCount,
          verifiedCount: tracks.length,
          droppedUnverifiedCount: droppedCandidates.length,
          droppedCandidates,
          tracks,
          exportedTargets: [],
          createdAt: Date.now(),
        }
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      try {
        this.ctx.db
          .update(aiCuratedPlaylists)
          .set({
            status: 'FAILED',
            progressMessage: null,
            errorMessage: msg,
          })
          .where(eq(aiCuratedPlaylists.id, id))
          .run();
      } catch {
        // ignore if deleted or db closed
      }
      throw err;
    }
  }

  /**
   * Immediately persists a GENERATING record and runs the Cloud LLM + catalog verification
   * in the background so page refreshes or navigation never lose the task.
   */
  startCuratedPlaylistGeneration(
    input: Partial<AiCuratorFiltersDto> & { excludeCuratedId?: string },
  ): AiCuratedPlaylistDto {
    const cloud = this.requireCloudLlm();
    const filters = this.normalizeFilters(input);
    const pending = this.createPendingRecord(cloud, filters);

    void this.runCuratedGenerationForRecord(
      pending.id,
      cloud,
      filters,
      input.excludeCuratedId,
    ).catch(() => {
      // Failure state is persisted on the row (status='FAILED', errorMessage=...)
    });

    return pending;
  }

  async generateCuratedPlaylist(
    input: Partial<AiCuratorFiltersDto> & { excludeCuratedId?: string },
  ): Promise<AiCuratedPlaylistDto> {
    const cloud = this.requireCloudLlm();
    const filters = this.normalizeFilters(input);
    const pending = this.createPendingRecord(cloud, filters);
    return this.runCuratedGenerationForRecord(pending.id, cloud, filters, input.excludeCuratedId);
  }

  private async resolveCuratedTrackOnAccount(params: {
    track: AiCuratedTrackDto;
    accountId: string;
    preferStudio: boolean;
  }): Promise<DailyDiscoveryTrackLinkDto | null> {
    const account = this.syncService.loadAccountContext(params.accountId);
    const existing = params.track.platformLinks[account.platform];
    if (existing?.trackId) return existing;

    const adapter = this.adapters.get(account.platform);
    const sourceTrack: CanonicalTrack = {
      platform: params.track.platformLinks.qqmusic ? 'qqmusic' : 'deezer',
      trackId:
        params.track.platformLinks.qqmusic?.trackId ||
        params.track.platformLinks.deezer?.trackId ||
        params.track.id,
      title: params.track.title,
      artists: params.track.artists,
      ...(params.track.album ? { album: params.track.album } : {}),
      ...(params.track.durationMs ? { durationMs: params.track.durationMs } : {}),
      ...(params.track.isrc ? { isrc: params.track.isrc } : {}),
    };

    const outcome = await matchTrackAcrossPlatforms({
      sourceTrack,
      targetAdapter: adapter,
      targetAccount: account,
      policy: params.preferStudio ? 'PREFER_STUDIO' : 'KEEP_ORIGINAL',
      aiSettings: this.syncService.getAiSettingsForScope('sync_matching'),
      blockedArtists: new Set(this.syncService.getBlockedCoverArtists().map(normalizeArtistKey)),
      prematchEnricher: account.platform === 'spotify' ? prematchFreeMetadata : undefined,
      quotaSaverMode: account.platform === 'spotify',
    });

    const chosen =
      outcome.selectedCandidate ??
      (outcome.candidates[0] && outcome.candidates[0].score >= 0.78
        ? outcome.candidates[0]
        : null);
    if (!chosen) return null;

    const link: DailyDiscoveryTrackLinkDto = {
      trackId: chosen.track.trackId,
      ...(chosen.track.externalUrl ? { url: chosen.track.externalUrl } : {}),
    };
    params.track.platformLinks[account.platform] = link;
    return link;
  }

  async exportToTarget(params: {
    curatedId: string;
    accountId: string;
    playlistName?: string;
    existingEmptyPlaylistId?: string;
    existingEmptyPlaylistName?: string;
  }): Promise<{ record: AiCuratedExportRecordDto; playlist: AiCuratedPlaylistDto }> {
    const playlist = this.getById(params.curatedId);
    if (!playlist) {
      throw new DailyDiscoveryError('未找到该 AI 灵感歌单记录', 404);
    }

    const account = this.syncService.loadAccountContext(params.accountId);
    const adapter = this.adapters.get(account.platform);
    const preferStudio = playlist.filters.versionPref === 'STUDIO';

    let targetPlaylistId = params.existingEmptyPlaylistId?.trim() || '';
    let targetPlaylistName =
      params.existingEmptyPlaylistName?.trim() ||
      params.playlistName?.trim() ||
      playlist.title;

    if (targetPlaylistId) {
      if (isProtectedSystemFavoritePlaylist(targetPlaylistId, targetPlaylistName)) {
        throw new DailyDiscoveryError(
          `系统收藏夹「${targetPlaylistName}」不支持直接写入，请新建歌单或选择普通空歌单`,
          400,
        );
      }
      const existingTracks = await adapter.getPlaylistTracks(account, targetPlaylistId);
      if (existingTracks.length > 0) {
        throw new DailyDiscoveryError(
          `歌单「${targetPlaylistName}」已有 ${existingTracks.length} 首歌，请选择空歌单或新建歌单`,
          400,
        );
      }
    } else {
      if (!adapter.createPlaylist) {
        throw new DailyDiscoveryError(`平台 ${account.platform} 暂不支持自动新建歌单`, 400);
      }
      const created = await adapter.createPlaylist(account, {
        name: targetPlaylistName,
        description: playlist.description || '由 Tunesync AI 灵感歌单生成',
        isPublic: false,
      });
      targetPlaylistId = created.id;
      targetPlaylistName = created.name || targetPlaylistName;
    }

    const resolvedIds: string[] = [];
    let notFoundCount = 0;
    for (const tr of playlist.tracks) {
      const link = await this.resolveCuratedTrackOnAccount({
        track: tr,
        accountId: account.id,
        preferStudio,
      });
      if (link?.trackId) {
        resolvedIds.push(link.trackId);
      } else {
        notFoundCount += 1;
      }
    }

    const uniqueIds = [...new Set(resolvedIds)];
    if (uniqueIds.length === 0) {
      throw new DailyDiscoveryError('目标平台未能匹配到任何可写入的曲目', 422);
    }

    await adapter.addTracks(account, targetPlaylistId, uniqueIds);

    const record: AiCuratedExportRecordDto = {
      accountId: account.id,
      platform: account.platform,
      accountName: account.displayName,
      playlistId: targetPlaylistId,
      playlistName: targetPlaylistName,
      addedCount: uniqueIds.length,
      notFoundCount,
      exportedAt: Date.now(),
    };

    const nextExports = [record, ...playlist.exportedTargets];
    this.ctx.db
      .update(aiCuratedPlaylists)
      .set({
        tracksJson: JSON.stringify(playlist.tracks),
        exportedTargetsJson: JSON.stringify(nextExports),
      })
      .where(eq(aiCuratedPlaylists.id, playlist.id))
      .run();

    return {
      record,
      playlist: {
        ...playlist,
        exportedTargets: nextExports,
      },
    };
  }

  async exportToTargets(params: {
    curatedId: string;
    accountIds: string[];
    playlistName?: string;
  }): Promise<{
    records: AiCuratedExportRecordDto[];
    failed: Array<{ accountId: string; accountName: string; platform: Platform; error: string }>;
    playlist: AiCuratedPlaylistDto;
  }> {
    const uniqueAccountIds = [...new Set(params.accountIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueAccountIds.length === 0) {
      throw new DailyDiscoveryError('请至少选择一个目标音乐账号', 400);
    }

    const records: AiCuratedExportRecordDto[] = [];
    const failed: Array<{
      accountId: string;
      accountName: string;
      platform: Platform;
      error: string;
    }> = [];
    let latestPlaylist = this.getById(params.curatedId);
    if (!latestPlaylist) {
      throw new DailyDiscoveryError('未找到该 AI 灵感歌单记录', 404);
    }

    for (const accountId of uniqueAccountIds) {
      try {
        const res = await this.exportToTarget({
          curatedId: params.curatedId,
          accountId,
          playlistName: params.playlistName,
        });
        records.push(res.record);
        latestPlaylist = res.playlist;
      } catch (err) {
        let accountName = accountId;
        let platform: Platform = 'spotify';
        try {
          const ctx = this.syncService.loadAccountContext(accountId);
          accountName = ctx.displayName;
          platform = ctx.platform;
        } catch {
          // keep fallback
        }
        failed.push({
          accountId,
          accountName,
          platform,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (records.length === 0 && failed.length > 0) {
      const summary = failed.map((f) => `${f.accountName}: ${f.error}`).join('；');
      throw new DailyDiscoveryError(summary, 502);
    }

    return {
      records,
      failed,
      playlist: latestPlaylist,
    };
  }

  async saveCuratedTrackToPlaylist(params: {
    curatedId: string;
    trackId: string;
    accountId: string;
    playlistId: string;
    playlistName?: string;
  }): Promise<{ matchedPlatformTrackId: string; playlistName: string }> {
    const playlist = this.getById(params.curatedId);
    if (!playlist) {
      throw new DailyDiscoveryError('未找到该 AI 灵感歌单记录', 404);
    }
    const track = playlist.tracks.find((t) => t.id === params.trackId);
    if (!track) {
      throw new DailyDiscoveryError('未找到该曲目', 404);
    }

    const account = this.syncService.loadAccountContext(params.accountId);
    const adapter = this.adapters.get(account.platform);
    const link = await this.resolveCuratedTrackOnAccount({
      track,
      accountId: account.id,
      preferStudio: playlist.filters.versionPref === 'STUDIO',
    });
    if (!link?.trackId) {
      throw new DailyDiscoveryError(
        `未能在 ${account.platform} 匹配到「${track.title} - ${track.artists.join('/')}」`,
        404,
      );
    }

    await adapter.addTracks(account, params.playlistId, [link.trackId]);

    this.ctx.db
      .update(aiCuratedPlaylists)
      .set({ tracksJson: JSON.stringify(playlist.tracks) })
      .where(eq(aiCuratedPlaylists.id, playlist.id))
      .run();

    return {
      matchedPlatformTrackId: link.trackId,
      playlistName: params.playlistName?.trim() || params.playlistId,
    };
  }
}
