import crypto from 'node:crypto';
import { desc, eq, gte } from 'drizzle-orm';
import type {
  AiSettings,
  CanonicalTrack,
  DailyDiscoveryArtistAffinityDto,
  DailyDiscoveryBlockedTrackDto,
  DailyDiscoveryConfigDto,
  DailyDiscoveryHistoryResponseDto,
  DailyDiscoveryPushResultDto,
  DailyDiscoveryRunDto,
  DailyDiscoverySavedRecordDto,
  DailyDiscoverySourceKind,
  DailyDiscoveryTargetDto,
  DailyDiscoveryTargetMode,
  DailyDiscoveryTrackDto,
  DailyDiscoveryTrackLinkDto,
  Platform,
} from '@tunesync/shared';
import {
  AdapterRegistry,
  fetchWithRetry,
  type AccountContext,
  type PlatformCredentials,
} from '../adapters/index.js';
import {
  artistDiscoveryCache,
  dailyDiscoveryConfigs,
  dailyDiscoveryRuns,
  dailyDiscoveryTracks,
  platformAccounts,
  type DbContext,
} from '../db/index.js';
import { classifyTrackByRules, toSimplifiedChinese } from './classifier/rules.js';
import { buildLibraryIndex } from './library.js';
import { hasCjkChars, matchTrackAcrossPlatforms } from './matcher.js';
import { prematchFreeMetadata } from './prematch.js';
import type { SyncService } from './sync-engine.js';

const DEFAULT_CONFIG_ID = 'default';
const ARTIST_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const PROTECTED_FAVORITE_IDS = new Set([
  'liked',
  'loved',
  'lm',
  'll',
  'favorites',
  'favorite',
  '201',
  'me:tracks',
  'liked_songs',
  'liked_tracks',
  'library-songs',
]);

const PROTECTED_FAVORITE_NAME_RE =
  /^(我喜欢|我喜欢的音乐|我喜欢的歌|红心歌单|喜爱歌曲|资料库歌曲|默认收藏夹|liked\s*(songs?|tracks?|music|videos?)|favou?rite\s*(songs?|tracks?)|favou?rites?|my\s*favou?rites?|library\s*songs?)$/i;

export function isProtectedSystemFavoritePlaylist(
  playlistId: string,
  playlistName?: string,
): boolean {
  const pid = playlistId.trim().toLowerCase();
  if (PROTECTED_FAVORITE_IDS.has(pid)) return true;
  const name = (playlistName ?? '').trim();
  if (!name) return false;
  if (PROTECTED_FAVORITE_NAME_RE.test(name)) return true;
  if (/喜欢的音乐$/.test(name)) return true;
  return false;
}
const QQ_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

export class DailyDiscoveryError extends Error {
  constructor(
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'DailyDiscoveryError';
  }
}

export interface DiscoveredArtistTrack {
  title: string;
  subtitle?: string;
  artists: string[];
  album?: string;
  durationMs?: number;
  isrc?: string;
  coverUrl?: string;
  previewUrl?: string;
  rankIndex: number; // 1-based popularity rank for this artist
  platformLinks: Partial<Record<Platform, DailyDiscoveryTrackLinkDto>>;
}

interface AiArtistSuggestion {
  artist: string;
  reason: string;
}

export interface UpdateDailyDiscoveryConfigInput {
  enabled?: boolean;
  scheduleTime?: string;
  trackCount?: number;
  maxPerArtist?: number;
  cooldownDays?: number;
  exploreRatio?: number;
  minArtistTracks?: number;
  useAiExplore?: boolean;
  preferStudioOnly?: boolean;
  targets?: DailyDiscoveryTargetDto[];
  pinnedArtists?: string[];
  blockedArtists?: string[];
  blockedTracks?: DailyDiscoveryBlockedTrackDto[];
}

