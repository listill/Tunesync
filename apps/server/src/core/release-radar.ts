import crypto from 'node:crypto';
import { and, desc, eq } from 'drizzle-orm';
import { DEFAULT_USER_ID, getCurrentUser, getCurrentUserId, runWithUserContext } from './user-context.js';
import type {
  CanonicalTrack,
  DailyDiscoveryPushResultDto,
  DailyDiscoverySavedRecordDto,
  DailyDiscoveryTargetDto,
  DailyDiscoveryTargetMode,
  DailyDiscoveryTrackLinkDto,
  Platform,
  ReleaseRadarConfigDto,
  ReleaseRadarRunDto,
  ReleaseRadarTrackDto,
  ReleaseRadarType,
} from '@tunesync/shared';
import {
  AdapterRegistry,
  fetchWithRetry,
  type AccountContext,
  type PlatformCredentials,
} from '../adapters/index.js';
import {
  appSettings,
  artistDiscoveryCache,
  decryptJson,
  encryptJson,
  platformAccounts,
  releaseRadarRuns,
  type DbContext,
} from '../db/index.js';
import { classifyTrackByRules, cleanTrackTitle, toSimplifiedChinese } from './classifier/rules.js';
import {
  DailyDiscoveryError,
  DailyDiscoveryService,
  isProtectedSystemFavoritePlaylist,
  makeDiscoveryTrackKey,
  normalizeArtistKey,
  normalizeDiscoveryToken,
} from './daily-discovery.js';
import { buildLibraryIndex } from './library.js';
import {
  artistSimilarity,
  getArtistAliases,
  hasCjkChars,
  matchTrackAcrossPlatforms,
} from './matcher.js';
import { dispatchNotification } from './notifier.js';
import { prematchFreeMetadata } from './prematch.js';
import type { SyncService } from './sync-engine.js';

const RELEASE_RADAR_CONFIG_KEY = 'release_radar_config';
const RELEASE_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours
const QQ_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

interface RawNewReleaseTrack {
  title: string;
  subtitle?: string;
  artists: string[];
  album: string;
  releaseType: ReleaseRadarType;
  releaseDate: string;
  durationMs?: number;
  isrc?: string;
  coverUrl?: string;
  previewUrl?: string;
  platformLinks: Partial<Record<Platform, DailyDiscoveryTrackLinkDto>>;
}

function getQQApiBase(): string {
  return (process.env.QQ_DISCOVERY_API_BASE || 'https://u6.y.qq.com').replace(/\/+$/, '');
}