export function normalizeDiscoveryToken(raw: string): string {
  return toSimplifiedChinese(raw)
    .toLowerCase()
    .replace(/[\(\[（【][^)\]）】]*(?:live|现场|remaster|版|ver\.?|version|feat\.?|ft\.?|bonus|deluxe|radio|edit|mono|stereo|acoust|unplug|纯音乐|伴奏|dj)[^)\]）】]*[\)\]）】]/gi, ' ')
    .replace(/\b(?:feat|ft)\.?\s+.+$/i, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

export function normalizeArtistKey(raw: string): string {
  return toSimplifiedChinese(raw)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .trim();
}

export function makeDiscoveryTrackKey(title: string, primaryArtist: string): string {
  return `${normalizeDiscoveryToken(title)}::${normalizeArtistKey(primaryArtist)}`;
}

export function formatLocalDateStr(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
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
  return (
    authMode === 'public_only' &&
    (platform === 'qqmusic' ||
      platform === 'netease' ||
      platform === 'youtube_music' ||
      platform === 'youtube' ||
      platform === 'bilibili' ||
      platform === 'deezer')
  );
}

/**
 * Weighted sampling without replacement: favors higher-weight items while keeping daily variety.
 */
function weightedSampleWithoutReplacement<T>(
  items: Array<{ item: T; weight: number }>,
  count: number,
  rng: () => number = Math.random,
): T[] {
  const pool = items
    .filter((entry) => Number.isFinite(entry.weight) && entry.weight > 0)
    .map((entry) => ({ ...entry }));
  const picked: T[] = [];

  while (picked.length < count && pool.length > 0) {
    const totalWeight = pool.reduce((sum, e) => sum + e.weight, 0);
    if (totalWeight <= 0) break;
    let r = rng() * totalWeight;
    let chosenIdx = pool.length - 1;
    for (let i = 0; i < pool.length; i++) {
      r -= pool[i]!.weight;
      if (r <= 0) {
        chosenIdx = i;
        break;
      }
    }
    const [chosen] = pool.splice(chosenIdx, 1);
    if (chosen) picked.push(chosen.item);
  }
  return picked;
}

function isEnsembleChorusTrack(artists: string[]): boolean {
  if (artists.length >= 5) return true;
  return artists.some((a) => /^(群星|华语群星|群星合唱|various\s*artists?)$/i.test(a.trim()));
}

function isTrackJunkForDiscovery(track: DiscoveredArtistTrack, preferStudioOnly: boolean): boolean {
  if (isEnsembleChorusTrack(track.artists)) return true;
  const combinedMeta = `${track.title} ${track.subtitle ?? ''} ${track.album ?? ''}`;
  const cls = classifyTrackByRules({
    platform: 'qqmusic',
    trackId: 'probe',
    title: track.title,
    subtitle: track.subtitle,
    artists: track.artists,
    album: track.album,
    durationMs: track.durationMs,
  });
  if (cls.versionType === 'INSTRUMENTAL') return true;
  if (
    /伴奏|纯音乐|卡拉OK|消音|karaoke|instrumental|backing\s*track|dj版|慢摇|串烧|热播串烧|sped\s*up|slowed|reverb|8d|ringtone|铃声|和声|降调|升调|remix|电音版|试听版|演奏版|清唱|翻唱/i.test(
      combinedMeta,
    )
  ) {
    return true;
  }
  if (preferStudioOnly) {
    if (cls.versionType === 'LIVE' || cls.versionType === 'REMIX') {
      return true;
    }
    if (
      /尊享会|演唱会|音乐会|巡回|现场版|不插电|\blive\b|\bunplugged\b|\bacoustic\b/i.test(
        combinedMeta,
      )
    ) {
      return true;
    }
  }
  // Skip ultra-short skits/intros (< 65s) or huge DJ mixes (> 12 min)
  if (track.durationMs && (track.durationMs < 65_000 || track.durationMs > 12 * 60 * 1000)) {
    return true;
  }
  return false;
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

export class DailyDiscoveryService {
  constructor(
    private readonly ctx: DbContext,
    private readonly adapters: AdapterRegistry,
    private readonly syncService: SyncService,
  ) {}

  private ensureConfigRow(): typeof dailyDiscoveryConfigs.$inferSelect {
    let row = this.ctx.db
      .select()
      .from(dailyDiscoveryConfigs)
      .where(eq(dailyDiscoveryConfigs.id, DEFAULT_CONFIG_ID))
      .get();
    if (!row) {
      const now = Date.now();
      this.ctx.db
        .insert(dailyDiscoveryConfigs)
        .values({
          id: DEFAULT_CONFIG_ID,
          enabled: false,
          scheduleTime: '07:30',
          trackCount: 25,
          maxPerArtist: 2,
          cooldownDays: 30,
          exploreRatio: 25,
          minArtistTracks: 2,
          useAiExplore: true,
          preferStudioOnly: true,
          targetsJson: '[]',
          pinnedArtistsJson: '[]',
          blockedArtistsJson: '[]',
          blockedTracksJson: '[]',
          lastRunDate: null,
          lastRunAt: null,
          updatedAt: now,
        })
        .run();
      row = this.ctx.db
        .select()
        .from(dailyDiscoveryConfigs)
        .where(eq(dailyDiscoveryConfigs.id, DEFAULT_CONFIG_ID))
        .get()!;
    }
    return row;
  }

  getConfig(): DailyDiscoveryConfigDto {
    const row = this.ensureConfigRow();
    const accountRows = this.ctx.db.select().from(platformAccounts).all();
    const accMap = new Map(accountRows.map((a) => [a.id, a]));

    const rawTargets = safeParseJson<DailyDiscoveryTargetDto[]>(row.targetsJson, []);
    const targets: DailyDiscoveryTargetDto[] = rawTargets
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
      id: row.id,
      enabled: Boolean(row.enabled),
      scheduleTime: row.scheduleTime || '07:30',
      trackCount: row.trackCount,
      maxPerArtist: row.maxPerArtist,
      cooldownDays: row.cooldownDays,
      exploreRatio: row.exploreRatio,
      minArtistTracks: row.minArtistTracks,
      useAiExplore: Boolean(row.useAiExplore),
      preferStudioOnly: Boolean(row.preferStudioOnly),
      targets,
      pinnedArtists: safeParseJson<string[]>(row.pinnedArtistsJson, []),
      blockedArtists: safeParseJson<string[]>(row.blockedArtistsJson, []),
      blockedTracks: safeParseJson<DailyDiscoveryBlockedTrackDto[]>(row.blockedTracksJson, []),
      lastRunDate: row.lastRunDate ?? null,
      lastRunAt: row.lastRunAt ?? null,
      updatedAt: row.updatedAt,
    };
  }

  updateConfig(input: UpdateDailyDiscoveryConfigInput): DailyDiscoveryConfigDto {
    const current = this.getConfig();
    const now = Date.now();

    const scheduleTime =
      typeof input.scheduleTime === 'string' && /^\d{2}:\d{2}$/.test(input.scheduleTime.trim())
        ? input.scheduleTime.trim()
        : current.scheduleTime;
    const trackCount =
      typeof input.trackCount === 'number'
        ? Math.max(5, Math.min(50, Math.round(input.trackCount)))
        : current.trackCount;
    const maxPerArtist =
      typeof input.maxPerArtist === 'number'
        ? Math.max(1, Math.min(5, Math.round(input.maxPerArtist)))
        : current.maxPerArtist;
    const cooldownDays =
      typeof input.cooldownDays === 'number'
        ? Math.max(1, Math.min(180, Math.round(input.cooldownDays)))
        : current.cooldownDays;
    const exploreRatio =
      typeof input.exploreRatio === 'number'
        ? Math.max(0, Math.min(80, Math.round(input.exploreRatio)))
        : current.exploreRatio;
    const minArtistTracks =
      typeof input.minArtistTracks === 'number'
        ? Math.max(1, Math.min(20, Math.round(input.minArtistTracks)))
        : current.minArtistTracks;

    let targets = current.targets;
    if (Array.isArray(input.targets)) {
      const accountRows = this.ctx.db.select().from(platformAccounts).all();
      const accMap = new Map(accountRows.map((a) => [a.id, a]));
      const dedup = new Set<string>();
      const cleaned: DailyDiscoveryTargetDto[] = [];
      for (const t of input.targets) {
        const acc = accMap.get(t.accountId);
        if (!acc) continue;
        if (isReadOnlyAccountRow(acc.platform, acc.authMode)) {
          throw new DailyDiscoveryError(
            `账号「${acc.displayName}」为公开只读模式，无法作为每日发现写入目标`,
            403,
          );
        }
        const pid = t.playlistId?.trim();
        if (!pid) continue;
        const pName = t.playlistName?.trim() || pid;
        if (isProtectedSystemFavoritePlaylist(pid, pName)) {
          throw new DailyDiscoveryError(
            `系统收藏夹「${pName}」不支持设为每日发现目标，请新建专属空歌单`,
            400,
          );
        }
        const key = `${t.accountId}:${pid}`;
        if (dedup.has(key)) continue;
        dedup.add(key);
        const mode: DailyDiscoveryTargetMode =
          t.mode === 'append' || t.mode === 'daily_new' ? t.mode : 'replace';
        cleaned.push({
          accountId: t.accountId,
          platform: acc.platform as Platform,
          accountName: acc.displayName,
          playlistId: pid,
          playlistName: pName,
          mode,
          managedByTunesync: Boolean(t.managedByTunesync),
        });
      }
      targets = cleaned;
    }

    const dedupNames = (list: string[]): string[] => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const raw of list) {
        const trimmed = raw.trim();
        const key = normalizeArtistKey(trimmed);
        if (!trimmed || !key || seen.has(key)) continue;
        seen.add(key);
        out.push(trimmed);
      }
      return out;
    };

    const pinnedArtists = Array.isArray(input.pinnedArtists)
      ? dedupNames(input.pinnedArtists)
      : current.pinnedArtists;
    const blockedArtists = Array.isArray(input.blockedArtists)
      ? dedupNames(input.blockedArtists)
      : current.blockedArtists;

    let blockedTracks = current.blockedTracks;
    if (Array.isArray(input.blockedTracks)) {
      const seen = new Set<string>();
      blockedTracks = [];
      for (const bt of input.blockedTracks) {
        const key = bt.key?.trim() || makeDiscoveryTrackKey(bt.title, bt.artist);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        blockedTracks.push({
          key,
          title: bt.title.trim(),
          artist: bt.artist.trim(),
          blockedAt: bt.blockedAt || now,
        });
      }
    }

    this.ctx.db
      .update(dailyDiscoveryConfigs)
      .set({
        enabled: input.enabled !== undefined ? Boolean(input.enabled) : current.enabled,
        scheduleTime,
        trackCount,
        maxPerArtist,
        cooldownDays,
        exploreRatio,
        minArtistTracks,
        useAiExplore:
          input.useAiExplore !== undefined ? Boolean(input.useAiExplore) : current.useAiExplore,
        preferStudioOnly:
          input.preferStudioOnly !== undefined
            ? Boolean(input.preferStudioOnly)
            : current.preferStudioOnly,
        targetsJson: JSON.stringify(targets),
        pinnedArtistsJson: JSON.stringify(pinnedArtists),
        blockedArtistsJson: JSON.stringify(blockedArtists),
        blockedTracksJson: JSON.stringify(blockedTracks),
        updatedAt: now,
      })
      .where(eq(dailyDiscoveryConfigs.id, DEFAULT_CONFIG_ID))
      .run();

    return this.getConfig();
  }

  togglePinnedArtist(artistName: string, pinned: boolean): DailyDiscoveryConfigDto {
    const trimmed = artistName.trim();
    if (!trimmed) throw new DailyDiscoveryError('歌手名称不能为空', 400);
    const key = normalizeArtistKey(trimmed);
    const cfg = this.getConfig();
    const nextPinned = cfg.pinnedArtists.filter((a) => normalizeArtistKey(a) !== key);
    if (pinned) nextPinned.unshift(trimmed);
    // If pinning, automatically unblock that artist
    const nextBlocked = pinned
      ? cfg.blockedArtists.filter((a) => normalizeArtistKey(a) !== key)
      : cfg.blockedArtists;
    return this.updateConfig({ pinnedArtists: nextPinned, blockedArtists: nextBlocked });
  }

  toggleBlockedArtist(artistName: string, blocked: boolean): DailyDiscoveryConfigDto {
    const trimmed = artistName.trim();
    if (!trimmed) throw new DailyDiscoveryError('歌手名称不能为空', 400);
    const key = normalizeArtistKey(trimmed);
    const cfg = this.getConfig();
    const nextBlocked = cfg.blockedArtists.filter((a) => normalizeArtistKey(a) !== key);
    if (blocked) nextBlocked.unshift(trimmed);
    // If blocking, remove from pinned
    const nextPinned = blocked
      ? cfg.pinnedArtists.filter((a) => normalizeArtistKey(a) !== key)
      : cfg.pinnedArtists;
    return this.updateConfig({ blockedArtists: nextBlocked, pinnedArtists: nextPinned });
  }

  blockTrack(title: string, artist: string): DailyDiscoveryConfigDto {
    const t = title.trim();
    const a = artist.trim();
    if (!t) throw new DailyDiscoveryError('曲名不能为空', 400);
    const key = makeDiscoveryTrackKey(t, a);
    const cfg = this.getConfig();
    const filtered = cfg.blockedTracks.filter((bt) => bt.key !== key);
    filtered.unshift({ key, title: t, artist: a, blockedAt: Date.now() });
    return this.updateConfig({ blockedTracks: filtered });
  }

  unblockTrack(key: string): DailyDiscoveryConfigDto {
    const cfg = this.getConfig();
    return this.updateConfig({
      blockedTracks: cfg.blockedTracks.filter((bt) => bt.key !== key),
    });
  }

  /**
   * Computes ranked artist affinity profile directly from the user's cross-platform library.
   */
  computeArtistAffinities(limit = 60): {
    artists: DailyDiscoveryArtistAffinityDto[];
    ownedIsrcs: Set<string>;
    ownedPlatformIds: Set<string>;
    ownedTitleArtistKeys: Set<string>;
    ownedTitlesByArtist: Map<string, Set<string>>;
    totalLibraryTracks: number;
  } {
    const cfg = this.getConfig();
    const pinnedSet = new Set(cfg.pinnedArtists.map(normalizeArtistKey));
    const blockedSet = new Set([
      ...cfg.blockedArtists.map(normalizeArtistKey),
      ...this.syncService.getBlockedCoverArtists().map(normalizeArtistKey),
    ]);

    const lib = buildLibraryIndex(this.ctx);
    const ownedIsrcs = new Set<string>();
    const ownedPlatformIds = new Set<string>();
    const ownedTitleArtistKeys = new Set<string>();
    const ownedTitlesByArtist = new Map<string, Set<string>>();

    const artistAgg = new Map<
      string,
      {
        displayName: string;
        trackCount: number;
        starredCount: number;
        platforms: Set<Platform>;
        sampleTitles: string[];
      }
    >();

    for (const entry of lib.entries) {
      const dto = entry.dto;
      if (dto.isrc) ownedIsrcs.add(dto.isrc.trim().toUpperCase());
      for (const memberKey of entry.memberKeys) {
        ownedPlatformIds.add(memberKey);
      }
      const normTitle = normalizeDiscoveryToken(dto.title);
      for (const rawArtist of dto.artists) {
        const artistName = rawArtist.trim();
        const aKey = normalizeArtistKey(artistName);
        if (!artistName || !aKey) continue;

        if (normTitle) {
          ownedTitleArtistKeys.add(`${normTitle}::${aKey}`);
          let tSet = ownedTitlesByArtist.get(aKey);
          if (!tSet) {
            tSet = new Set<string>();
            ownedTitlesByArtist.set(aKey, tSet);
          }
          tSet.add(normTitle);
        }

        let agg = artistAgg.get(aKey);
        if (!agg) {
          agg = {
            displayName: artistName,
            trackCount: 0,
            starredCount: 0,
            platforms: new Set<Platform>(),
            sampleTitles: [],
          };
          artistAgg.set(aKey, agg);
        } else if (hasCjkChars(artistName) && !hasCjkChars(agg.displayName)) {
          // Prefer CJK display name when both CJK and Romanized appear
          agg.displayName = artistName;
        }
        agg.trackCount += 1;
        if (dto.starred) agg.starredCount += 1;
        for (const plat of entry.platforms) {
          agg.platforms.add(plat);
        }
        if (agg.sampleTitles.length < 4 && !agg.sampleTitles.includes(dto.title)) {
          agg.sampleTitles.push(dto.title);
        }
      }
    }

    // Ensure manually pinned artists are always represented even if not yet in library
    for (const pinnedName of cfg.pinnedArtists) {
      const aKey = normalizeArtistKey(pinnedName);
      if (aKey && !artistAgg.has(aKey)) {
        artistAgg.set(aKey, {
          displayName: pinnedName,
          trackCount: 0,
          starredCount: 0,
          platforms: new Set<Platform>(),
          sampleTitles: [],
        });
      }
    }

    const artists: DailyDiscoveryArtistAffinityDto[] = [];
    for (const [aKey, agg] of artistAgg.entries()) {
      const pinned = pinnedSet.has(aKey);
      const blocked = blockedSet.has(aKey);
      const affinityScore = agg.trackCount + agg.starredCount * 2 + (pinned ? 50 : 0);
      artists.push({
        name: agg.displayName,
        trackCount: agg.trackCount,
        starredCount: agg.starredCount,
        affinityScore,
        platforms: Array.from(agg.platforms),
        sampleTitles: agg.sampleTitles,
        pinned,
        blocked,
      });
    }

    artists.sort((a, b) => {
      if (a.blocked !== b.blocked) return a.blocked ? 1 : -1;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      if (b.affinityScore !== a.affinityScore) return b.affinityScore - a.affinityScore;
      return b.trackCount - a.trackCount;
    });

    return {
      artists: artists.slice(0, limit),
      ownedIsrcs,
      ownedPlatformIds,
      ownedTitleArtistKeys,
      ownedTitlesByArtist,
      totalLibraryTracks: lib.entries.length,
    };
  }

  // ---------------------------------------------------------------------------
  // Cached Artist Top Tracks & Similar Artists (QQ Music + Deezer, 0 Last.fm!)
  // ---------------------------------------------------------------------------

  private readCache<T>(cacheKey: string): T | null {
    const row = this.ctx.db
      .select()
      .from(artistDiscoveryCache)
      .where(eq(artistDiscoveryCache.cacheKey, cacheKey))
      .get();
    if (!row) return null;
    if (Date.now() - row.fetchedAt > ARTIST_CACHE_TTL_MS) return null;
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
        set: {
          payloadJson: JSON.stringify(payload),
          fetchedAt: now,
        },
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
        {
          headers: {
            Referer: 'https://y.qq.com/',
            'User-Agent': QQ_USER_AGENT,
          },
        },
        { retries: 1, timeoutMs: 8_000 },
      );
      if (!res.ok) return null;
      const json = (await res.json()) as {
        data?: {
          singer?: {
            itemlist?: Array<{ mid?: string; name?: string }>;
          };
        };
      };
      const items = json?.data?.singer?.itemlist ?? [];
      const wantedKey = normalizeArtistKey(artistName);
      // Prefer exact normalized name match to avoid tribute bands / fan clubs
      const exact = items.find((it) => it.mid && normalizeArtistKey(it.name ?? '') === wantedKey);
      const best =
        exact ??
        items.find((it) => {
          const k = normalizeArtistKey(it.name ?? '');
          return Boolean(it.mid && k && (k === wantedKey || (wantedKey.length >= 3 && k.startsWith(wantedKey) && k.length <= wantedKey.length + 2)));
        });
      const mid = best?.mid?.trim() || null;
      this.writeCache(key, { mid });
      return mid;
    } catch {
      return null;
    }
  }

  private async fetchQQArtistTopTracks(artistName: string, limit = 40): Promise<DiscoveredArtistTrack[]> {
    const cacheKey = `qq:top2:${normalizeArtistKey(artistName)}`;
    const cached = this.readCache<DiscoveredArtistTrack[]>(cacheKey);
    if (cached) return cached;

    const singerMid = await this.resolveQQSingerMid(artistName);
    if (!singerMid) {
      this.writeCache(cacheKey, []);
      return [];
    }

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
            comm: { ct: 24, cv: 0, uin: '0', g_tk: 5381, format: 'json' },
            req_0: {
              module: 'music.musichallSong.SongListInter',
              method: 'GetSingerSongList',
              param: { singerMid, begin: 0, num: Math.min(limit, 50), order: 1 },
            },
          }),
        },
        { retries: 1, timeoutMs: 10_000 },
      );
      if (!res.ok) return [];
      const json = (await res.json()) as {
        req_0?: {
          data?: {
            songList?: Array<{
              songInfo?: {
                mid?: string;
                name?: string;
                title?: string;
                subtitle?: string;
                interval?: number;
                isrc?: string;
                status?: number;
                action?: { switch?: number };
                singer?: Array<{ name?: string }>;
                album?: { name?: string; mid?: string };
              };
            }>;
          };
        };
      };
      const rawList = json?.req_0?.data?.songList ?? [];
      const out: DiscoveredArtistTrack[] = [];
      for (let i = 0; i < rawList.length; i++) {
        const info = rawList[i]?.songInfo;
        const mid = info?.mid?.trim();
        // Skip copyright-removed / unavailable tracks
        if (info?.action?.switch === 0 || info?.status === 2) continue;
        // Prefer info.title (which preserves version markers like "(Live)" / "(伴奏)") over bare info.name
        const rawTitle = (info?.title || info?.name || '').trim();
        const subtitle = info?.subtitle?.trim() || undefined;
        if (!mid || !rawTitle) continue;
        const artists = (info?.singer ?? [])
          .map((s) => s.name?.trim())
          .filter((n): n is string => Boolean(n));
        if (artists.length === 0) artists.push(artistName);
        const albumMid = info?.album?.mid?.trim();
        out.push({
          title: rawTitle,
          ...(subtitle ? { subtitle } : {}),
          artists,
          ...(info?.album?.name?.trim() ? { album: info.album.name.trim() } : {}),
          ...(typeof info?.interval === 'number' && info.interval > 0
            ? { durationMs: info.interval * 1000 }
            : {}),
          ...(info?.isrc?.trim() ? { isrc: info.isrc.trim().toUpperCase() } : {}),
          ...(albumMid
            ? { coverUrl: `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg` }
            : {}),
          rankIndex: i + 1,
          platformLinks: {
            qqmusic: {
              trackId: mid,
              url: `https://y.qq.com/n/ryqq/songDetail/${mid}`,
            },
          },
        });
      }
      this.writeCache(cacheKey, out);
      return out;
    } catch {
      return [];
    }
  }

  private async fetchQQSimilarArtists(artistName: string): Promise<string[]> {
    const cacheKey = `qq:sim:${normalizeArtistKey(artistName)}`;
    const cached = this.readCache<string[]>(cacheKey);
    if (cached) return cached;

    const singerMid = await this.resolveQQSingerMid(artistName);
    if (!singerMid) {
      this.writeCache(cacheKey, []);
      return [];
    }

    try {
      const url = `${getQQCApiBase()}/v8/fcg-bin/fcg_v8_simsinger.fcg?utf8=1&singer_mid=${encodeURIComponent(singerMid)}&start=0&num=12&format=json`;
      const res = await fetchWithRetry(
        url,
        { headers: { Referer: 'https://y.qq.com/', 'User-Agent': QQ_USER_AGENT } },
        { retries: 1, timeoutMs: 8_000 },
      );
      if (!res.ok) return [];
      const json = (await res.json()) as {
        singers?: { items?: Array<{ name?: string }> };
      };
      const names = (json?.singers?.items ?? [])
        .map((it) => it.name?.trim())
        .filter((n): n is string => Boolean(n));
      this.writeCache(cacheKey, names);
      return names;
    } catch {
      return [];
    }
  }

  private async resolveDeezerArtistId(artistName: string): Promise<number | null> {
    const key = `dz:id:${normalizeArtistKey(artistName)}`;
    const cached = this.readCache<{ id: number | null }>(key);
    if (cached) return cached.id;

    try {
      const url = `${getDeezerDiscoveryBase()}/search/artist?q=${encodeURIComponent(artistName)}&limit=5`;
      const res = await fetchWithRetry(url, { headers: { Accept: 'application/json' } }, { retries: 1, timeoutMs: 8_000 });
      if (!res.ok) return null;
      const json = (await res.json()) as { data?: Array<{ id?: number; name?: string }> };
      const items = json?.data ?? [];
      const wanted = normalizeArtistKey(artistName);
      const exact = items.find((a) => a.id && normalizeArtistKey(a.name ?? '') === wanted);
      const id = exact?.id ?? (items[0]?.id && wanted.length >= 4 && normalizeArtistKey(items[0].name ?? '').includes(wanted) ? items[0].id : null);
      this.writeCache(key, { id });
      return id;
    } catch {
      return null;
    }
  }

  private async fetchDeezerArtistTopTracks(artistName: string, limit = 40): Promise<DiscoveredArtistTrack[]> {
    const cacheKey = `dz:top:${normalizeArtistKey(artistName)}`;
    const cached = this.readCache<DiscoveredArtistTrack[]>(cacheKey);
    if (cached) return cached;

    const artistId = await this.resolveDeezerArtistId(artistName);
    if (!artistId) {
      this.writeCache(cacheKey, []);
      return [];
    }

    try {
      const url = `${getDeezerDiscoveryBase()}/artist/${artistId}/top?limit=${Math.min(limit, 50)}`;
      const res = await fetchWithRetry(url, { headers: { Accept: 'application/json' } }, { retries: 1, timeoutMs: 8_000 });
      if (!res.ok) return [];
      const json = (await res.json()) as {
        data?: Array<{
          id?: number | string;
          title?: string;
          duration?: number;
          isrc?: string;
          link?: string;
          preview?: string;
          artist?: { name?: string };
          contributors?: Array<{ name?: string }>;
          album?: { title?: string; cover_medium?: string; cover?: string };
        }>;
      };
      const out: DiscoveredArtistTrack[] = [];
      for (let i = 0; i < (json?.data ?? []).length; i++) {
        const raw = json.data![i]!;
        const id = raw.id !== undefined && raw.id !== null ? String(raw.id) : '';
        const title = raw.title?.trim() || '';
        if (!id || !title) continue;
        const artists =
          raw.contributors && raw.contributors.length > 0
            ? raw.contributors.map((c) => c.name?.trim()).filter((n): n is string => Boolean(n))
            : raw.artist?.name?.trim()
              ? [raw.artist.name.trim()]
              : [artistName];
        out.push({
          title,
          artists,
          ...(raw.album?.title?.trim() ? { album: raw.album.title.trim() } : {}),
          ...(typeof raw.duration === 'number' && raw.duration > 0
            ? { durationMs: raw.duration * 1000 }
            : {}),
          ...(raw.isrc?.trim() ? { isrc: raw.isrc.trim().toUpperCase() } : {}),
          ...(raw.album?.cover_medium || raw.album?.cover
            ? { coverUrl: raw.album.cover_medium || raw.album.cover }
            : {}),
          ...(raw.preview?.trim() ? { previewUrl: raw.preview.trim() } : {}),
          rankIndex: i + 1,
          platformLinks: {
            deezer: {
              trackId: id,
              url: raw.link?.trim() || `https://www.deezer.com/track/${id}`,
            },
          },
        });
      }
      this.writeCache(cacheKey, out);
      return out;
    } catch {
      return [];
    }
  }

  private async fetchDeezerRelatedArtists(artistName: string): Promise<string[]> {
    const cacheKey = `dz:sim:${normalizeArtistKey(artistName)}`;
    const cached = this.readCache<string[]>(cacheKey);
    if (cached) return cached;

    const artistId = await this.resolveDeezerArtistId(artistName);
    if (!artistId) {
      this.writeCache(cacheKey, []);
      return [];
    }

    try {
      const url = `${getDeezerDiscoveryBase()}/artist/${artistId}/related?limit=12`;
      const res = await fetchWithRetry(url, { headers: { Accept: 'application/json' } }, { retries: 1, timeoutMs: 8_000 });
      if (!res.ok) return [];
      const json = (await res.json()) as { data?: Array<{ name?: string }> };
      const names = (json?.data ?? [])
        .map((a) => a.name?.trim())
        .filter((n): n is string => Boolean(n));
      this.writeCache(cacheKey, names);
      return names;
    } catch {
      return [];
    }
  }

  /**
   * Fetches popular tracks for an artist using QQ Music + Deezer public APIs (zero Last.fm).
   * Merges QQ direct trackIds with Deezer 30s preview URLs & ISRCs where overlapping.
   */
  async fetchArtistTopTracks(
    artistName: string,
    preferQQFirst: boolean,
  ): Promise<DiscoveredArtistTrack[]> {
    const isCjk = hasCjkChars(artistName);
    const merged = new Map<string, DiscoveredArtistTrack>();

    const addList = (list: DiscoveredArtistTrack[]) => {
      for (const t of list) {
        const key = normalizeDiscoveryToken(t.title);
        if (!key) continue;
        const incomingIsJunk = isTrackJunkForDiscovery(t, true);
        const existing = merged.get(key);
        if (!existing) {
          merged.set(key, {
            ...t,
            platformLinks: { ...t.platformLinks },
          });
        } else if (isTrackJunkForDiscovery(existing, true) && !incomingIsJunk) {
          // Never allow an instrumental / remix / live track to shadow the Studio original
          merged.set(key, {
            ...t,
            platformLinks: { ...t.platformLinks },
          });
        } else if (!incomingIsJunk) {
          // NEVER overwrite an existing higher-ranked platformLink (prevents later Live/variant rows from hijacking the #1 Studio mid!)
          for (const [plat, link] of Object.entries(t.platformLinks) as Array<
            [Platform, DailyDiscoveryTrackLinkDto | undefined]
          >) {
            if (link && !existing.platformLinks[plat]) {
              existing.platformLinks[plat] = link;
            }
          }
          if (!existing.previewUrl && t.previewUrl) existing.previewUrl = t.previewUrl;
          if (!existing.coverUrl && t.coverUrl) existing.coverUrl = t.coverUrl;
          if (!existing.isrc && t.isrc) existing.isrc = t.isrc;
          if (!existing.album && t.album) existing.album = t.album;
          if (!existing.durationMs && t.durationMs) existing.durationMs = t.durationMs;
          existing.rankIndex = Math.min(existing.rankIndex, t.rankIndex);
        }
      }
    };

    if (isCjk || preferQQFirst) {
      const qq = await this.fetchQQArtistTopTracks(artistName, 40);
      addList(qq);
      if (qq.length < 10) {
        const dz = await this.fetchDeezerArtistTopTracks(artistName, 30);
        addList(dz);
      }
    } else {
      const dz = await this.fetchDeezerArtistTopTracks(artistName, 40);
      addList(dz);
      if (dz.length < 10) {
        const qq = await this.fetchQQArtistTopTracks(artistName, 30);
        addList(qq);
      }
    }

    return Array.from(merged.values()).sort((a, b) => a.rankIndex - b.rankIndex);
  }

  private async fetchSimilarArtistsGraph(artistName: string): Promise<string[]> {
    const isCjk = hasCjkChars(artistName);
    if (isCjk) {
      const qq = await this.fetchQQSimilarArtists(artistName);
      if (qq.length > 0) return qq;
      return this.fetchDeezerRelatedArtists(artistName);
    }
    const dz = await this.fetchDeezerRelatedArtists(artistName);
    if (dz.length > 0) return dz;
    return this.fetchQQSimilarArtists(artistName);
  }

  private async suggestArtistsWithAi(params: {
    aiSettings: AiSettings;
    favoriteArtists: DailyDiscoveryArtistAffinityDto[];
    blockedArtists: string[];
    coldStart: boolean;
  }): Promise<AiArtistSuggestion[]> {
    const { aiSettings, favoriteArtists, blockedArtists, coldStart } = params;
    if (aiSettings.mode === 'disabled') return [];
    const baseUrl = (aiSettings.baseUrl || '').replace(/\/+$/, '');
    const model = aiSettings.model?.trim();
    if (!baseUrl || !model) return [];

    const topSeedLines = favoriteArtists
      .slice(0, 15)
      .map((a) => `${a.name} (${a.trackCount}首${a.sampleTitles.length ? `: ${a.sampleTitles.slice(0, 2).join('、')}` : ''})`)
      .join('\n');

    const blockedLine = blockedArtists.slice(0, 30).join('、') || '无';
    const userPrompt = coldStart
      ? `用户目前曲库歌手较少（冷启动场景）。\n已有歌手：${topSeedLines || '暂无'}\n禁止出现的歌手：${blockedLine}\n请推荐 10 位家喻户晓、口碑极高、真实存在的华语及流行实力歌手或乐队。\n硬性要求：\n1. 严禁编造歌手名、严禁推荐无名素人/翻唱博主/山寨账号；\n2. 只推荐大众熟知、发行过至少多首热门代表作的歌手或乐队；\n3. 严格输出 JSON 数组，每项格式：{"artist":"歌手名","reason":"不超过18字的简短中文推荐理由"}，不要输出任何额外文字或 markdown。`
      : `以下是用户曲库中收藏最多的歌手：\n${topSeedLines}\n禁止出现的歌手（及上面已出现的歌手）：${blockedLine}\n请结合这些歌手的曲风、编曲节奏、声线气质和年代偏好，推荐 10 位风格或节奏高度相似、大众口碑好且真实知名但尚未出现在上述列表中的歌手或乐队。\n硬性要求：\n1. 严禁编造歌手名、严禁推荐无名素人/网络翻唱/山寨账号；\n2. 必须是真实知名、作品流传度高的专业歌手或乐队；\n3. 严格输出 JSON 数组，每项格式：{"artist":"歌手名","reason":"不超过18字的简短中文推荐理由"}，不要输出任何额外文字或 markdown。`;

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (aiSettings.mode === 'openai_compatible' && aiSettings.apiKey?.trim()) {
        headers.Authorization = `Bearer ${aiSettings.apiKey.trim()}`;
      }
      const endpoint = baseUrl.endsWith('/v1')
        ? `${baseUrl}/chat/completions`
        : `${baseUrl}/v1/chat/completions`;
      const res = await fetchWithRetry(
        endpoint,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            model,
            temperature: 0.7,
            messages: [
              {
                role: 'system',
                content:
                  'You are a music curator. Return ONLY a valid JSON array of { "artist": string, "reason": string }. Never recommend tribute bands, karaoke channels, or blocked artists.',
              },
              { role: 'user', content: userPrompt },
            ],
          }),
        },
        { retries: 0, timeoutMs: 25_000 },
      );
      if (!res.ok) return [];
      const json = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = json?.choices?.[0]?.message?.content?.trim() || '';
      const arrMatch = content.match(/\[[\s\S]*\]/);
      if (!arrMatch) return [];
      const parsed = JSON.parse(arrMatch[0]) as Array<{ artist?: string; reason?: string }>;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .map((item) => ({
          artist: String(item?.artist ?? '').trim(),
          reason: String(item?.reason ?? '').trim() || 'AI 相似曲风与节奏推荐',
        }))
        .filter((x) => x.artist.length > 0 && x.artist.length <= 60);
    } catch {
      return [];
    }
  }

  // ---------------------------------------------------------------------------
  // Daily Mix Generation + Target Push + Permanent Archive
  // ---------------------------------------------------------------------------

  async generateDailyMix(options?: {
    pushToTargets?: boolean;
    runDate?: string;
    trackCount?: number;
    rng?: () => number;
  }): Promise<DailyDiscoveryRunDto> {
    const cfg = this.getConfig();
    const runDate = options?.runDate || formatLocalDateStr(new Date());
    const pushToTargets = options?.pushToTargets !== false;
    const rng = options?.rng ?? Math.random;

    const affinity = this.computeArtistAffinities(80);
    const blockedArtistKeys = new Set([
      ...cfg.blockedArtists.map(normalizeArtistKey),
      ...this.syncService.getBlockedCoverArtists().map(normalizeArtistKey),
    ]);
    const blockedTrackKeys = new Set(cfg.blockedTracks.map((bt) => bt.key));

    // Cooldown: exclude tracks recommended in the last `cooldownDays` days
    const cooldownSinceMs = Date.now() - cfg.cooldownDays * 24 * 60 * 60 * 1000;
    const recentRows = this.ctx.db
      .select()
      .from(dailyDiscoveryTracks)
      .where(gte(dailyDiscoveryTracks.createdAt, cooldownSinceMs))
      .all();
    const cooldownKeys = new Set<string>();
    const cooldownIsrcs = new Set<string>();
    for (const r of recentRows) {
      const artists = safeParseJson<string[]>(r.artistsJson, []);
      cooldownKeys.add(makeDiscoveryTrackKey(r.title, artists[0] ?? ''));
      if (r.isrc) cooldownIsrcs.add(r.isrc.trim().toUpperCase());
    }

    const eligibleFavorites = affinity.artists.filter(
      (a) => !a.blocked && (a.pinned || a.trackCount >= cfg.minArtistTracks),
    );
    // Fallback if strict minArtistTracks yielded too few artists
    const fallbackFavorites =
      eligibleFavorites.length >= 3
        ? eligibleFavorites
        : affinity.artists.filter((a) => !a.blocked && (a.pinned || a.trackCount >= 1));

    const coldStart = fallbackFavorites.length < 3;
    const effectiveExploreRatio = coldStart
      ? Math.max(cfg.exploreRatio, 70)
      : cfg.exploreRatio;
    const targetTotal =
      typeof options?.trackCount === 'number' && Number.isFinite(options.trackCount)
        ? Math.max(5, Math.min(50, Math.round(options.trackCount)))
        : cfg.trackCount;
    const exploreSlotsTarget = Math.min(
      targetTotal,
      Math.round((targetTotal * effectiveExploreRatio) / 100),
    );
    const familiarSlotsTarget = Math.max(0, targetTotal - exploreSlotsTarget);

    const hasQQTarget = cfg.targets.some((t) => t.platform === 'qqmusic');
    const selected: Array<{
      track: DiscoveredArtistTrack;
      sourceKind: DailyDiscoverySourceKind;
      seedArtist: string;
      reason: string;
    }> = [];
    const selectedKeys = new Set<string>();
    const selectedIsrcs = new Set<string>();
    const countPerArtist = new Map<string, number>();

    const isAlreadyOwnedOrExcluded = (track: DiscoveredArtistTrack): boolean => {
      if (isTrackJunkForDiscovery(track, cfg.preferStudioOnly)) return true;
      for (const a of track.artists) {
        if (blockedArtistKeys.has(normalizeArtistKey(a))) return true;
      }
      const primaryArtist = track.artists[0] ?? '';
      const tKey = makeDiscoveryTrackKey(track.title, primaryArtist);
      if (blockedTrackKeys.has(tKey) || cooldownKeys.has(tKey) || selectedKeys.has(tKey)) {
        return true;
      }
      if (track.isrc) {
        const upIsrc = track.isrc.trim().toUpperCase();
        if (
          affinity.ownedIsrcs.has(upIsrc) ||
          cooldownIsrcs.has(upIsrc) ||
          selectedIsrcs.has(upIsrc)
        ) {
          return true;
        }
      }
      for (const [plat, link] of Object.entries(track.platformLinks)) {
        if (link?.trackId && affinity.ownedPlatformIds.has(`${plat}:${link.trackId}`)) {
          return true;
        }
      }
      const normTitle = normalizeDiscoveryToken(track.title);
      if (!normTitle) return true;
      for (const a of track.artists) {
        const aKey = normalizeArtistKey(a);
        if (affinity.ownedTitleArtistKeys.has(`${normTitle}::${aKey}`)) return true;
        const ownedTitles = affinity.ownedTitlesByArtist.get(aKey);
        if (ownedTitles && ownedTitles.has(normTitle)) return true;
      }
      return false;
    };

    const trySelectFromArtist = async (params: {
      artistName: string;
      sourceKind: DailyDiscoverySourceKind;
      seedArtist: string;
      reasonBuilder: (rank: number) => string;
      maxPick: number;
    }): Promise<number> => {
      const aKey = normalizeArtistKey(params.artistName);
      const alreadyCount = countPerArtist.get(aKey) ?? 0;
      const room = Math.min(params.maxPick, cfg.maxPerArtist - alreadyCount);
      if (room <= 0) return 0;

      const topTracks = await this.fetchArtistTopTracks(params.artistName, hasQQTarget);
      const cleanCatalog = topTracks.filter((t) => !isTrackJunkForDiscovery(t, cfg.preferStudioOnly));
      // Guardrail for AI-explored artists: reject obscure/hallucinated names with tiny catalogs (< 5 clean tracks)
      if (params.sourceKind === 'AI_EXPLORE' && cleanCatalog.length < 5) {
        return 0;
      }
      const candidates = cleanCatalog.filter((t) => {
        if (params.sourceKind === 'AI_EXPLORE' && t.rankIndex > 10) return false;
        return !isAlreadyOwnedOrExcluded(t);
      });
      if (candidates.length === 0) return 0;

      // Favor popular hits via inverse-rank weighting while preserving daily randomness.
      // Down-weight 3-4 artist group/variety tracks so solo hits & classic duets dominate.
      const maxWindow = params.sourceKind === 'AI_EXPLORE' ? 8 : 35;
      const weighted = candidates.slice(0, maxWindow).map((t, idx) => {
        const baseWeight = 1 / Math.pow(idx + 2, 0.65);
        const collabMultiplier =
          t.artists.length >= 3
            ? 0.3
            : t.artists.length === 2
              ? 0.85
              : 1.0;
        const primaryMatchBonus =
          t.artists.length >= 2 &&
          normalizeArtistKey(t.artists[0] ?? '') !== aKey &&
          normalizeArtistKey(t.artists[1] ?? '') !== aKey
            ? 0.4
            : 1.0;
        return {
          item: t,
          weight: baseWeight * collabMultiplier * primaryMatchBonus,
        };
      });
      const picked = weightedSampleWithoutReplacement(weighted, room, rng);
      let added = 0;
      for (const t of picked) {
        const primary = t.artists[0] ?? params.artistName;
        const key = makeDiscoveryTrackKey(t.title, primary);
        if (selectedKeys.has(key)) continue;
        selectedKeys.add(key);
        if (t.isrc) selectedIsrcs.add(t.isrc.trim().toUpperCase());
        countPerArtist.set(aKey, (countPerArtist.get(aKey) ?? 0) + 1);
        selected.push({
          track: t,
          sourceKind: params.sourceKind,
          seedArtist: params.seedArtist,
          reason: params.reasonBuilder(t.rankIndex),
        });
        added += 1;
      }
      return added;
    };

    // 1. Familiar favorite artists: weighted sample so pinned & high-collection artists appear frequently
    if (familiarSlotsTarget > 0 && fallbackFavorites.length > 0) {
      const sampledArtists = weightedSampleWithoutReplacement(
        fallbackFavorites.map((a) => ({
          item: a,
          weight: a.pinned ? Math.sqrt(a.affinityScore) * 2.2 : Math.sqrt(Math.max(1, a.affinityScore)),
        })),
        Math.min(fallbackFavorites.length, Math.max(familiarSlotsTarget + 6, 16)),
        rng,
      );

      for (const artist of sampledArtists) {
        if (selected.length >= familiarSlotsTarget) break;
        const remaining = familiarSlotsTarget - selected.length;
        const pick = Math.min(cfg.maxPerArtist, remaining);
        await trySelectFromArtist({
          artistName: artist.name,
          sourceKind: 'FAVORITE_ARTIST',
          seedArtist: artist.name,
          maxPick: pick,
          reasonBuilder: (rank) =>
            artist.pinned
              ? `置顶喜爱歌手「${artist.name}」· 热门漏网曲 #${rank}`
              : `曲库已收 ${artist.trackCount} 首「${artist.name}」· 热门漏网曲 #${rank}`,
        });
      }
    }

    // 2. Exploration & Cold-Start artists (AI + QQ/Deezer Similar Artist Graph, zero Last.fm)
    let aiUsed = false;
    const remainingForExplore = targetTotal - selected.length;
    if (remainingForExplore > 0 && (exploreSlotsTarget > 0 || coldStart || selected.length < targetTotal)) {
      const existingArtistKeys = new Set(fallbackFavorites.map((a) => normalizeArtistKey(a.name)));
      const explorePool: Array<{
        artist: string;
        sourceKind: DailyDiscoverySourceKind;
        seedArtist: string;
        reasonText: string;
        weight: number;
      }> = [];
      const seenExplore = new Set<string>();

      const pushExploreCandidate = (
        artist: string,
        sourceKind: DailyDiscoverySourceKind,
        seedArtist: string,
        reasonText: string,
        weight: number,
      ) => {
        const key = normalizeArtistKey(artist);
        if (!key || blockedArtistKeys.has(key) || seenExplore.has(key)) return;
        if (!coldStart && existingArtistKeys.has(key)) return;
        seenExplore.add(key);
        explorePool.push({ artist, sourceKind, seedArtist, reasonText, weight });
      };

      // 2A. AI style/rhythm/cold-start suggestions (strictly uses the 'discovery' AI scope!)
      if (cfg.useAiExplore) {
        const aiSettings = this.syncService.getAiSettingsForScope('discovery');
        if (aiSettings.mode !== 'disabled') {
          const aiSuggestions = await this.suggestArtistsWithAi({
            aiSettings,
            favoriteArtists: fallbackFavorites,
            blockedArtists: cfg.blockedArtists,
            coldStart,
          });
          if (aiSuggestions.length > 0) {
            aiUsed = true;
            for (const s of aiSuggestions) {
              pushExploreCandidate(s.artist, 'AI_EXPLORE', s.artist, `AI 推荐：${s.reason}`, 2.0);
            }
          }
        }
      }

      // 2B. Free Similar-Artist Graph (QQ fcg_v8_simsinger + Deezer /related)
      const graphSeeds = weightedSampleWithoutReplacement(
        fallbackFavorites.map((a) => ({ item: a, weight: Math.sqrt(Math.max(1, a.affinityScore)) })),
        Math.min(4, fallbackFavorites.length),
        rng,
      );
      for (const seed of graphSeeds) {
        const sims = await this.fetchSimilarArtistsGraph(seed.name);
        for (const simName of sims.slice(0, 6)) {
          pushExploreCandidate(
            simName,
            'SIMILAR_GRAPH',
            seed.name,
            `与「${seed.name}」曲风相近`,
            1.4,
          );
        }
      }

      // 2C. Graceful mainstream cold-start fallback if both library & AI are empty
      if (explorePool.length === 0 && coldStart) {
        const defaults = [
          '周杰伦',
          '陈奕迅',
          '林俊杰',
          '五月天',
          '陶喆',
          '孙燕姿',
          'Coldplay',
          'Ed Sheeran',
          'YOASOBI',
          'Taylor Swift',
        ];
        for (const name of defaults) {
          pushExploreCandidate(name, 'AI_EXPLORE', name, '口碑精选热门歌手（冷启动推荐）', 1.0);
        }
      }

      const sampledExplore = weightedSampleWithoutReplacement(
        explorePool.map((e) => ({ item: e, weight: e.weight })),
        Math.min(explorePool.length, remainingForExplore + 6),
        rng,
      );

      for (const exp of sampledExplore) {
        if (selected.length >= targetTotal) break;
        // Cap AI-explored artists to at most 1 track per day for higher variety & safety
        const perArtistCap = exp.sourceKind === 'AI_EXPLORE' ? 1 : 2;
        const maxPick = Math.min(cfg.maxPerArtist, targetTotal - selected.length, perArtistCap);
        await trySelectFromArtist({
          artistName: exp.artist,
          sourceKind: exp.sourceKind,
          seedArtist: exp.seedArtist,
          maxPick,
          reasonBuilder: (rank) => `${exp.reasonText} · 热门曲 #${rank}`,
        });
      }
    }

    // Interleave tracks so the same artist doesn't appear back-to-back
    const interleaved = this.interleaveByArtist(selected);

    // 3. Persist run & track archive in SQLite BEFORE pushing to external targets
    const now = Date.now();
    const runId = `daily_${crypto.randomBytes(8).toString('hex')}`;
    const familiarCount = interleaved.filter((x) => x.sourceKind === 'FAVORITE_ARTIST').length;
    const exploreCount = interleaved.length - familiarCount;

    const insertedTracks: DailyDiscoveryTrackDto[] = interleaved.map((entry, idx) => ({
      id: `dtrk_${crypto.randomBytes(8).toString('hex')}`,
      runId,
      runDate,
      position: idx + 1,
      title: entry.track.title,
      artists: entry.track.artists,
      album: entry.track.album ?? null,
      durationMs: entry.track.durationMs ?? null,
      isrc: entry.track.isrc ?? null,
      coverUrl: entry.track.coverUrl ?? null,
      previewUrl: entry.track.previewUrl ?? null,
      sourceKind: entry.sourceKind,
      seedArtist: entry.seedArtist,
      reason: entry.reason,
      platformLinks: entry.track.platformLinks,
      savedToPlaylists: [],
      createdAt: now,
    }));

    this.ctx.db
      .insert(dailyDiscoveryRuns)
      .values({
        id: runId,
        runDate,
        status: insertedTracks.length > 0 ? 'SUCCESS' : 'FAILED',
        trackCount: insertedTracks.length,
        familiarArtistCount: familiarCount,
        exploreArtistCount: exploreCount,
        aiUsed,
        pushedTargetsJson: '[]',
        summary:
          insertedTracks.length > 0
            ? `生成 ${insertedTracks.length} 首（喜爱歌手补漏 ${familiarCount} 首 · 探索发现 ${exploreCount} 首）`
            : '未挖掘到符合条件的候选曲目（请检查歌手黑名单或降低冷却天数）',
        createdAt: now,
      })
      .run();

    for (const tr of insertedTracks) {
      this.ctx.db
        .insert(dailyDiscoveryTracks)
        .values({
          id: tr.id,
          runId: tr.runId,
          runDate: tr.runDate,
          position: tr.position,
          title: tr.title,
          artistsJson: JSON.stringify(tr.artists),
          album: tr.album ?? null,
          durationMs: tr.durationMs ?? null,
          isrc: tr.isrc ?? null,
          coverUrl: tr.coverUrl ?? null,
          previewUrl: tr.previewUrl ?? null,
          sourceKind: tr.sourceKind,
          seedArtist: tr.seedArtist,
          reason: tr.reason,
          platformLinksJson: JSON.stringify(tr.platformLinks),
          savedToPlaylistsJson: '[]',
          createdAt: tr.createdAt,
        })
        .run();
    }

    // 4. Push today's playlist to each configured target app (QQ Music, Spotify, etc.)
    const pushedTargets: DailyDiscoveryPushResultDto[] = [];
    if (pushToTargets && insertedTracks.length > 0 && cfg.targets.length > 0) {
      for (const target of cfg.targets) {
        const pushRes = await this.pushTracksToTarget({
          target,
          tracks: insertedTracks,
          runDate,
          preferStudioOnly: cfg.preferStudioOnly,
        });
        pushedTargets.push(pushRes);
      }

      // Persist enriched platformLinks (e.g. Spotify trackIds resolved during push!)
      for (const tr of insertedTracks) {
        this.ctx.db
          .update(dailyDiscoveryTracks)
          .set({ platformLinksJson: JSON.stringify(tr.platformLinks) })
          .where(eq(dailyDiscoveryTracks.id, tr.id))
          .run();
      }
    }

    const anyPushFailed = pushedTargets.some((p) => p.status === 'FAILED');
    const anyPushSuccess = pushedTargets.some((p) => p.status !== 'FAILED');
    const finalStatus: 'SUCCESS' | 'PARTIAL' | 'FAILED' =
      insertedTracks.length === 0
        ? 'FAILED'
        : anyPushFailed
          ? anyPushSuccess
            ? 'PARTIAL'
            : 'PARTIAL'
          : 'SUCCESS';

    const pushSummaryPart =
      pushedTargets.length > 0
        ? `；已推送 ${pushedTargets.map((p) => `${p.playlistName}(+${p.addedCount})`).join(' / ')}`
        : '';
    const finalSummary =
      insertedTracks.length > 0
        ? `生成 ${insertedTracks.length} 首（喜爱歌手补漏 ${familiarCount} 首 · 探索发现 ${exploreCount} 首）${pushSummaryPart}`
        : '未挖掘到符合条件的候选曲目（请检查歌手黑名单或降低冷却天数）';

    this.ctx.db
      .update(dailyDiscoveryRuns)
      .set({
        status: finalStatus,
        pushedTargetsJson: JSON.stringify(pushedTargets),
        summary: finalSummary,
      })
      .where(eq(dailyDiscoveryRuns.id, runId))
      .run();

    this.ctx.db
      .update(dailyDiscoveryConfigs)
      .set({
        lastRunDate: runDate,
        lastRunAt: Date.now(),
        updatedAt: Date.now(),
      })
      .where(eq(dailyDiscoveryConfigs.id, DEFAULT_CONFIG_ID))
      .run();

    return {
      id: runId,
      runDate,
      status: finalStatus,
      trackCount: insertedTracks.length,
      familiarArtistCount: familiarCount,
      exploreArtistCount: exploreCount,
      aiUsed,
      pushedTargets,
      summary: finalSummary,
      createdAt: now,
      tracks: insertedTracks,
    };
  }

  private interleaveByArtist<T extends { track: DiscoveredArtistTrack }>(items: T[]): T[] {
    const remaining = [...items];
    const result: T[] = [];
    let lastArtist = '';

    while (remaining.length > 0) {
      let idx = remaining.findIndex(
        (x) => normalizeArtistKey(x.track.artists[0] ?? '') !== lastArtist,
      );
      if (idx === -1) idx = 0;
      const [picked] = remaining.splice(idx, 1);
      if (picked) {
        result.push(picked);
        lastArtist = normalizeArtistKey(picked.track.artists[0] ?? '');
      }
    }
    return result;
  }

  private async resolveTrackOnAccount(params: {
    track: DailyDiscoveryTrackDto;
    account: AccountContext<PlatformCredentials>;
    preferStudioOnly: boolean;
  }): Promise<DailyDiscoveryTrackLinkDto | null> {
    const { track, account, preferStudioOnly } = params;
    const existingLink = track.platformLinks[account.platform];
    if (existingLink?.trackId) {
      return existingLink;
    }

    const adapter = this.adapters.get(account.platform);
    const sourceTrack: CanonicalTrack = {
      platform: track.platformLinks.qqmusic ? 'qqmusic' : 'deezer',
      trackId:
        track.platformLinks.qqmusic?.trackId ||
        track.platformLinks.deezer?.trackId ||
        track.id,
      title: track.title,
      artists: track.artists,
      ...(track.album ? { album: track.album } : {}),
      ...(track.durationMs ? { durationMs: track.durationMs } : {}),
      ...(track.isrc ? { isrc: track.isrc } : {}),
    };

    const outcome = await matchTrackAcrossPlatforms({
      sourceTrack,
      targetAdapter: adapter,
      targetAccount: account,
      policy: preferStudioOnly ? 'PREFER_STUDIO' : 'KEEP_ORIGINAL',
      aiSettings: {
        mode: 'disabled',
        baseUrl: '',
        model: '',
      },
      blockedArtists: new Set(this.syncService.getBlockedCoverArtists().map(normalizeArtistKey)),
      prematchEnricher:
        account.platform === 'spotify' ? prematchFreeMetadata : undefined,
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
    track.platformLinks[account.platform] = link;
    return link;
  }

  private async pushTracksToTarget(params: {
    target: DailyDiscoveryTargetDto;
    tracks: DailyDiscoveryTrackDto[];
    runDate: string;
    preferStudioOnly: boolean;
  }): Promise<DailyDiscoveryPushResultDto> {
    const { target, tracks, runDate, preferStudioOnly } = params;
    try {
      const account = this.syncService.loadAccountContext(target.accountId);
      const adapter = this.adapters.get(account.platform);

      const resolvedIds: string[] = [];
      let notFoundCount = 0;

      for (const tr of tracks) {
        try {
          const link = await this.resolveTrackOnAccount({
            track: tr,
            account,
            preferStudioOnly,
          });
          if (link?.trackId) {
            resolvedIds.push(link.trackId);
          } else {
            notFoundCount += 1;
          }
        } catch {
          notFoundCount += 1;
        }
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
          error: '目标平台未能匹配到任何候选曲目',
        };
      }

      let activePlaylistId = target.playlistId;
      let activePlaylistName = target.playlistName;
      let removedCount = 0;

      if (target.mode === 'daily_new' && adapter.createPlaylist) {
        const created = await adapter.createPlaylist(account, {
          name: `${target.playlistName || 'Tunesync 每日发现'} · ${runDate}`,
          description: `Generated by Tunesync Daily Discovery (${runDate})`,
          initialTrackIds: uniqueIds,
        });
        return {
          accountId: target.accountId,
          platform: account.platform,
          playlistId: created.id,
          playlistName: created.name,
          mode: 'daily_new',
          addedCount: uniqueIds.length,
          removedCount: 0,
          notFoundCount,
          status: notFoundCount > 0 ? 'PARTIAL' : 'SUCCESS',
        };
      }

      if (isProtectedSystemFavoritePlaylist(activePlaylistId, activePlaylistName)) {
        return {
          accountId: target.accountId,
          platform: account.platform,
          playlistId: activePlaylistId,
          playlistName: activePlaylistName,
          mode: target.mode,
          addedCount: 0,
          removedCount: 0,
          notFoundCount,
          status: 'FAILED',
          error: `系统收藏夹「${activePlaylistName}」不支持设为每日发现目标，请改用专属日推歌单`,
        };
      }

      if (target.mode === 'replace' && typeof adapter.removeTracks === 'function') {
        const existing = await adapter.getPlaylistTracks(account, activePlaylistId);
        // Safety fuse: NEVER wipe any non-managed playlist that contains existing tracks!
        if (existing.length > 0 && target.managedByTunesync) {
          const toRemove = [...new Set(existing.map((t) => t.trackId))];
          await adapter.removeTracks(account, activePlaylistId, toRemove);
          removedCount = toRemove.length;
        } else if (existing.length > 0 && !target.managedByTunesync) {
          return {
            accountId: target.accountId,
            platform: account.platform,
            playlistId: activePlaylistId,
            playlistName: activePlaylistName,
            mode: target.mode,
            addedCount: 0,
            removedCount: 0,
            notFoundCount,
            status: 'FAILED',
            error: `目标歌单「${activePlaylistName}」已有 ${existing.length} 首歌且非托管歌单，请新建或绑定空歌单`,
          };
        }
      }

      await adapter.addTracks(account, activePlaylistId, uniqueIds);

      return {
        accountId: target.accountId,
        platform: account.platform,
        playlistId: activePlaylistId,
        playlistName: activePlaylistName,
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

  /**
   * 1-click helper to create a dedicated managed Daily Discovery playlist on an account (e.g. QQ Music / Spotify).
   */
  async createManagedTargetPlaylist(params: {
    accountId: string;
    name?: string;
    mode?: DailyDiscoveryTargetMode;
  }): Promise<{ target: DailyDiscoveryTargetDto; config: DailyDiscoveryConfigDto }> {
    const account = this.syncService.loadAccountContext(params.accountId);
    const adapter = this.adapters.get(account.platform);
    if (!adapter.createPlaylist) {
      throw new DailyDiscoveryError(`平台 ${account.platform} 暂不支持自动新建歌单`, 400);
    }

    const playlistName = params.name?.trim() || 'Tunesync 每日发现';
    const created = await adapter.createPlaylist(account, {
      name: playlistName,
      description: '由 Tunesync 每日发现自动维护的个性化热门漏网曲歌单',
      isPublic: false,
    });

    const defaultMode: DailyDiscoveryTargetMode =
      params.mode ??
      (typeof adapter.removeTracks === 'function' ? 'replace' : 'daily_new');

    const newTarget: DailyDiscoveryTargetDto = {
      accountId: account.id,
      platform: account.platform,
      accountName: account.displayName,
      playlistId: created.id,
      playlistName: created.name || playlistName,
      mode: defaultMode,
      managedByTunesync: true,
    };

    const cfg = this.getConfig();
    const updated = this.updateConfig({
      targets: [...cfg.targets, newTarget],
    });
    return { target: newTarget, config: updated };
  }

  /**
   * Safely binds an existing user-created playlist ONLY after verifying on the platform
   * that it is NOT a system Favorites/Liked list and currently contains 0 tracks.
   */
  async bindEmptyTargetPlaylist(params: {
    accountId: string;
    playlistId: string;
    playlistName?: string;
    mode?: DailyDiscoveryTargetMode;
  }): Promise<{ target: DailyDiscoveryTargetDto; config: DailyDiscoveryConfigDto }> {
    const account = this.syncService.loadAccountContext(params.accountId);
    const adapter = this.adapters.get(account.platform);
    const playlistId = params.playlistId.trim();
    const playlistName = params.playlistName?.trim() || playlistId;

    if (!playlistId) {
      throw new DailyDiscoveryError('请选择要绑定的空歌单', 400);
    }
    if (isProtectedSystemFavoritePlaylist(playlistId, playlistName)) {
      throw new DailyDiscoveryError(
        `系统收藏夹「${playlistName}」不支持设为每日发现目标，请新建专属日推歌单或选择普通空歌单`,
        400,
      );
    }

    const existingTracks = await adapter.getPlaylistTracks(account, playlistId);
    if (existingTracks.length > 0) {
      throw new DailyDiscoveryError(
        `歌单「${playlistName}」已有 ${existingTracks.length} 首歌，每日发现仅支持绑定空歌单`,
        400,
      );
    }

    const resolvedMode: DailyDiscoveryTargetMode =
      params.mode === 'append' ? 'append' : 'replace';

    const newTarget: DailyDiscoveryTargetDto = {
      accountId: account.id,
      platform: account.platform,
      accountName: account.displayName,
      playlistId,
      playlistName,
      mode: resolvedMode,
      managedByTunesync: true,
    };

    const cfg = this.getConfig();
    const updated = this.updateConfig({
      targets: [...cfg.targets, newTarget],
    });
    return { target: newTarget, config: updated };
  }

  // ---------------------------------------------------------------------------
  // History Archive & One-Click Save to Permanent Playlist
  // ---------------------------------------------------------------------------

  private mapTrackRow(row: typeof dailyDiscoveryTracks.$inferSelect): DailyDiscoveryTrackDto {
    return {
      id: row.id,
      runId: row.runId,
      runDate: row.runDate,
      position: row.position,
      title: row.title,
      artists: safeParseJson<string[]>(row.artistsJson, []),
      album: row.album ?? null,
      durationMs: row.durationMs ?? null,
      isrc: row.isrc ?? null,
      coverUrl: row.coverUrl ?? null,
      previewUrl: row.previewUrl ?? null,
      sourceKind: row.sourceKind as DailyDiscoverySourceKind,
      seedArtist: row.seedArtist,
      reason: row.reason,
      platformLinks: safeParseJson<Partial<Record<Platform, DailyDiscoveryTrackLinkDto>>>(
        row.platformLinksJson,
        {},
      ),
      savedToPlaylists: safeParseJson<DailyDiscoverySavedRecordDto[]>(
        row.savedToPlaylistsJson,
        [],
      ),
      createdAt: row.createdAt,
    };
  }

  private mapRunRow(
    row: typeof dailyDiscoveryRuns.$inferSelect,
    tracks?: DailyDiscoveryTrackDto[],
  ): DailyDiscoveryRunDto {
    return {
      id: row.id,
      runDate: row.runDate,
      status: row.status as 'SUCCESS' | 'PARTIAL' | 'FAILED',
      trackCount: row.trackCount,
      familiarArtistCount: row.familiarArtistCount,
      exploreArtistCount: row.exploreArtistCount,
      aiUsed: Boolean(row.aiUsed),
      pushedTargets: safeParseJson<DailyDiscoveryPushResultDto[]>(row.pushedTargetsJson, []),
      summary: row.summary,
      createdAt: row.createdAt,
      ...(tracks ? { tracks } : {}),
    };
  }

  getRunById(runId: string): DailyDiscoveryRunDto | null {
    const run = this.ctx.db
      .select()
      .from(dailyDiscoveryRuns)
      .where(eq(dailyDiscoveryRuns.id, runId))
      .get();
    if (!run) return null;
    const rows = this.ctx.db
      .select()
      .from(dailyDiscoveryTracks)
      .where(eq(dailyDiscoveryTracks.runId, runId))
      .all()
      .sort((a, b) => a.position - b.position);
    return this.mapRunRow(run, rows.map((r) => this.mapTrackRow(r)));
  }

  getHistory(params?: { search?: string; limit?: number }): DailyDiscoveryHistoryResponseDto {
    const limit = Math.max(1, Math.min(90, params?.limit ?? 30));
    const allRuns = this.ctx.db
      .select()
      .from(dailyDiscoveryRuns)
      .orderBy(desc(dailyDiscoveryRuns.runDate), desc(dailyDiscoveryRuns.createdAt))
      .all();

    const runs = allRuns.slice(0, limit).map((r, idx) => {
      if (idx === 0) {
        const tRows = this.ctx.db
          .select()
          .from(dailyDiscoveryTracks)
          .where(eq(dailyDiscoveryTracks.runId, r.id))
          .all()
          .sort((a, b) => a.position - b.position);
        return this.mapRunRow(r, tRows.map((tr) => this.mapTrackRow(tr)));
      }
      return this.mapRunRow(r);
    });

    const query = params?.search?.trim().toLowerCase();
    let matchedTracks: DailyDiscoveryTrackDto[] | undefined;
    if (query) {
      const simplifiedQ = toSimplifiedChinese(query).toLowerCase();
      const allTrackRows = this.ctx.db
        .select()
        .from(dailyDiscoveryTracks)
        .orderBy(desc(dailyDiscoveryTracks.runDate), desc(dailyDiscoveryTracks.createdAt))
        .all();
      matchedTracks = allTrackRows
        .map((r) => this.mapTrackRow(r))
        .filter((tr) => {
          const hay = toSimplifiedChinese(
            `${tr.title} ${tr.artists.join(' ')} ${tr.album ?? ''} ${tr.seedArtist} ${tr.reason} ${tr.runDate}`,
          ).toLowerCase();
          return hay.includes(simplifiedQ);
        })
        .slice(0, 100);
    }

    return {
      runs,
      ...(matchedTracks ? { matchedTracks } : {}),
      totalRuns: allRuns.length,
    };
  }

  deleteRun(runId: string): boolean {
    const existing = this.ctx.db
      .select({ id: dailyDiscoveryRuns.id })
      .from(dailyDiscoveryRuns)
      .where(eq(dailyDiscoveryRuns.id, runId))
      .get();
    if (!existing) return false;

    this.ctx.db
      .delete(dailyDiscoveryTracks)
      .where(eq(dailyDiscoveryTracks.runId, runId))
      .run();
    this.ctx.db
      .delete(dailyDiscoveryRuns)
      .where(eq(dailyDiscoveryRuns.id, runId))
      .run();
    return true;
  }

  async saveTrackToPlaylist(params: {
    trackId: string;
    accountId: string;
    playlistId: string;
    playlistName?: string;
  }): Promise<{
    track: DailyDiscoveryTrackDto;
    matchedPlatformTrackId: string;
  }> {
    const row = this.ctx.db
      .select()
      .from(dailyDiscoveryTracks)
      .where(eq(dailyDiscoveryTracks.id, params.trackId))
      .get();
    if (!row) {
      throw new DailyDiscoveryError('未找到该历史推荐曲目', 404);
    }

    const track = this.mapTrackRow(row);
    const account = this.syncService.loadAccountContext(params.accountId);
    const adapter = this.adapters.get(account.platform);

    const cfg = this.getConfig();
    const link = await this.resolveTrackOnAccount({
      track,
      account,
      preferStudioOnly: cfg.preferStudioOnly,
    });
    if (!link?.trackId) {
      throw new DailyDiscoveryError(
        `在目标平台（${account.displayName}）未找到「${track.title}」的匹配曲目`,
        404,
      );
    }

    await adapter.addTracks(account, params.playlistId, [link.trackId]);

    const savedEntry: DailyDiscoverySavedRecordDto = {
      accountId: account.id,
      platform: account.platform,
      playlistId: params.playlistId,
      playlistName: params.playlistName?.trim() || params.playlistId,
      savedAt: Date.now(),
    };
    const nextSaved = [
      ...track.savedToPlaylists.filter(
        (s) => !(s.accountId === savedEntry.accountId && s.playlistId === savedEntry.playlistId),
      ),
      savedEntry,
    ];
    track.savedToPlaylists = nextSaved;

    this.ctx.db
      .update(dailyDiscoveryTracks)
      .set({
        platformLinksJson: JSON.stringify(track.platformLinks),
        savedToPlaylistsJson: JSON.stringify(nextSaved),
      })
      .where(eq(dailyDiscoveryTracks.id, track.id))
      .run();

    return {
      track,
      matchedPlatformTrackId: link.trackId,
    };
  }
}