function getQQCApiBase(): string {
  return (process.env.QQ_DISCOVERY_C_BASE || 'https://c.y.qq.com').replace(/\/+$/, '');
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

function isReadOnlyAccountRow(platform: string, authMode: string): boolean {
  if (platform === 'bilibili' || platform === 'youtube') return true;
  if (authMode === 'public_only') return true;
  return false;
}

function parseReleaseDateMs(dateStr: string | undefined | null): number | null {
  if (!dateStr) return null;
  const trimmed = dateStr.trim();
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const ms = Date.parse(`${match[1]}-${match[2]}-${match[3]}T00:00:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeReleaseType(raw?: string | null, trackCount?: number): ReleaseRadarType {
  const s = (raw || '').toLowerCase();
  if (s.includes('single') || s.includes('单曲')) return 'single';
  if (s.includes('ep')) return 'ep';
  if (s.includes('album') || s.includes('专辑') || s.includes('录音室')) return 'album';
  if (typeof trackCount === 'number' && trackCount > 0) {
    if (trackCount <= 2) return 'single';
    if (trackCount <= 6) return 'ep';
  }
  return 'album';
}

const EXCLUDED_RADAR_ALBUM_RE =
  /(原声带|原聲帶|影视原声|影視原聲|电影原声|電影原聲|电视剧|電視劇|网剧|網劇|动漫原声|動漫原聲|游戏原声|遊戲原聲|精选|精選|合辑|合輯|金曲|珍藏|全记录|全記錄|群星|音综|音綜|综艺|綜藝|我是歌手|歌手\s*20\d{2}|声生不息|聲生不息|天赐的声音|天賜的聲音|时光音乐会|時光音樂會|乐队的夏天|樂隊的夏天|中国好声音|中國好聲音|我们的歌|我們的歌|披荆斩棘|乘风破浪|跨年演唱会|跨年晚会|春晚|演唱会|演唱會|巡回|巡迴|音乐节|音樂節|音乐会|音樂會|现场|現場|重制|重製|重录|重錄|纪念版|紀念版|周年版|週年版|典藏版|不插电|不插電|精选集|精選集|soundtrack|original\s+(?:motion\s+picture|television|series|game|drama)\s+soundtrack|\bo\.?s\.?t\.?\b|various\s+artists|compilation|\bcompile\b|greatest\s+hits|best\s+of|the\s+very\s+best|anthology|essential\s+collection|ultimate\s+collection|singles\s+collection|top\s+hits|hits\s+collection|now\s+that'?s\s+what\s+i\s+call|live\s+at|live\s+in|live\s+from|in\s+concert|world\s+tour|mtv\s+unplugged|\bunplugged\b|tiny\s+desk|first\s+take|remaster(?:ed)?|re-?recorded|taylor'?s\s+version|anniversary|deluxe\s+edition|expanded\s+edition|reissue)/i;

const EXCLUDED_RADAR_TRACK_RE =
  /(伴奏|卡拉\s*ok|消音|和声伴奏|试听版|铃声|翻唱|重制|重製|重录|重錄|重新编曲|纪念版|紀念版|周年版|週年版|典藏版|不插电|不插電|现场|現場|演唱会|演唱會|dj版|慢摇|串烧|20\d{2}\s*版|karaoke|backing\s*track|instrumental|off\s*vocal|sped\s*up|slowed|reverb|8d|ringtone|remaster(?:ed)?|re-?recorded|taylor'?s\s+version|anniversary|deluxe|reissue|unplugged|acoustic|\blive\b|\bdemo\b|\bremix\b|\bcover\b|\bintro\b|\boutro\b|\binterlude\b|\bskit\b)/i;

const GENERIC_COLLECTIVE_ARTIST_RE =
  /^(群星|华语群星|華語群星|群星合唱|未知歌手|影视原声|影視原聲|various\s+artists|various|soundtrack|original\s+soundtrack|ost|unknown\s+artist)$/i;

function isExcludedRadarAlbum(albumName: string | undefined | null, albumType?: string | null): boolean {
  const hay = `${albumName ?? ''} ${albumType ?? ''}`.trim();
  if (!hay) return false;
  return EXCLUDED_RADAR_ALBUM_RE.test(hay);
}

function isArtistMatchingSeed(candidateArtists: string[], seedArtist: string): boolean {
  const seedKey = normalizeArtistKey(seedArtist);
  if (!seedKey) return false;
  const seedAliases = new Set(getArtistAliases(seedArtist).map(normalizeArtistKey).filter(Boolean));
  seedAliases.add(seedKey);

  for (const a of candidateArtists) {
    const aKey = normalizeArtistKey(a);
    if (!aKey) continue;
    if (seedAliases.has(aKey)) return true;
    const candAliases = getArtistAliases(a).map(normalizeArtistKey);
    if (candAliases.some((ca) => seedAliases.has(ca))) return true;
    if (artistSimilarity([a], [seedArtist]) >= 0.85) return true;
  }
  return false;
}

function isJunkNewReleaseTrack(track: RawNewReleaseTrack): boolean {
  const combined = `${track.title} ${track.subtitle ?? ''} ${track.album}`;
  const cls = classifyTrackByRules({
    platform: 'qqmusic',
    trackId: 'radar-probe',
    title: track.title,
    subtitle: track.subtitle,
    artists: track.artists,
    album: track.album,
    durationMs: track.durationMs,
  });
  // Strict "New Studio Song" gate: reject LIVE, REMIX, INSTRUMENTAL, ACOUSTIC
  if (cls.versionType !== 'STUDIO') return true;
  if (EXCLUDED_RADAR_TRACK_RE.test(combined)) return true;
  if (track.durationMs && (track.durationMs < 60_000 || track.durationMs > 9 * 60_000)) return true;
  return false;
}

const DEFAULT_RADAR_CONFIG: ReleaseRadarConfigDto = {
  enabled: false,
  frequency: 'weekly',
  dayOfWeek: 5, // Friday
  timeOfDay: '09:00',
  windowDays: 30,
  artistLimit: 30,
  includeSingles: true,
  includeAlbums: true,
  notifyOnNew: true,
  targets: [],
  lastScanAt: null,
};

export class ReleaseRadarService {
  constructor(
    private readonly ctx: DbContext,
    private readonly adapters: AdapterRegistry,
    private readonly syncService: SyncService,
    private readonly dailyDiscoveryService: DailyDiscoveryService,
  ) {
    try {
      this.ctx.db
        .update(releaseRadarRuns)
        .set({
          status: 'FAILED',
          errorMessage: '服务已重启，新歌扫描已中断',
          progressMessage: null,
        })
        .where(eq(releaseRadarRuns.status, 'RUNNING'))
        .run();
    } catch {
      // ignore if table not ready
    }
  }

  private getConfigKey(userId = getCurrentUserId()): string {
    return userId === DEFAULT_USER_ID ? RELEASE_RADAR_CONFIG_KEY : `${RELEASE_RADAR_CONFIG_KEY}:${userId}`;
  }

  getConfig(): ReleaseRadarConfigDto {
    const uid = getCurrentUserId();
    const row = this.ctx.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, this.getConfigKey(uid)))
      .get();
    let stored: Partial<ReleaseRadarConfigDto> = {};
    if (row) {
      try {
        stored = decryptJson<Partial<ReleaseRadarConfigDto>>(row.valueEncrypted, this.ctx.dataDir);
      } catch {
        stored = {};
      }
    }

    const accountRows = this.ctx.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.userId, uid))
      .all();
    const accMap = new Map(accountRows.map((a) => [a.id, a]));
    const targets = (stored.targets ?? [])
      .filter((t) => accMap.has(t.accountId))
      .map((t) => {
        const acc = accMap.get(t.accountId)!;
        return {
          ...t,
          platform: acc.platform as Platform,
          accountName: acc.displayName,
        };
      });

    return {
      enabled: Boolean(stored.enabled ?? DEFAULT_RADAR_CONFIG.enabled),
      frequency: stored.frequency === 'daily' ? 'daily' : 'weekly',
      dayOfWeek:
        typeof stored.dayOfWeek === 'number'
          ? Math.max(0, Math.min(6, Math.round(stored.dayOfWeek)))
          : DEFAULT_RADAR_CONFIG.dayOfWeek,
      timeOfDay:
        typeof stored.timeOfDay === 'string' && /^\d{2}:\d{2}$/.test(stored.timeOfDay)
          ? stored.timeOfDay
          : DEFAULT_RADAR_CONFIG.timeOfDay,
      windowDays:
        typeof stored.windowDays === 'number'
          ? Math.max(7, Math.min(90, Math.round(stored.windowDays)))
          : DEFAULT_RADAR_CONFIG.windowDays,
      artistLimit:
        typeof stored.artistLimit === 'number'
          ? Math.max(5, Math.min(80, Math.round(stored.artistLimit)))
          : DEFAULT_RADAR_CONFIG.artistLimit,
      includeSingles: stored.includeSingles !== false,
      includeAlbums: stored.includeAlbums !== false,
      notifyOnNew: stored.notifyOnNew !== false,
      targets,
      lastScanAt: typeof stored.lastScanAt === 'number' ? stored.lastScanAt : null,
    };
  }

  private saveConfig(cfg: ReleaseRadarConfigDto): ReleaseRadarConfigDto {
    const encrypted = encryptJson(cfg, this.ctx.dataDir);
    const now = Date.now();
    this.ctx.db
      .insert(appSettings)
      .values({
        key: this.getConfigKey(),
        valueEncrypted: encrypted,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { valueEncrypted: encrypted, updatedAt: now },
      })
      .run();
    return cfg;
  }

  updateConfig(input: Partial<ReleaseRadarConfigDto>): ReleaseRadarConfigDto {
    const current = this.getConfig();
    let targets = current.targets;
    if (Array.isArray(input.targets)) {
      const accountRows = this.ctx.db
        .select()
        .from(platformAccounts)
        .where(eq(platformAccounts.userId, getCurrentUserId()))
        .all();
      const accMap = new Map(accountRows.map((a) => [a.id, a]));
      const seen = new Set<string>();
      const cleaned: DailyDiscoveryTargetDto[] = [];
      for (const t of input.targets) {
        const acc = accMap.get(t.accountId);
        if (!acc) continue;
        if (isReadOnlyAccountRow(acc.platform, acc.authMode)) {
          throw new DailyDiscoveryError(`账号「${acc.displayName}」为只读模式，无法作为推送目标`, 403);
        }
        const pid = t.playlistId?.trim();
        if (!pid) continue;
        const pName = t.playlistName?.trim() || pid;
        if (isProtectedSystemFavoritePlaylist(pid, pName)) {
          throw new DailyDiscoveryError(`系统收藏夹「${pName}」不支持设为新歌雷达目标`, 400);
        }
        const key = `${t.accountId}:${pid}`;
        if (seen.has(key)) continue;
        seen.add(key);
        cleaned.push({
          accountId: t.accountId,
          platform: acc.platform as Platform,
          accountName: acc.displayName,
          playlistId: pid,
          playlistName: pName,
          mode: t.mode === 'append' || t.mode === 'daily_new' ? t.mode : 'replace',
          managedByTunesync: Boolean(t.managedByTunesync),
        });
      }
      targets = cleaned;
    }

    const next: ReleaseRadarConfigDto = {
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : current.enabled,
      frequency:
        input.frequency === 'daily' || input.frequency === 'weekly'
          ? input.frequency
          : current.frequency,
      dayOfWeek:
        typeof input.dayOfWeek === 'number'
          ? Math.max(0, Math.min(6, Math.round(input.dayOfWeek)))
          : current.dayOfWeek,
      timeOfDay:
        typeof input.timeOfDay === 'string' && /^\d{2}:\d{2}$/.test(input.timeOfDay.trim())
          ? input.timeOfDay.trim()
          : current.timeOfDay,
      windowDays:
        typeof input.windowDays === 'number'
          ? Math.max(7, Math.min(90, Math.round(input.windowDays)))
          : current.windowDays,
      artistLimit:
        typeof input.artistLimit === 'number'
          ? Math.max(5, Math.min(80, Math.round(input.artistLimit)))
          : current.artistLimit,
      includeSingles:
        input.includeSingles !== undefined ? Boolean(input.includeSingles) : current.includeSingles,
      includeAlbums:
        input.includeAlbums !== undefined ? Boolean(input.includeAlbums) : current.includeAlbums,
      notifyOnNew:
        input.notifyOnNew !== undefined ? Boolean(input.notifyOnNew) : current.notifyOnNew,
      targets,
      lastScanAt: current.lastScanAt,
    };

    return this.saveConfig(next);
  }

  private readCache<T>(cacheKey: string): T | null {
    const row = this.ctx.db
      .select()
      .from(artistDiscoveryCache)
      .where(eq(artistDiscoveryCache.cacheKey, cacheKey))
      .get();
    if (!row) return null;
    if (Date.now() - row.fetchedAt > RELEASE_CACHE_TTL_MS) return null;
    return safeParseJson<T | null>(row.payloadJson, null);
  }

  private writeCache(cacheKey: string, payload: unknown): void {
    const now = Date.now();
    this.ctx.db
      .insert(artistDiscoveryCache)
      .values({
        cacheKey,
        payloadJson: JSON.stringify(payload),
        fetchedAt: now,
      })
      .onConflictDoUpdate({
        target: artistDiscoveryCache.cacheKey,
        set: { payloadJson: JSON.stringify(payload), fetchedAt: now },
      })
      .run();
  }

  private async resolveQQSingerMid(artistName: string): Promise<string | null> {
    const key = `qq:mid:${normalizeArtistKey(artistName)}`;
    const cached = this.readCache<{ mid: string | null }>(key);
    if (cached) return cached.mid;
    try {
      const url = `${getQQCApiBase()}/splcloud/fcgi-bin/smartbox_new.fcg?key=${encodeURIComponent(toSimplifiedChinese(artistName))}&format=json`;
      const res = await fetchWithRetry(
        url,
        { headers: { Referer: 'https://y.qq.com/', 'User-Agent': QQ_USER_AGENT } },
        { retries: 0, timeoutMs: 7_000 },
      );
      if (!res.ok) return null;
      const json = (await res.json()) as {
        data?: { singer?: { itemlist?: Array<{ mid?: string; name?: string }> } };
      };
      const items = json.data?.singer?.itemlist ?? [];
      const targetKey = normalizeArtistKey(artistName);
      const exact = items.find((i) => normalizeArtistKey(i.name ?? '') === targetKey);
      const mid = (exact ?? items[0])?.mid?.trim() || null;
      this.writeCache(key, { mid });
      return mid;
    } catch {
      return null;
    }
  }

  private async fetchQQRecentReleases(
    artistName: string,
    cutoffMs: number,
    nowMs: number,
  ): Promise<RawNewReleaseTrack[]> {
    const cacheKey = `radar:qq:v2:${normalizeArtistKey(artistName)}`;
    const cached = this.readCache<RawNewReleaseTrack[]>(cacheKey);
    if (cached) {
      return cached.filter((t) => {
        const ms = parseReleaseDateMs(t.releaseDate);
        return ms !== null && ms >= cutoffMs && ms <= nowMs + 7 * 86_400_000;
      });
    }

    const singerMid = await this.resolveQQSingerMid(artistName);
    if (!singerMid) return [];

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
            comm: { ct: 24, cv: 0 },
            req_0: {
              module: 'music.musichallAlbum.AlbumListServer',
              method: 'GetAlbumList',
              param: {
                singerMid,
                order: 0,
                begin: 0,
                num: 10,
                exstatus: 1,
              },
            },
          }),
        },
        { retries: 0, timeoutMs: 8_000 },
      );
      if (!res.ok) return [];
      const json = (await res.json()) as {
        req_0?: {
          data?: {
            albumList?: Array<{
              albumMid?: string;
              albumName?: string;
              publishDate?: string;
              albumType?: string;
              totalNum?: number;
            }>;
          };
        };
      };
      const albums = json.req_0?.data?.albumList ?? [];
      const recent90dCutoff = nowMs - 90 * 86_400_000;
      const recentAlbums = albums.filter((a) => {
        const ms = parseReleaseDateMs(a.publishDate);
        if (ms === null || ms < recent90dCutoff || ms > nowMs + 7 * 86_400_000) return false;
        if (isExcludedRadarAlbum(a.albumName, a.albumType)) return false;
        return true;
      });

      const out: RawNewReleaseTrack[] = [];
      for (const alb of recentAlbums.slice(0, 4)) {
        const albumMid = alb.albumMid?.trim();
        const albumName = alb.albumName?.trim() || '';
        const releaseDate = alb.publishDate?.trim().slice(0, 10) || '';
        if (!albumMid || !releaseDate) continue;

        const tracksRes = await fetchWithRetry(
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
              comm: { ct: 24, cv: 0 },
              req_0: {
                module: 'music.musichallAlbum.AlbumSongList',
                method: 'GetAlbumSongList',
                param: { albumMid, begin: 0, num: 20, order: 2 },
              },
            }),
          },
          { retries: 0, timeoutMs: 8_000 },
        ).catch(() => null);
        if (!tracksRes || !tracksRes.ok) continue;

        const tracksJson = (await tracksRes.json()) as {
          req_0?: {
            data?: {
              songList?: Array<{
                songInfo?: {
                  mid?: string;
                  title?: string;
                  name?: string;
                  subtitle?: string;
                  interval?: number;
                  isrc?: string;
                  singer?: Array<{ name?: string }>;
                };
              }>;
            };
          };
        };
        const songList = tracksJson.req_0?.data?.songList ?? [];
        const releaseType = normalizeReleaseType(alb.albumType, alb.totalNum ?? songList.length);
        const coverUrl = `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg`;

        // Personal album integrity check: only keep tracks sung by seedArtist, and reject multi-artist/OST compilations
        const albumParsedTracks: RawNewReleaseTrack[] = [];
        let ownedBySeedCount = 0;
        let validSongCount = 0;

        for (const item of songList) {
          const s = item.songInfo;
          const mid = s?.mid?.trim();
          const title = (s?.title || s?.name || '').trim();
          if (!mid || !title) continue;
          validSongCount++;
          const artists = (s?.singer ?? [])
            .map((a) => a.name?.trim())
            .filter((n): n is string => Boolean(n));
          if (artists.length === 0) continue;
          if (!isArtistMatchingSeed(artists, artistName)) continue;
          ownedBySeedCount++;
          albumParsedTracks.push({
            title,
            ...(s?.subtitle?.trim() ? { subtitle: s.subtitle.trim() } : {}),
            artists,
            album: albumName || title,
            releaseType,
            releaseDate,
            ...(typeof s?.interval === 'number' && s.interval > 0
              ? { durationMs: s.interval * 1000 }
              : {}),
            ...(s?.isrc?.trim() ? { isrc: s.isrc.trim().toUpperCase() } : {}),
            coverUrl,
            platformLinks: {
              qqmusic: {
                trackId: mid,
                url: `https://y.qq.com/n/ryqq/songDetail/${mid}`,
              },
            },
          });
        }

        // If album has >= 4 songs and seedArtist only participates in < 60% of them, it's a compilation/OST -> skip entire album
        if (validSongCount >= 4 && ownedBySeedCount / validSongCount < 0.6) {
          continue;
        }
        out.push(...albumParsedTracks);
      }

      this.writeCache(cacheKey, out);
      return out.filter((t) => {
        const ms = parseReleaseDateMs(t.releaseDate);
        return ms !== null && ms >= cutoffMs && ms <= nowMs + 7 * 86_400_000;
      });
    } catch {
      return [];
    }
  }

  private async fetchDeezerRecentReleases(
    artistName: string,
    cutoffMs: number,
    nowMs: number,
  ): Promise<RawNewReleaseTrack[]> {
    const cacheKey = `radar:dz:v2:${normalizeArtistKey(artistName)}`;
    const cached = this.readCache<RawNewReleaseTrack[]>(cacheKey);
    if (cached) {
      return cached.filter((t) => {
        const ms = parseReleaseDateMs(t.releaseDate);
        return ms !== null && ms >= cutoffMs && ms <= nowMs + 7 * 86_400_000;
      });
    }

    try {
      const searchRes = await fetchWithRetry(
        `${getDeezerDiscoveryBase()}/search/artist?q=${encodeURIComponent(artistName)}&limit=5`,
        { headers: { Accept: 'application/json' } },
        { retries: 0, timeoutMs: 7_000 },
      );
      if (!searchRes.ok) return [];
      const searchJson = (await searchRes.json()) as {
        data?: Array<{ id?: number | string; name?: string }>;
      };
      const items = searchJson.data ?? [];
      const matchedArtist = items.find((i) => isArtistMatchingSeed([i.name ?? ''], artistName));
      const artistId = matchedArtist?.id;
      if (!artistId) return [];

      const albRes = await fetchWithRetry(
        `${getDeezerDiscoveryBase()}/artist/${encodeURIComponent(String(artistId))}/albums?limit=15`,
        { headers: { Accept: 'application/json' } },
        { retries: 0, timeoutMs: 8_000 },
      );
      if (!albRes.ok) return [];
      const albJson = (await albRes.json()) as {
        data?: Array<{
          id?: number | string;
          title?: string;
          release_date?: string;
          record_type?: string;
          cover_medium?: string;
          cover?: string;
        }>;
      };
      const recent90dCutoff = nowMs - 90 * 86_400_000;
      const recentAlbums = (albJson.data ?? []).filter((a) => {
        const ms = parseReleaseDateMs(a.release_date);
        if (ms === null || ms < recent90dCutoff || ms > nowMs + 7 * 86_400_000) return false;
        if ((a.record_type || '').toLowerCase() === 'compile') return false;
        if (isExcludedRadarAlbum(a.title, a.record_type)) return false;
        return true;
      });

      const out: RawNewReleaseTrack[] = [];
      for (const alb of recentAlbums.slice(0, 4)) {
        if (!alb.id || !alb.release_date) continue;
        const trRes = await fetchWithRetry(
          `${getDeezerDiscoveryBase()}/album/${encodeURIComponent(String(alb.id))}/tracks?limit=25`,
          { headers: { Accept: 'application/json' } },
          { retries: 0, timeoutMs: 8_000 },
        ).catch(() => null);
        if (!trRes || !trRes.ok) continue;
        const trJson = (await trRes.json()) as {
          data?: Array<{
            id?: number | string;
            title?: string;
            duration?: number;
            preview?: string;
            link?: string;
            isrc?: string;
            artist?: { name?: string };
          }>;
        };
        const tracks = trJson.data ?? [];
        const releaseType = normalizeReleaseType(alb.record_type, tracks.length);
        const releaseDate = alb.release_date.trim().slice(0, 10);
        const coverUrl = alb.cover_medium || alb.cover || undefined;

        const albumParsedTracks: RawNewReleaseTrack[] = [];
        let ownedBySeedCount = 0;
        let validSongCount = 0;

        for (const s of tracks) {
          const tid = s.id !== undefined && s.id !== null ? String(s.id) : '';
          const title = s.title?.trim() || '';
          if (!tid || !title) continue;
          validSongCount++;
          const aName = s.artist?.name?.trim() || '';
          if (!aName || !isArtistMatchingSeed([aName], artistName)) continue;
          ownedBySeedCount++;
          albumParsedTracks.push({
            title,
            artists: [aName],
            album: alb.title?.trim() || title,
            releaseType,
            releaseDate,
            ...(typeof s.duration === 'number' && s.duration > 0
              ? { durationMs: s.duration * 1000 }
              : {}),
            ...(s.isrc?.trim() ? { isrc: s.isrc.trim().toUpperCase() } : {}),
            ...(coverUrl ? { coverUrl } : {}),
            ...(s.preview?.trim() ? { previewUrl: s.preview.trim() } : {}),
            platformLinks: {
              deezer: {
                trackId: tid,
                url: s.link?.trim() || `https://www.deezer.com/track/${tid}`,
              },
            },
          });
        }

        if (validSongCount >= 4 && ownedBySeedCount / validSongCount < 0.6) {
          continue;
        }
        out.push(...albumParsedTracks);
      }

      this.writeCache(cacheKey, out);
      return out.filter((t) => {
        const ms = parseReleaseDateMs(t.releaseDate);
        return ms !== null && ms >= cutoffMs && ms <= nowMs + 7 * 86_400_000;
      });
    } catch {
      return [];
    }
  }

  startBackgroundScan(options?: {
    windowDays?: number;
    artistLimit?: number;
    pushToTargets?: boolean;
    notify?: boolean;
  }): ReleaseRadarRunDto {
    const cfg = this.getConfig();
    const nowMs = Date.now();
    const windowDays =
      typeof options?.windowDays === 'number'
        ? Math.max(7, Math.min(90, Math.round(options.windowDays)))
        : cfg.windowDays;
    const runId = `radar_${crypto.randomBytes(8).toString('hex')}`;
    const user = getCurrentUser();

    this.ctx.db
      .insert(releaseRadarRuns)
      .values({
        id: runId,
        userId: user.id,
        status: 'RUNNING',
        progressMessage: '正在拉取关注歌手列表...',
        errorMessage: null,
        scannedAt: nowMs,
        windowDays,
        scannedArtists: 0,
        releaseCount: 0,
        trackCount: 0,
        tracksJson: '[]',
        pushedTargetsJson: '[]',
        notified: false,
        summary: '后台正在扫描新发行...',
      })
      .run();

    void Promise.resolve().then(() =>
      runWithUserContext(user, async () => {
        try {
          await this.scanNewReleases({ ...options, existingRunId: runId, nowMs });
        } catch (err) {
          this.ctx.db
            .update(releaseRadarRuns)
            .set({
              status: 'FAILED',
              errorMessage: err instanceof Error ? err.message : String(err),
              progressMessage: null,
              summary: '新歌扫描失败',
            })
            .where(eq(releaseRadarRuns.id, runId))
            .run();
        }
      }),
    );

    const row = this.ctx.db
      .select()
      .from(releaseRadarRuns)
      .where(eq(releaseRadarRuns.id, runId))
      .get()!;
    return this.mapRunRow(row);
  }

  async scanNewReleases(options?: {
    windowDays?: number;
    artistLimit?: number;
    pushToTargets?: boolean;
    notify?: boolean;
    nowMs?: number;
    existingRunId?: string;
  }): Promise<ReleaseRadarRunDto> {
    const cfg = this.getConfig();
    const nowMs = options?.nowMs ?? Date.now();
    const windowDays =
      typeof options?.windowDays === 'number'
        ? Math.max(7, Math.min(90, Math.round(options.windowDays)))
        : cfg.windowDays;
    const artistLimit =
      typeof options?.artistLimit === 'number'
        ? Math.max(5, Math.min(80, Math.round(options.artistLimit)))
        : cfg.artistLimit;
    const cutoffMs = nowMs - windowDays * 86_400_000;

    const affinity = this.dailyDiscoveryService.computeArtistAffinities(Math.max(80, artistLimit * 2));
    // Library preference & artist commitment gate: exclude 1-song viral noise and generic collective names
    const nonBlocked = affinity.artists.filter(
      (a) => !a.blocked && !GENERIC_COLLECTIVE_ARTIST_RE.test(a.name.trim()),
    );
    const strongArtists = nonBlocked.filter(
      (a) =>
        a.pinned ||
        a.trackCount >= 3 ||
        (a.trackCount >= 2 && (a.starredCount >= 1 || (a.recentTrackCount ?? 0) >= 1)),
    );
    const qualifiedArtists =
      strongArtists.length >= 5
        ? strongArtists
        : nonBlocked.filter((a) => a.pinned || a.trackCount >= 2);
    const seedArtists = qualifiedArtists.slice(0, artistLimit);
    const artistMetaMap = new Map(
      seedArtists.map((a) => [normalizeArtistKey(a.name), a]),
    );

    // Build owned (cleanTitle::artistKey -> Set<normAlbum>) index to reject old-song reissues on different albums
    const lib = buildLibraryIndex(this.ctx);
    const ownedAlbumsByTitleArtist = new Map<string, Set<string>>();
    for (const entry of lib.entries) {
      const cleanNormTitle = normalizeDiscoveryToken(cleanTrackTitle(entry.dto.title));
      const normAlb = normalizeDiscoveryToken(entry.dto.album ?? '');
      if (!cleanNormTitle) continue;
      for (const a of entry.dto.artists) {
        const aKey = normalizeArtistKey(a);
        if (!aKey) continue;
        const compositeKey = `${cleanNormTitle}::${aKey}`;
        const set = ownedAlbumsByTitleArtist.get(compositeKey) ?? new Set<string>();
        if (normAlb) set.add(normAlb);
        ownedAlbumsByTitleArtist.set(compositeKey, set);
      }
    }

    const runId = options?.existingRunId || `radar_${crypto.randomBytes(8).toString('hex')}`;

    const updateProgress = (msg: string, scannedCount?: number) => {
      if (!options?.existingRunId) return;
      this.ctx.db
        .update(releaseRadarRuns)
        .set({
          progressMessage: msg,
          ...(scannedCount !== undefined ? { scannedArtists: scannedCount } : {}),
        })
        .where(eq(releaseRadarRuns.id, runId))
        .run();
    };

    updateProgress(`正在扫描 ${seedArtists.length} 位关注歌手的新发行...`, 0);

    const hasQQTarget = cfg.targets.some((t) => t.platform === 'qqmusic');
    const collected: Array<{ raw: RawNewReleaseTrack; seedArtist: string }> = [];

    // Controlled concurrency (4 workers) so scanning 30 artists finishes quickly without rate limits
    const queue = [...seedArtists];
    let completedArtists = 0;
    const workers = Array.from({ length: Math.min(4, Math.max(1, queue.length)) }, async () => {
      while (queue.length > 0) {
        const artist = queue.shift();
        if (!artist) break;
        const isCjk = hasCjkChars(artist.name);
        let hits: RawNewReleaseTrack[] = [];
        if (isCjk || hasQQTarget) {
          hits = await this.fetchQQRecentReleases(artist.name, cutoffMs, nowMs);
          if (hits.length === 0) {
            hits = await this.fetchDeezerRecentReleases(artist.name, cutoffMs, nowMs);
          }
        } else {
          hits = await this.fetchDeezerRecentReleases(artist.name, cutoffMs, nowMs);
          if (hits.length === 0) {
            hits = await this.fetchQQRecentReleases(artist.name, cutoffMs, nowMs);
          }
        }
        for (const h of hits) {
          collected.push({ raw: h, seedArtist: artist.name });
        }
        completedArtists++;
        if (completedArtists % 3 === 0 || completedArtists === seedArtists.length) {
          updateProgress(
            `已扫描 ${completedArtists} / ${seedArtists.length} 位歌手（发现 ${collected.length} 首候选）`,
            completedArtists,
          );
        }
      }
    });
    await Promise.all(workers);

    // Filter release types, junk/non-new tracks, old-song reissues, and deduplicate (prefer album over single)
    const dedupMap = new Map<string, ReleaseRadarTrackDto>();
    const typePriority: Record<ReleaseRadarType, number> = { album: 3, ep: 2, single: 1 };

    for (const { raw, seedArtist } of collected) {
      if (raw.releaseType === 'single' && !cfg.includeSingles) continue;
      if ((raw.releaseType === 'album' || raw.releaseType === 'ep') && !cfg.includeAlbums) continue;
      if (isExcludedRadarAlbum(raw.album)) continue;
      if (!isArtistMatchingSeed(raw.artists, seedArtist)) continue;
      if (isJunkNewReleaseTrack(raw)) continue;

      const primaryArtist = raw.artists[0] ?? seedArtist;
      const key = makeDiscoveryTrackKey(cleanTrackTitle(raw.title), primaryArtist);
      if (!key) continue;

      // Check library ownership & reject old-song reissues (same title by same artist already owned on an earlier/different album)
      const normCleanTitle = normalizeDiscoveryToken(cleanTrackTitle(raw.title));
      const normCandAlbum = normalizeDiscoveryToken(raw.album);
      let inLibrary = false;
      let isOldSongReissue = false;

      if (raw.isrc && affinity.ownedIsrcs.has(raw.isrc)) {
        inLibrary = true;
      }

      for (const a of [...raw.artists, seedArtist]) {
        const aKey = normalizeArtistKey(a);
        if (!aKey) continue;
        const ownedAlbums = ownedAlbumsByTitleArtist.get(`${normCleanTitle}::${aKey}`);
        if (ownedAlbums) {
          if (normCandAlbum && ownedAlbums.size > 0 && !ownedAlbums.has(normCandAlbum)) {
            isOldSongReissue = true;
            break;
          }
          inLibrary = true;
        }
      }

      if (isOldSongReissue) continue;

      const meta = artistMetaMap.get(normalizeArtistKey(seedArtist));
      const existing = dedupMap.get(key);
      if (!existing) {
        dedupMap.set(key, {
          id: `rtrk_${crypto.randomBytes(6).toString('hex')}`,
          title: raw.title,
          artists: raw.artists,
          album: raw.album,
          releaseType: raw.releaseType,
          releaseDate: raw.releaseDate,
          durationMs: raw.durationMs ?? null,
          isrc: raw.isrc ?? null,
          coverUrl: raw.coverUrl ?? null,
          previewUrl: raw.previewUrl ?? null,
          seedArtist,
          seedArtistTrackCount: meta?.trackCount,
          seedArtistPinned: meta?.pinned,
          inLibrary,
          platformLinks: { ...raw.platformLinks },
          savedToPlaylists: [],
        });
      } else {
        // Merge links & prefer album release entry over earlier single entry
        existing.platformLinks = { ...raw.platformLinks, ...existing.platformLinks };
        if (typePriority[raw.releaseType] > typePriority[existing.releaseType]) {
          existing.album = raw.album;
          existing.releaseType = raw.releaseType;
          if (raw.coverUrl) existing.coverUrl = raw.coverUrl;
        }
        if (!existing.previewUrl && raw.previewUrl) existing.previewUrl = raw.previewUrl;
        if (raw.releaseDate > existing.releaseDate) existing.releaseDate = raw.releaseDate;
      }
    }

    // Rank by composite score (library artist preference + recency) and cap per-album / per-artist flooding
    const maxAffinityScore = Math.max(1, ...seedArtists.map((a) => a.affinityScore));
    const scoreRadarTrack = (tr: ReleaseRadarTrackDto): number => {
      const meta = artistMetaMap.get(normalizeArtistKey(tr.seedArtist));
      const affinityNorm = meta ? meta.affinityScore / maxAffinityScore : 0.3;
      const pinnedBonus = meta?.pinned ? 0.35 : 0;
      const releaseMs = parseReleaseDateMs(tr.releaseDate) ?? nowMs;
      const ageDays = Math.max(0, (nowMs - releaseMs) / 86_400_000);
      const recencyNorm = Math.max(0, 1 - ageDays / Math.max(14, windowDays));
      return recencyNorm * 0.55 + affinityNorm * 0.45 + pinnedBonus;
    };

    const sortedCandidates = Array.from(dedupMap.values()).sort((a, b) => {
      const diff = scoreRadarTrack(b) - scoreRadarTrack(a);
      if (Math.abs(diff) > 0.001) return diff;
      if (b.releaseDate !== a.releaseDate) return b.releaseDate.localeCompare(a.releaseDate);
      return a.seedArtist.localeCompare(b.seedArtist);
    });

    const MAX_PER_ALBUM = 5;
    const MAX_PER_ARTIST = 6;
    const albumCounts = new Map<string, number>();
    const artistCounts = new Map<string, number>();
    const tracks: ReleaseRadarTrackDto[] = [];
    for (const tr of sortedCandidates) {
      const aKey = normalizeArtistKey(tr.seedArtist);
      const albKey = `${aKey}::${normalizeDiscoveryToken(tr.album)}`;
      const aCnt = artistCounts.get(aKey) ?? 0;
      const albCnt = albumCounts.get(albKey) ?? 0;
      if (aCnt >= MAX_PER_ARTIST || albCnt >= MAX_PER_ALBUM) continue;
      artistCounts.set(aKey, aCnt + 1);
      albumCounts.set(albKey, albCnt + 1);
      tracks.push(tr);
    }

    const uniqueReleases = new Set(
      tracks.map((t) => `${normalizeArtistKey(t.seedArtist)}::${normalizeDiscoveryToken(t.album)}`),
    );

    const pushedTargets: DailyDiscoveryPushResultDto[] = [];

    // Optional push to configured targets (only tracks not already in library, or all if none excluded)
    if (options?.pushToTargets && tracks.length > 0 && cfg.targets.length > 0) {
      const tracksToPush = tracks.filter((t) => !t.inLibrary);
      const effectivePushList = tracksToPush.length > 0 ? tracksToPush : tracks;
      for (const target of cfg.targets) {
        const res = await this.pushRadarTracksToTarget(target, effectivePushList);
        pushedTargets.push(res);
      }
    }

    // Optional notification digest via Telegram / Bark / Webhook
    let notified = false;
    const shouldNotify =
      options?.notify !== undefined ? options.notify : Boolean(cfg.notifyOnNew && options?.pushToTargets);
    if (shouldNotify && tracks.length > 0) {
      try {
        const notifSettings = this.syncService.getNotificationSettings();
        if (notifSettings.enabled) {
          const previewLines = tracks
            .slice(0, 8)
            .map((t) => `· ${t.artists.join(' / ')} - ${t.title}（${t.releaseDate}）`);
          const extraLine = tracks.length > 8 ? `\n...等共 ${tracks.length} 首新曲` : '';
          const res = await dispatchNotification(notifSettings, {
            event: 'sync_finished',
            title: `🎵 新歌雷达：发现 ${uniqueReleases.size} 张新发行（${tracks.length} 首）`,
            body: `${previewLines.join('\n')}${extraLine}`,
          });
          notified = res.ok;
        }
      } catch {
        notified = false;
      }
    }

    const pushSummary =
      pushedTargets.length > 0
        ? `；已推送 ${pushedTargets.map((p) => `${p.playlistName}(+${p.addedCount})`).join(' / ')}`
        : '';
    const summary =
      tracks.length > 0
        ? `扫描 ${seedArtists.length} 位关注歌手，近 ${windowDays} 天发现 ${uniqueReleases.size} 张新发行（${tracks.length} 首）${pushSummary}`
        : `扫描 ${seedArtists.length} 位关注歌手，近 ${windowDays} 天暂无新发行`;

    const runDto: ReleaseRadarRunDto = {
      id: runId,
      status: 'COMPLETED',
      progressMessage: null,
      errorMessage: null,
      scannedAt: nowMs,
      windowDays,
      scannedArtists: seedArtists.length,
      releaseCount: uniqueReleases.size,
      trackCount: tracks.length,
      tracks,
      pushedTargets,
      notified,
      summary,
    };

    if (options?.existingRunId) {
      this.ctx.db
        .update(releaseRadarRuns)
        .set({
          status: 'COMPLETED',
          progressMessage: null,
          errorMessage: null,
          scannedArtists: runDto.scannedArtists,
          releaseCount: runDto.releaseCount,
          trackCount: runDto.trackCount,
          tracksJson: JSON.stringify(runDto.tracks),
          pushedTargetsJson: JSON.stringify(runDto.pushedTargets),
          notified: runDto.notified,
          summary: runDto.summary,
        })
        .where(eq(releaseRadarRuns.id, runId))
        .run();
    } else {
      this.ctx.db
        .insert(releaseRadarRuns)
        .values({
          id: runDto.id,
          userId: getCurrentUserId(),
          status: 'COMPLETED',
          progressMessage: null,
          errorMessage: null,
          scannedAt: runDto.scannedAt,
          windowDays: runDto.windowDays,
          scannedArtists: runDto.scannedArtists,
          releaseCount: runDto.releaseCount,
          trackCount: runDto.trackCount,
          tracksJson: JSON.stringify(runDto.tracks),
          pushedTargetsJson: JSON.stringify(runDto.pushedTargets),
          notified: runDto.notified,
          summary: runDto.summary,
        })
        .run();
    }

    this.saveConfig({ ...cfg, lastScanAt: nowMs });
    return runDto;
  }

  private async resolveRadarTrackOnAccount(
    track: ReleaseRadarTrackDto,
    account: AccountContext<PlatformCredentials>,
  ): Promise<DailyDiscoveryTrackLinkDto | null> {
    const existing = track.platformLinks[account.platform];
    if (existing?.trackId) return existing;

    const adapter = this.adapters.get(account.platform);
    const sourceTrack: CanonicalTrack = {
      platform: track.platformLinks.qqmusic ? 'qqmusic' : 'deezer',
      trackId:
        track.platformLinks.qqmusic?.trackId ||
        track.platformLinks.deezer?.trackId ||
        track.id,
      title: track.title,
      artists: track.artists,
      album: track.album,
      ...(track.durationMs ? { durationMs: track.durationMs } : {}),
      ...(track.isrc ? { isrc: track.isrc } : {}),
    };

    const outcome = await matchTrackAcrossPlatforms({
      sourceTrack,
      targetAdapter: adapter,
      targetAccount: account,
      policy: 'PREFER_STUDIO',
      aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
      blockedArtists: new Set(this.syncService.getBlockedCoverArtists().map(normalizeArtistKey)),
      prematchEnricher: account.platform === 'spotify' ? prematchFreeMetadata : undefined,
      quotaSaverMode: account.platform === 'spotify',
    });

    const chosen =
      outcome.selectedCandidate ??
      (outcome.candidates[0] && outcome.candidates[0].score >= 0.78 ? outcome.candidates[0] : null);
    if (!chosen) return null;

    const link: DailyDiscoveryTrackLinkDto = {
      trackId: chosen.track.trackId,
      ...(chosen.track.externalUrl ? { url: chosen.track.externalUrl } : {}),
    };
    track.platformLinks[account.platform] = link;
    return link;
  }

  private async pushRadarTracksToTarget(
    target: DailyDiscoveryTargetDto,
    tracks: ReleaseRadarTrackDto[],
  ): Promise<DailyDiscoveryPushResultDto> {
    try {
      const account = this.syncService.loadAccountContext(target.accountId);
      const adapter = this.adapters.get(account.platform);

      const resolvedIds: string[] = [];
      let notFoundCount = 0;
      for (const tr of tracks) {
        const link = await this.resolveRadarTrackOnAccount(tr, account);
        if (link?.trackId) resolvedIds.push(link.trackId);
        else notFoundCount += 1;
      }

      const uniqueIds = [...new Set(resolvedIds)];
      if (uniqueIds.length === 0) {
        return {
          accountId: target.accountId,
          platform: account.platform,
          playlistId: target.playlistId,
          playlistName: target.playlistName,
          mode: target.mode,
          addedCount: 0,
          removedCount: 0,
          notFoundCount,
          status: 'FAILED',
          error: '未能匹配到可写入的新歌曲目',
        };
      }

      let removedCount = 0;
      if (
        target.mode === 'replace' &&
        target.managedByTunesync &&
        typeof adapter.removeTracks === 'function'
      ) {
        const existing = await adapter.getPlaylistTracks(account, target.playlistId);
        if (existing.length > 0) {
          const toRemove = [...new Set(existing.map((t) => t.trackId))];
          await adapter.removeTracks(account, target.playlistId, toRemove);
          removedCount = toRemove.length;
        }
      }

      await adapter.addTracks(account, target.playlistId, uniqueIds);
      return {
        accountId: target.accountId,
        platform: account.platform,
        playlistId: target.playlistId,
        playlistName: target.playlistName,
        mode: target.mode,
        addedCount: uniqueIds.length,
        removedCount,
        notFoundCount,
        status: notFoundCount > 0 ? 'PARTIAL' : 'SUCCESS',
      };
    } catch (err) {
      return {
        accountId: target.accountId,
        platform: target.platform,
        playlistId: target.playlistId,
        playlistName: target.playlistName,
        mode: target.mode,
        addedCount: 0,
        removedCount: 0,
        notFoundCount: tracks.length,
        status: 'FAILED',
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async createManagedTargetPlaylist(params: {
    accountId: string;
    name?: string;
    mode?: DailyDiscoveryTargetMode;
  }): Promise<{ target: DailyDiscoveryTargetDto; config: ReleaseRadarConfigDto }> {
    const account = this.syncService.loadAccountContext(params.accountId);
    const adapter = this.adapters.get(account.platform);
    if (!adapter.createPlaylist) {
      throw new DailyDiscoveryError(`平台 ${account.platform} 暂不支持自动新建歌单`, 400);
    }
    const playlistName = params.name?.trim() || 'Tunesync 新歌雷达';
    const created = await adapter.createPlaylist(account, {
      name: playlistName,
      description: '由 Tunesync 新歌雷达自动追踪关注歌手的新发行',
      isPublic: false,
    });
    const newTarget: DailyDiscoveryTargetDto = {
      accountId: account.id,
      platform: account.platform,
      accountName: account.displayName,
      playlistId: created.id,
      playlistName: created.name || playlistName,
      mode: params.mode ?? 'replace',
      managedByTunesync: true,
    };
    const cfg = this.getConfig();
    const updated = this.updateConfig({ targets: [...cfg.targets, newTarget] });
    return { target: newTarget, config: updated };
  }

  private mapRunRow(row: typeof releaseRadarRuns.$inferSelect): ReleaseRadarRunDto {
    return {
      id: row.id,
      status:
        row.status === 'RUNNING' || row.status === 'FAILED' ? row.status : 'COMPLETED',
      progressMessage: row.progressMessage ?? null,
      errorMessage: row.errorMessage ?? null,
      scannedAt: row.scannedAt,
      windowDays: row.windowDays,
      scannedArtists: row.scannedArtists,
      releaseCount: row.releaseCount,
      trackCount: row.trackCount,
      tracks: safeParseJson<ReleaseRadarTrackDto[]>(row.tracksJson, []),
      pushedTargets: safeParseJson<DailyDiscoveryPushResultDto[]>(row.pushedTargetsJson, []),
      notified: Boolean(row.notified),
      summary: row.summary,
    };
  }

  deleteRun(runId: string): boolean {
    const res = this.ctx.db
      .delete(releaseRadarRuns)
      .where(and(eq(releaseRadarRuns.id, runId), eq(releaseRadarRuns.userId, getCurrentUserId())))
      .run();
    return res.changes > 0;
  }

  deleteTrackFromRun(runId: string, trackId: string): ReleaseRadarRunDto | null {
    const row = this.ctx.db
      .select()
      .from(releaseRadarRuns)
      .where(and(eq(releaseRadarRuns.id, runId), eq(releaseRadarRuns.userId, getCurrentUserId())))
      .get();
    if (!row) return null;
    const tracks = safeParseJson<ReleaseRadarTrackDto[]>(row.tracksJson, []);
    const nextTracks = tracks.filter((t) => t.id !== trackId);
    if (nextTracks.length === tracks.length) return this.mapRunRow(row);

    const uniqueReleases = new Set(
      nextTracks.map((t) => `${normalizeArtistKey(t.seedArtist)}::${normalizeDiscoveryToken(t.album)}`),
    );
    this.ctx.db
      .update(releaseRadarRuns)
      .set({
        tracksJson: JSON.stringify(nextTracks),
        trackCount: nextTracks.length,
        releaseCount: uniqueReleases.size,
      })
      .where(eq(releaseRadarRuns.id, row.id))
      .run();

    const updated = this.ctx.db
      .select()
      .from(releaseRadarRuns)
      .where(eq(releaseRadarRuns.id, row.id))
      .get()!;
    return this.mapRunRow(updated);
  }

  removeArtistFromRun(runId: string, artistName: string): ReleaseRadarRunDto | null {
    const row = this.ctx.db
      .select()
      .from(releaseRadarRuns)
      .where(and(eq(releaseRadarRuns.id, runId), eq(releaseRadarRuns.userId, getCurrentUserId())))
      .get();
    if (!row) return null;
    const tracks = safeParseJson<ReleaseRadarTrackDto[]>(row.tracksJson, []);
    const nextTracks = tracks.filter(
      (t) =>
        !isArtistMatchingSeed([t.seedArtist], artistName) &&
        !isArtistMatchingSeed(t.artists, artistName),
    );
    const uniqueReleases = new Set(
      nextTracks.map((t) => `${normalizeArtistKey(t.seedArtist)}::${normalizeDiscoveryToken(t.album)}`),
    );
    this.ctx.db
      .update(releaseRadarRuns)
      .set({
        tracksJson: JSON.stringify(nextTracks),
        trackCount: nextTracks.length,
        releaseCount: uniqueReleases.size,
      })
      .where(eq(releaseRadarRuns.id, row.id))
      .run();

    const updated = this.ctx.db
      .select()
      .from(releaseRadarRuns)
      .where(eq(releaseRadarRuns.id, row.id))
      .get()!;
    return this.mapRunRow(updated);
  }

  getLatest(limit = 10): { latest: ReleaseRadarRunDto | null; history: ReleaseRadarRunDto[] } {
    const rows = this.ctx.db
      .select()
      .from(releaseRadarRuns)
      .where(eq(releaseRadarRuns.userId, getCurrentUserId()))
      .orderBy(desc(releaseRadarRuns.scannedAt))
      .limit(Math.max(1, Math.min(30, limit)))
      .all();
    const history = rows.map((r) => this.mapRunRow(r));
    return { latest: history[0] ?? null, history };
  }

  async saveTrackToPlaylist(params: {
    runId: string;
    trackId: string;
    accountId: string;
    playlistId: string;
    playlistName?: string;
  }): Promise<{ matchedPlatformTrackId: string; track: ReleaseRadarTrackDto }> {
    const row = this.ctx.db
      .select()
      .from(releaseRadarRuns)
      .where(and(eq(releaseRadarRuns.id, params.runId), eq(releaseRadarRuns.userId, getCurrentUserId())))
      .get();
    if (!row) throw new DailyDiscoveryError('未找到该新歌雷达记录', 404);
    const tracks = safeParseJson<ReleaseRadarTrackDto[]>(row.tracksJson, []);
    const targetTrack = tracks.find((t) => t.id === params.trackId);
    if (!targetTrack) throw new DailyDiscoveryError('未找到该新歌曲目', 404);

    const account = this.syncService.loadAccountContext(params.accountId);
    const adapter = this.adapters.get(account.platform);
    const link = await this.resolveRadarTrackOnAccount(targetTrack, account);
    if (!link?.trackId) {
      throw new DailyDiscoveryError(
        `未能在 ${account.platform} 匹配到「${targetTrack.title} - ${targetTrack.artists.join('/')}」`,
        404,
      );
    }

    await adapter.addTracks(account, params.playlistId, [link.trackId]);
    const savedRec: DailyDiscoverySavedRecordDto = {
      accountId: account.id,
      platform: account.platform,
      playlistId: params.playlistId,
      playlistName: params.playlistName?.trim() || params.playlistId,
      savedAt: Date.now(),
    };
    targetTrack.savedToPlaylists = [
      savedRec,
      ...targetTrack.savedToPlaylists.filter(
        (s) => !(s.accountId === savedRec.accountId && s.playlistId === savedRec.playlistId),
      ),
    ];

    this.ctx.db
      .update(releaseRadarRuns)
      .set({ tracksJson: JSON.stringify(tracks) })
      .where(eq(releaseRadarRuns.id, row.id))
      .run();

    return { matchedPlatformTrackId: link.trackId, track: targetTrack };
  }
}
