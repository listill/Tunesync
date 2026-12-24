import crypto from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import { getCurrentUserId, hasActiveRequestUserContext, isCurrentUserAdmin } from './user-context.js';
import {
  isLocalMediaPlatform,
  isVideoPlatform,
  VersionPriorityTypeSchema,
  VideoMatchOptionsSchema,
  type AccountRetryNotFoundResultDto,
  type AiSettings,
  type CanonicalTrack,
  type DiscogsSettings,
  type DryRunResultDto,
  type DryRunTrackPreview,
  type MappingStatus,
  type MatchCandidate,
  type MissingTrackWebhookPayload,
  type MusicBrainzSettings,
  type NotificationSettings,
  type Platform,
  type ReviewReason,
  type RuleDiffDto,
  type RuleDiffDuplicateItem,
  type RuleDiffTrackItem,
  type RuleRetryNotFoundResultDto,
  type RuleSourceDto,
  type SyncRunDto,
  type TrackVersionType,
  type VersionClassification,
  type VersionPolicy,
  type VersionPriorityType,
  type VideoMatchOptions,
} from '@tunesync/shared';
import {
  appSettings,
  decryptJson,
  encryptJson,
  platformAccounts,
  playlistSnapshots,
  reviewQueue,
  syncRules,
  syncRuns,
  syncTrackMappings,
  trackCatalogCache,
  type DbContext,
} from '../db/index.js';
import {
  AdapterRegistry,
  chunkArray,
  computeTrackListFingerprint,
  isAppleMusicFavoriteSongsId,
  RateLimitError,
  type AccountContext,
  type MusicPlatformAdapter,
  type PlatformCredentials,
  type SpotifyCredentials,
} from '../adapters/index.js';
import {
  classifyTrackByRules,
  extractTitleVariants,
  normalizeComparable,
  resolveVersionPolicy,
} from './classifier/rules.js';
import { resolveArtistAliasesWithLlm } from './classifier/llm.js';
import { lookupMusicBrainzRecording } from './classifier/musicbrainz.js';
import {
  areTitlesMutuallyExclusive,
  artistSimilarity,
  buildArtistAliasLookup,
  findMissingDuetArtists,
  hasCjkChars,
  isCrossScriptArtistPair,
  matchTrackAcrossPlatforms,
  normalizeChineseNumeralsToArabic,
  titleSimilarity,
} from './matcher.js';
import { findBlockedCoverArtist } from './artist-guard.js';
import { prematchFreeMetadata } from './prematch.js';
import { syncEventBus } from './events.js';
import {
  classifyTracksMusicContent,
  makeMusicTrackKey,
  MUSIC_CATEGORY_LABELS,
} from './music-purifier.js';
import {
  dispatchMissingTracksWebhook,
  dispatchNotification,
  type NotificationMessage,
} from './notifier.js';
import {
  deduplicateMultiSourceTracks,
  getRuleSourceSpecs,
  type MultiSourceBatch,
  type MultiSourceBreakdownItem,
} from './multi-source.js';

const WRITE_FLUSH_BATCH_SIZE = 15;
const MIRROR_DELETE_CIRCUIT_MIN_COUNT = 5;

export function makeTrackCacheKey(platform: Platform, trackId: string): string {
  return `${platform}:${trackId}`;
}

/**
 * Only platforms with true multi-ISRC batch endpoints (20-25 ISRCs per single HTTP call)
 * should run upfront batch ISRC prefetch before the per-track sync loop.
 * 1-by-1 ISRC platforms (Spotify, Deezer, Qobuz) must resolve ISRCs inline per-track inside
 * Step 4 so live progress, abort signals, rate-limit cooldowns, and incremental flushes work smoothly.
 */
export function supportsTrueBatchIsrc(platform: Platform): boolean {
  return platform === 'apple_music' || platform === 'tidal';
}

async function prefetchBatchIsrcsSafe(params: {
  adapter: MusicPlatformAdapter<PlatformCredentials>;
  account: AccountContext<PlatformCredentials>;
  isrcs: string[];
  ruleId?: string;
  runId?: string;
  dryRun?: boolean;
  signal?: AbortSignal;
}): Promise<Map<string, CanonicalTrack[]> | undefined> {
  const { adapter, account, isrcs, ruleId, runId, dryRun, signal } = params;
  if (!supportsTrueBatchIsrc(account.platform)) return undefined;
  const unique = [...new Set(isrcs.map((s) => s.trim().toUpperCase()).filter(Boolean))];
  if (unique.length === 0 || signal?.aborted) return undefined;

  if (ruleId) {
    syncEventBus.emit({
      type: 'track_processed',
      ruleId,
      ...(runId ? { runId } : {}),
      ...(dryRun !== undefined ? { dryRun } : {}),
      message: `正在批量预查 ${unique.length} 首曲目的 ISRC...`,
      timestamp: Date.now(),
    });
  }

  try {
    const fetched = await adapter.searchByIsrc(account, unique);
    const normalized = new Map<string, CanonicalTrack[]>();
    for (const [k, v] of fetched.entries()) {
      normalized.set(k.trim().toUpperCase(), v);
    }
    // Mark queried-but-unmatched ISRCs as empty arrays so matcher skips redundant 1-by-1 retries
    for (const key of unique) {
      if (!normalized.has(key)) {
        normalized.set(key, []);
      }
    }
    return normalized;
  } catch (err) {
    if (err instanceof RateLimitError) {
      if (ruleId) {
        syncEventBus.emit({
          type: 'track_processed',
          ruleId,
          ...(runId ? { runId } : {}),
          ...(dryRun !== undefined ? { dryRun } : {}),
          message: `批量预查 ISRC 触发限流，已自动降级为逐曲匹配`,
          timestamp: Date.now(),
        });
      }
      return undefined;
    }
    throw err;
  }
}

function isTrackCopyrightWriteError(errMsg: string): boolean {
  // Never misclassify auth/cookie expiration, rate-limit, or WAF blocks as per-track copyright skips
  if (
    /code=(524|80105|1000|301|401|403)|HTTP (401|403|429)|Cookie|登录态|过期|风控/i.test(errMsg)
  ) {
    return false;
  }
  return /无版权|已下架|copyright|no copyright|not available in.*region|unavailable in.*storefront/i.test(
    errMsg,
  );
}

function isPublicOnlyReadOnlyAccount(account: { platform: Platform; authMode: string }): boolean {
  return (
    (account.platform === 'qqmusic' ||
      account.platform === 'netease' ||
      account.platform === 'youtube_music' ||
      account.platform === 'deezer') &&
    account.authMode === 'public_only'
  );
}

function sleepWithAbort(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function formatPlatformDisplayName(platform: Platform): string {
  if (platform === 'qqmusic') return 'QQ 音乐';
  if (platform === 'netease') return '网易云音乐';
  if (platform === 'apple_music') return 'Apple Music';
  if (platform === 'youtube_music') return 'YouTube Music';
  if (platform === 'tidal') return 'Tidal';
  if (platform === 'deezer') return 'Deezer';
  if (platform === 'qobuz') return 'Qobuz';
  if (platform === 'bilibili') return 'Bilibili';
  if (platform === 'youtube') return 'YouTube';
  if (platform === 'navidrome') return 'Navidrome';
  if (platform === 'jellyfin') return 'Jellyfin';
  if (platform === 'plex') return 'Plex';
  return 'Spotify';
}

export class SyncService {
  private readonly runningRules = new Map<string, AbortController>();
  private readonly liveRuleCounts = new Map<
    string,
    { sourceCount: number; targetCount: number; updatedAt: number }
  >();
  private artistAliasCache: Record<string, string[]> | null = null;
  private blockedCoverArtistsCache: string[] | null = null;
  private readonly aiSettingsCache = new Map<string, AiSettings>();
  private readonly notificationSettingsCache = new Map<string, NotificationSettings>();
  private readonly musicBrainzSettingsCache = new Map<string, MusicBrainzSettings>();
  private readonly discogsSettingsCache = new Map<
    string,
    { username: string; token?: string; hasToken: boolean }
  >();

  constructor(
    private readonly ctx: DbContext,
    private readonly adapters: AdapterRegistry,
  ) {
    this.recoverStaleRuns();
    this.loadPersistedLiveRuleCounts();
  }

  private loadPersistedLiveRuleCounts(): void {
    try {
      const row = this.ctx.db
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, 'live_rule_counts_json'))
        .get();
      if (!row?.valueEncrypted) return;
      const parsed = decryptJson<
        Record<string, { sourceCount?: number; targetCount?: number; updatedAt?: number }>
      >(row.valueEncrypted, this.ctx.dataDir);
      for (const [ruleId, entry] of Object.entries(parsed)) {
        if (
          typeof entry?.sourceCount === 'number' &&
          typeof entry?.targetCount === 'number'
        ) {
          this.liveRuleCounts.set(ruleId, {
            sourceCount: entry.sourceCount,
            targetCount: entry.targetCount,
            updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now(),
          });
        }
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  private persistLiveRuleCounts(): void {
    try {
      const obj: Record<string, { sourceCount: number; targetCount: number; updatedAt: number }> =
        {};
      for (const [ruleId, entry] of this.liveRuleCounts.entries()) {
        obj[ruleId] = entry;
      }
      const valueEncrypted = encryptJson(obj, this.ctx.dataDir);
      const now = Date.now();
      this.ctx.db
        .insert(appSettings)
        .values({ key: 'live_rule_counts_json', valueEncrypted, updatedAt: now })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: { valueEncrypted, updatedAt: now },
        })
        .run();
    } catch {
      // Ignore persistence failure
    }
  }

  getLiveRuleCounts(ruleId: string): {
    sourceCount: number;
    targetCount: number;
    updatedAt: number;
  } | null {
    return this.liveRuleCounts.get(ruleId) ?? null;
  }

  private setLiveRuleCounts(ruleId: string, sourceCount: number, targetCount: number): void {
    this.liveRuleCounts.set(ruleId, {
      sourceCount,
      targetCount,
      updatedAt: Date.now(),
    });
    this.persistLiveRuleCounts();
  }

  clearLiveRuleCounts(ruleId: string): void {
    this.liveRuleCounts.delete(ruleId);
    this.persistLiveRuleCounts();
  }

  private parseRuleVideoOptions(rule: { videoOptionsJson?: string | null }): VideoMatchOptions | null {
    if (!rule.videoOptionsJson) return null;
    try {
      const parsed = VideoMatchOptionsSchema.safeParse(JSON.parse(rule.videoOptionsJson));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private parseRuleVersionPriorities(rule: {
    versionPrioritiesJson?: string | null;
  }): VersionPriorityType[] | null {
    if (!rule.versionPrioritiesJson) return null;
    try {
      const arr = JSON.parse(rule.versionPrioritiesJson) as unknown;
      if (!Array.isArray(arr)) return null;
      const valid: VersionPriorityType[] = [];
      for (const item of arr) {
        const p = VersionPriorityTypeSchema.safeParse(item);
        if (p.success && !valid.includes(p.data)) valid.push(p.data);
      }
      return valid.length > 0 ? valid : null;
    } catch {
      return null;
    }
  }

  private getNotFoundRetryIntervalMs(rule: { notFoundRetryDays?: number | null }): number {
    const days = Math.min(Math.max(Number(rule.notFoundRetryDays ?? 7) || 7, 1), 90);
    return days * 24 * 60 * 60 * 1000;
  }

  private getRuleFilterSkipReason(
    track: CanonicalTrack,
    rule: {
      skipInstrumental?: boolean | null;
      skipRemix?: boolean | null;
      skipNonMusic?: boolean | null;
      excludeKeywords?: string | null;
    },
    musicContentMap?: Map<string, import('@tunesync/shared').MusicContentClassificationDto>,
  ): string | null {
    const rawKeywords = rule.excludeKeywords?.trim();
    if (rawKeywords) {
      const keywords = rawKeywords
        .split(/[,，;；\r\n]+/)
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean);
      if (keywords.length > 0) {
        const hay = [track.title, track.subtitle ?? '', ...track.artists, track.album ?? '']
          .join(' ')
          .toLowerCase();
        const hit = keywords.find((kw) => hay.includes(kw));
        if (hit) {
          return `命中排除关键词「${hit}」`;
        }
      }
    }

    if (rule.skipNonMusic && musicContentMap) {
      const cls = musicContentMap.get(makeMusicTrackKey(track.platform, track.trackId));
      if (cls && cls.verdict === 'NON_MUSIC' && (cls.source === 'MANUAL' || cls.confidence >= 0.65)) {
        const catLabel = MUSIC_CATEGORY_LABELS[cls.category] ?? '非音乐内容';
        return `规则已开启排除非音乐内容（${catLabel}：${cls.reason}）`;
      }
    }

    if (rule.skipInstrumental || rule.skipRemix) {
      const cls = classifyTrackByRules(track);
      if (rule.skipInstrumental && cls.versionType === 'INSTRUMENTAL') {
        return '规则已开启跳过纯音乐/伴奏';
      }
      if (rule.skipRemix && cls.versionType === 'REMIX') {
        return '规则已开启跳过 Remix/混音';
      }
    }

    return null;
  }

  isRuleRunning(ruleId: string): boolean {
    return this.runningRules.has(ruleId);
  }

  getRunningRuleIds(): string[] {
    return [...this.runningRules.keys()];
  }

  cancelSyncRule(ruleId: string): boolean {
    const controller = this.runningRules.get(ruleId);
    if (!controller) return false;
    controller.abort();
    return true;
  }

  /** Mark any leftover RUNNING runs from a previous process crash/restart as PARTIAL */
  private recoverStaleRuns(): void {
    const now = Date.now();
    this.ctx.db
      .update(syncRuns)
      .set({
        status: 'PARTIAL',
        errorMessage: '服务重启导致该次同步中断，剩余曲目将在下次同步自动续传',
        finishedAt: now,
      })
      .where(eq(syncRuns.status, 'RUNNING'))
      .run();
  }

  getArtistAliases(): Record<string, string[]> {
    return { ...this.loadArtistAliasCache() };
  }

  saveArtistAliases(aliases: Record<string, string[]>): void {
    this.saveArtistAliasCache(aliases);
  }

  clearRuntimeCaches(): void {
    this.artistAliasCache = null;
    this.blockedCoverArtistsCache = null;
    this.aiSettingsCache.clear();
    this.notificationSettingsCache.clear();
    this.musicBrainzSettingsCache.clear();
    this.discogsSettingsCache.clear();
  }

  reloadAfterBackupRestore(): void {
    this.clearRuntimeCaches();
    this.liveRuleCounts.clear();
    this.persistLiveRuleCounts();
  }

  getBlockedCoverArtists(): string[] {
    if (this.blockedCoverArtistsCache) return [...this.blockedCoverArtistsCache];
    const row = this.ctx.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, 'blocked_cover_artists'))
      .get();
    if (!row) {
      this.blockedCoverArtistsCache = [];
      return [];
    }
    try {
      const arr = decryptJson<unknown>(row.valueEncrypted, this.ctx.dataDir);
      this.blockedCoverArtistsCache = Array.isArray(arr)
        ? arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];
    } catch {
      this.blockedCoverArtistsCache = [];
    }
    return [...this.blockedCoverArtistsCache];
  }

  getBlockedCoverArtistsSet(): Set<string> {
    return new Set(
      this.getBlockedCoverArtists()
        .map((n) => normalizeComparable(n))
        .filter(Boolean),
    );
  }

  addBlockedCoverArtist(artistName: string): string[] {
    const trimmed = artistName.trim();
    if (!trimmed) return this.getBlockedCoverArtists();
    const current = this.getBlockedCoverArtists();
    const norm = normalizeComparable(trimmed);
    if (!current.some((x) => normalizeComparable(x) === norm)) {
      const next = [...current, trimmed].slice(-500);
      this.blockedCoverArtistsCache = next;
      const encrypted = encryptJson(next, this.ctx.dataDir);
      const now = Date.now();
      this.ctx.db
        .insert(appSettings)
        .values({ key: 'blocked_cover_artists', valueEncrypted: encrypted, updatedAt: now })
        .onConflictDoUpdate({
          target: appSettings.key,
          set: { valueEncrypted: encrypted, updatedAt: now },
        })
        .run();
      return [...next];
    }
    return current;
  }

  private loadArtistAliasCache(): Record<string, string[]> {
    if (this.artistAliasCache) return this.artistAliasCache;
    const row = this.ctx.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, 'artist_alias_cache'))
      .get();
    if (!row) {
      this.artistAliasCache = {};
      return this.artistAliasCache;
    }
    try {
      this.artistAliasCache = decryptJson<Record<string, string[]>>(
        row.valueEncrypted,
        this.ctx.dataDir,
      );
    } catch {
      this.artistAliasCache = {};
    }
    return this.artistAliasCache;
  }

  private saveArtistAliasCache(cache: Record<string, string[]>): void {
    this.artistAliasCache = cache;
    const encrypted = encryptJson(cache, this.ctx.dataDir);
    const now = Date.now();
    this.ctx.db
      .insert(appSettings)
      .values({ key: 'artist_alias_cache', valueEncrypted: encrypted, updatedAt: now })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { valueEncrypted: encrypted, updatedAt: now },
      })
      .run();
  }

  private makeCachedIsrcLookup(targetPlatform: Platform) {
    return (isrc: string): CanonicalTrack | null => {
      const row = this.ctx.db
        .select()
        .from(trackCatalogCache)
        .where(
          and(
            eq(trackCatalogCache.platform, targetPlatform),
            eq(trackCatalogCache.isrc, isrc),
          ),
        )
        .get();
      if (!row) return null;
      return {
        platform: row.platform as Platform,
        trackId: row.trackId,
        title: row.title,
        localizedTitles: row.localizedTitlesJson ? JSON.parse(row.localizedTitlesJson) : undefined,
        subtitle: row.subtitle ?? undefined,
        artists: JSON.parse(row.artistsJson) as string[],
        album: row.album ?? undefined,
        releaseDate: row.releaseDate ?? undefined,
        durationMs: row.durationMs ?? undefined,
        isrc: row.isrc ?? undefined,
        previewUrl: row.previewUrl ?? undefined,
        coverUrl: row.coverUrl ?? undefined,
        externalUrl: row.externalUrl ?? undefined,
      };
    };
  }

  private shouldUseFreePrematch(targetAccount: AccountContext<PlatformCredentials>): boolean {
    if (process.env.VITEST) return false;
    // Enable Plan 2 free Deezer/iTunes ISRC pre-matching when targeting Spotify without Pathfinder Web Search config
    if (targetAccount.platform === 'spotify') {
      const creds = targetAccount.credentials as SpotifyCredentials;
      return !creds.webSearchConfig;
    }
    return false;
  }

  private makeArtistAliasResolver(aiSettings: AiSettings) {
    return async (artistName: string, sampleTitle: string): Promise<string[]> => {
      const key = artistName.trim().toLowerCase();
      if (!key) return [];
      const cache = this.loadArtistAliasCache();
      if (cache[key]) return cache[key]!;
      const resolved = await resolveArtistAliasesWithLlm({
        settings: aiSettings,
        artistName,
        sampleTitle,
      });
      cache[key] = resolved;
      this.saveArtistAliasCache(cache);
      return resolved;
    };
  }

  private normalizeAiSettings(raw: Partial<AiSettings> | null | undefined): AiSettings {
    const mode = raw?.mode ?? 'disabled';
    const legacyBaseUrl = raw?.baseUrl?.trim() || 'http://127.0.0.1:11434/v1';
    const legacyModel = raw?.model?.trim() || 'qwen2.5:3b';
    const legacyApiKey = raw?.apiKey?.trim() || undefined;
    const hasDualFields = Boolean(raw?.ollama || raw?.cloud || raw?.routing);

    const ollama = {
      enabled: raw?.ollama?.enabled ?? mode === 'ollama',
      baseUrl:
        raw?.ollama?.baseUrl?.trim() ||
        (mode === 'ollama' ? legacyBaseUrl : 'http://127.0.0.1:11434/v1'),
      model:
        raw?.ollama?.model?.trim() ||
        (mode === 'ollama' ? legacyModel : 'qwen2.5:3b'),
    };

    const cloudApiKey = raw?.cloud?.apiKey?.trim() || legacyApiKey;
    const cloud = {
      enabled: raw?.cloud?.enabled ?? mode === 'openai_compatible',
      baseUrl:
        raw?.cloud?.baseUrl?.trim() ||
        (mode === 'openai_compatible' ? legacyBaseUrl : 'https://api.openai.com/v1'),
      model:
        raw?.cloud?.model?.trim() ||
        (mode === 'openai_compatible' ? legacyModel : 'gpt-4o-mini'),
      ...(cloudApiKey ? { apiKey: cloudApiKey } : {}),
    };

    const sanitizeSlot = (slot: AiSettings['mode']): AiSettings['mode'] => {
      if (slot === 'ollama' && !ollama.enabled) return 'disabled';
      if (slot === 'openai_compatible' && !cloud.enabled) return 'disabled';
      return slot;
    };

    const rawSyncSlot = hasDualFields ? (raw?.routing?.syncMatching ?? mode) : mode;
    const rawDiscoverySlot = hasDualFields
      ? (raw?.routing?.discovery ?? (cloud.enabled ? 'openai_compatible' : 'disabled'))
      : mode === 'openai_compatible'
        ? 'openai_compatible'
        : 'disabled';

    const routing = {
      syncMatching: sanitizeSlot(rawSyncSlot),
      discovery: sanitizeSlot(rawDiscoverySlot),
    };

    const effectivePrimaryMode = routing.syncMatching;
    const primaryBaseUrl =
      effectivePrimaryMode === 'openai_compatible'
        ? cloud.baseUrl
        : effectivePrimaryMode === 'ollama'
          ? ollama.baseUrl
          : legacyBaseUrl;
    const primaryModel =
      effectivePrimaryMode === 'openai_compatible'
        ? cloud.model
        : effectivePrimaryMode === 'ollama'
          ? ollama.model
          : legacyModel;

    return {
      mode: effectivePrimaryMode,
      baseUrl: primaryBaseUrl,
      model: primaryModel,
      ...(cloud.apiKey ? { apiKey: cloud.apiKey } : {}),
      ollama,
      cloud,
      routing,
    };
  }

  getAiSettings(): AiSettings {
    const cacheKey = getCurrentUserId();
    const cached = this.aiSettingsCache.get(cacheKey);
    if (cached) return structuredClone(cached);

    const row = this.ctx.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, 'ai_settings'))
      .get();

    const result = !row
      ? this.normalizeAiSettings(null)
      : this.normalizeAiSettings(decryptJson<AiSettings>(row.valueEncrypted, this.ctx.dataDir));
    this.aiSettingsCache.set(cacheKey, structuredClone(result));
    return result;
  }

  getAiSettingsForScope(scope: 'sync_matching' | 'discovery'): AiSettings {
    const full = this.getAiSettings();
    const slot = scope === 'discovery' ? full.routing?.discovery : full.routing?.syncMatching;
    if (slot === 'ollama' && full.ollama?.enabled) {
      return {
        mode: 'ollama',
        baseUrl: full.ollama.baseUrl,
        model: full.ollama.model,
      };
    }
    if (slot === 'openai_compatible' && full.cloud?.enabled) {
      return {
        mode: 'openai_compatible',
        baseUrl: full.cloud.baseUrl,
        model: full.cloud.model,
        ...(full.cloud.apiKey ? { apiKey: full.cloud.apiKey } : {}),
      };
    }
    return {
      mode: 'disabled',
      baseUrl: full.baseUrl,
      model: full.model,
    };
  }

  saveAiSettings(next: AiSettings): AiSettings {
    const existing = this.getAiSettings();
    const hasDualFields = Boolean(next.ollama || next.cloud || next.routing);

    let merged: AiSettings;
    if (hasDualFields) {
      const preservedKey =
        next.cloud?.apiKey?.trim() ||
        next.apiKey?.trim() ||
        existing.cloud?.apiKey ||
        existing.apiKey;
      merged = this.normalizeAiSettings({
        mode: next.routing?.syncMatching ?? next.mode,
        baseUrl: next.baseUrl,
        model: next.model,
        apiKey: preservedKey,
        ollama: {
          enabled: next.ollama?.enabled ?? existing.ollama?.enabled ?? false,
          baseUrl: next.ollama?.baseUrl?.trim() || existing.ollama?.baseUrl || 'http://127.0.0.1:11434/v1',
          model: next.ollama?.model?.trim() || existing.ollama?.model || 'qwen2.5:3b',
        },
        cloud: {
          enabled: next.cloud?.enabled ?? existing.cloud?.enabled ?? false,
          baseUrl: next.cloud?.baseUrl?.trim() || existing.cloud?.baseUrl || 'https://api.openai.com/v1',
          model: next.cloud?.model?.trim() || existing.cloud?.model || 'gpt-4o-mini',
          ...(preservedKey ? { apiKey: preservedKey } : {}),
        },
        routing: {
          syncMatching: next.routing?.syncMatching ?? existing.routing?.syncMatching ?? 'disabled',
          discovery: next.routing?.discovery ?? existing.routing?.discovery ?? 'disabled',
        },
      });
    } else {
      // Legacy single-mode payload compatibility (existing tests & older backups)
      const preservedKey =
        next.apiKey && next.apiKey.trim().length > 0
          ? next.apiKey.trim()
          : existing.cloud?.apiKey || existing.apiKey;
      merged = this.normalizeAiSettings({
        mode: next.mode,
        baseUrl: next.baseUrl?.trim() || existing.baseUrl || 'http://127.0.0.1:11434/v1',
        model: next.model?.trim() || existing.model || 'qwen2.5:3b',
        ...(preservedKey ? { apiKey: preservedKey } : {}),
        ollama: {
          enabled: next.mode === 'ollama',
          baseUrl:
            next.mode === 'ollama'
              ? next.baseUrl?.trim() || 'http://127.0.0.1:11434/v1'
              : existing.ollama?.baseUrl || 'http://127.0.0.1:11434/v1',
          model:
            next.mode === 'ollama'
              ? next.model?.trim() || 'qwen2.5:3b'
              : existing.ollama?.model || 'qwen2.5:3b',
        },
        cloud: {
          enabled: next.mode === 'openai_compatible',
          baseUrl:
            next.mode === 'openai_compatible'
              ? next.baseUrl?.trim() || 'https://api.openai.com/v1'
              : existing.cloud?.baseUrl || 'https://api.openai.com/v1',
          model:
            next.mode === 'openai_compatible'
              ? next.model?.trim() || 'gpt-4o-mini'
              : existing.cloud?.model || 'gpt-4o-mini',
          ...(preservedKey ? { apiKey: preservedKey } : {}),
        },
        routing: {
          syncMatching: next.mode,
          discovery: next.mode === 'openai_compatible' ? 'openai_compatible' : 'disabled',
        },
      });
    }

    const encrypted = encryptJson(merged, this.ctx.dataDir);
    const now = Date.now();
    this.ctx.db
      .insert(appSettings)
      .values({ key: 'ai_settings', valueEncrypted: encrypted, updatedAt: now })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { valueEncrypted: encrypted, updatedAt: now },
      })
      .run();
    this.aiSettingsCache.clear();
    this.aiSettingsCache.set(getCurrentUserId(), structuredClone(merged));
    return merged;
  }

  getNotificationSettings(): NotificationSettings {
    const cacheKey = getCurrentUserId();
    const cached = this.notificationSettingsCache.get(cacheKey);
    if (cached) return structuredClone(cached);

    const row = this.ctx.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, 'notification_settings'))
      .get();

    let result: NotificationSettings;
    if (!row) {
      result = {
        enabled: false,
        provider: 'webhook',
        webhookUrl: '',
        telegramBotToken: '',
        telegramChatId: '',
        hasTelegramBotToken: false,
        barkUrl: '',
        onSyncFinished: true,
        onlyNotifyWhenChanged: true,
        onAuthExpired: true,
        onSyncError: true,
        onMissingTracks: false,
        missingTrackWebhookUrl: '',
      };
    } else {
      const stored = decryptJson<NotificationSettings>(row.valueEncrypted, this.ctx.dataDir);
      result = {
        ...stored,
        onMissingTracks: stored.onMissingTracks ?? false,
        missingTrackWebhookUrl: stored.missingTrackWebhookUrl ?? '',
        hasTelegramBotToken: Boolean(stored.telegramBotToken?.trim()),
      };
    }
    this.notificationSettingsCache.set(cacheKey, structuredClone(result));
    return result;
  }

  saveNotificationSettings(next: NotificationSettings): NotificationSettings {
    const existing = this.getNotificationSettings();
    const merged: NotificationSettings = {
      enabled: Boolean(next.enabled),
      provider: next.provider ?? 'webhook',
      webhookUrl: next.webhookUrl?.trim() ?? '',
      telegramBotToken:
        next.telegramBotToken && next.telegramBotToken.trim().length > 0
          ? next.telegramBotToken.trim()
          : existing.telegramBotToken ?? '',
      telegramChatId: next.telegramChatId?.trim() ?? '',
      barkUrl: next.barkUrl?.trim() ?? '',
      onSyncFinished: next.onSyncFinished ?? true,
      onlyNotifyWhenChanged: next.onlyNotifyWhenChanged ?? true,
      onAuthExpired: next.onAuthExpired ?? true,
      onSyncError: next.onSyncError ?? true,
      onMissingTracks: next.onMissingTracks ?? false,
      missingTrackWebhookUrl: next.missingTrackWebhookUrl?.trim() ?? '',
    };

    const encrypted = encryptJson(merged, this.ctx.dataDir);
    const now = Date.now();
    this.ctx.db
      .insert(appSettings)
      .values({ key: 'notification_settings', valueEncrypted: encrypted, updatedAt: now })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { valueEncrypted: encrypted, updatedAt: now },
      })
      .run();

    const saved: NotificationSettings = {
      ...merged,
      hasTelegramBotToken: Boolean(merged.telegramBotToken?.trim()),
    };
    this.notificationSettingsCache.clear();
    this.notificationSettingsCache.set(getCurrentUserId(), structuredClone(saved));
    return saved;
  }

  getMusicBrainzSettings(): MusicBrainzSettings {
    const cacheKey = getCurrentUserId();
    const cached = this.musicBrainzSettingsCache.get(cacheKey);
    if (cached) return { ...cached };

    const row = this.ctx.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, 'musicbrainz_settings'))
      .get();

    let result: MusicBrainzSettings;
    if (!row) {
      result = {
        enabled: false,
        enrichMissingIsrc: true,
        assistVersionClassification: true,
      };
    } else {
      try {
        const stored = decryptJson<Partial<MusicBrainzSettings>>(row.valueEncrypted, this.ctx.dataDir);
        result = {
          enabled: Boolean(stored.enabled),
          enrichMissingIsrc: stored.enrichMissingIsrc ?? true,
          assistVersionClassification: stored.assistVersionClassification ?? true,
        };
      } catch {
        result = {
          enabled: false,
          enrichMissingIsrc: true,
          assistVersionClassification: true,
        };
      }
    }
    this.musicBrainzSettingsCache.set(cacheKey, { ...result });
    return result;
  }

  saveMusicBrainzSettings(input: MusicBrainzSettings): MusicBrainzSettings {
    const merged: MusicBrainzSettings = {
      enabled: Boolean(input.enabled),
      enrichMissingIsrc: Boolean(input.enrichMissingIsrc),
      assistVersionClassification: Boolean(input.assistVersionClassification),
    };
    const encrypted = encryptJson(merged, this.ctx.dataDir);
    const now = Date.now();
    this.ctx.db
      .insert(appSettings)
      .values({ key: 'musicbrainz_settings', valueEncrypted: encrypted, updatedAt: now })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { valueEncrypted: encrypted, updatedAt: now },
      })
      .run();
    this.musicBrainzSettingsCache.clear();
    this.musicBrainzSettingsCache.set(getCurrentUserId(), { ...merged });
    return merged;
  }

  getDiscogsSettings(): { username: string; token?: string; hasToken: boolean } {
    const cacheKey = getCurrentUserId();
    const cached = this.discogsSettingsCache.get(cacheKey);
    if (cached) return { ...cached };

    const row = this.ctx.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, 'discogs_settings'))
      .get();

    let result: { username: string; token?: string; hasToken: boolean };
    if (!row) {
      result = {
        username: '',
        hasToken: false,
      };
    } else {
      try {
        const stored = decryptJson<{ username?: string; token?: string }>(
          row.valueEncrypted,
          this.ctx.dataDir,
        );
        const username = stored.username?.trim() ?? '';
        const token = stored.token?.trim() || undefined;
        result = {
          username,
          ...(token ? { token } : {}),
          hasToken: Boolean(token),
        };
      } catch {
        result = {
          username: '',
          hasToken: false,
        };
      }
    }
    this.discogsSettingsCache.set(cacheKey, { ...result });
    return result;
  }

  saveDiscogsSettings(
    input: Partial<DiscogsSettings> & { clearToken?: boolean },
  ): { username: string; token?: string; hasToken: boolean } {
    const existing = this.getDiscogsSettings();
    const username = input.username !== undefined ? input.username.trim() : existing.username;
    let token: string | undefined;
    if (input.clearToken) {
      token = undefined;
    } else if (input.token !== undefined && input.token.trim().length > 0) {
      token = input.token.trim();
    } else {
      token = existing.token;
    }

    const toStore = {
      username,
      ...(token ? { token } : {}),
    };
    const encrypted = encryptJson(toStore, this.ctx.dataDir);
    const now = Date.now();
    this.ctx.db
      .insert(appSettings)
      .values({ key: 'discogs_settings', valueEncrypted: encrypted, updatedAt: now })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { valueEncrypted: encrypted, updatedAt: now },
      })
      .run();

    const saved = {
      username,
      ...(token ? { token } : {}),
      hasToken: Boolean(token),
    };
    this.discogsSettingsCache.clear();
    this.discogsSettingsCache.set(getCurrentUserId(), { ...saved });
    return saved;
  }

  async classifyTrack(track: CanonicalTrack): Promise<VersionClassification> {
    const ruleCls = classifyTrackByRules(track);
    const mbSettings = this.getMusicBrainzSettings();

    if (
      mbSettings.enabled &&
      mbSettings.assistVersionClassification &&
      ruleCls.confidence < 0.85
    ) {
      const mbInfo = await lookupMusicBrainzRecording({
        title: track.title,
        artists: track.artists,
        album: track.album,
        durationMs: track.durationMs,
      });
      if (mbInfo?.versionType) {
        const result: VersionClassification = {
          versionType: mbInfo.versionType,
          confidence: mbInfo.confidence,
          source: 'MUSICBRAINZ',
          reason: mbInfo.reason || `MusicBrainz 识别版本为 ${mbInfo.versionType}`,
        };
        this.upsertTrackCache({
          ...track,
          ...(mbSettings.enrichMissingIsrc && !track.isrc && mbInfo.isrc
            ? { isrc: mbInfo.isrc }
            : {}),
          versionType: result.versionType,
          versionConfidence: result.confidence,
          classifierSource: 'MUSICBRAINZ',
        });
        return result;
      }
    }

    return ruleCls;
  }

  notifyEvent(msg: NotificationMessage, hasChanges = true): void {
    if (process.env.VITEST) return;
    const settings = this.getNotificationSettings();
    if (!settings.enabled) return;
    if (msg.event === 'sync_finished') {
      if (!settings.onSyncFinished) return;
      if (settings.onlyNotifyWhenChanged && !hasChanges) return;
    } else if (msg.event === 'sync_error' && !settings.onSyncError) {
      return;
    } else if (msg.event === 'auth_expired' && !settings.onAuthExpired) {
      return;
    }
    void dispatchNotification(settings, msg).catch(() => {});
  }

  private loadTracksByCacheKeys(cacheKeys: string[]): Map<string, CanonicalTrack> {
    const map = new Map<string, CanonicalTrack>();
    const uniqueKeys = Array.from(new Set(cacheKeys.filter(Boolean)));
    if (uniqueKeys.length === 0) return map;
    for (const chunk of chunkArray(uniqueKeys, 500)) {
      const rows = this.ctx.db
        .select()
        .from(trackCatalogCache)
        .where(inArray(trackCatalogCache.cacheKey, chunk))
        .all();
      for (const row of rows) {
        map.set(row.cacheKey, {
          platform: row.platform as Platform,
          trackId: row.trackId,
          title: row.title,
          localizedTitles: row.localizedTitlesJson ? JSON.parse(row.localizedTitlesJson) : undefined,
          subtitle: row.subtitle ?? undefined,
          artists: JSON.parse(row.artistsJson) as string[],
          album: row.album ?? undefined,
          releaseDate: row.releaseDate ?? undefined,
          durationMs: row.durationMs ?? undefined,
          isrc: row.isrc ?? undefined,
          coverUrl: row.coverUrl ?? undefined,
          externalUrl: row.externalUrl ?? undefined,
          versionType: row.versionType as CanonicalTrack['versionType'],
        });
      }
    }
    return map;
  }

  private computeMirrorRemovals(params: {
    sourceTracks: CanonicalTrack[];
    existingMappings: Array<typeof syncTrackMappings.$inferSelect>;
    existingTargetIds: Set<string>;
    targetPlatform: Platform;
    circuitRatioPercent?: number | null;
    protectedTargetIds?: Set<string>;
  }): {
    targetIdsToRemove: string[];
    mappingIdsToRemove: string[];
    orphanMappingIds: string[];
    targetTracksPreview: CanonicalTrack[];
    circuitBreakerReason: string | null;
  } {
    const {
      sourceTracks,
      existingMappings,
      existingTargetIds,
      targetPlatform,
      circuitRatioPercent,
      protectedTargetIds,
    } = params;
    const ratioPct = Math.min(Math.max(Number(circuitRatioPercent ?? 30) || 30, 10), 100);
    const ratioLimit = ratioPct / 100;
    const currentSourceKeys = new Set(
      sourceTracks.map((t) => makeTrackCacheKey(t.platform, t.trackId)),
    );

    const syncedMappings = existingMappings.filter(
      (m) =>
        m.direction !== 'REVERSE' &&
        (m.status === 'SYNCED' || m.status === 'DEGRADED') &&
        Boolean(m.targetTrackKey),
    );
    const targetPrefix = `${targetPlatform}:`;

    // Protect any targetTrackKey still referenced by another surviving source track in the union
    const activeTargetKeys = new Set<string>();
    for (const m of syncedMappings) {
      if (currentSourceKeys.has(m.sourceTrackKey) && m.targetTrackKey) {
        activeTargetKeys.add(m.targetTrackKey);
      }
    }

    const targetIdsToRemove: string[] = [];
    const mappingIdsToRemove: string[] = [];
    const orphanMappingIds: string[] = [];
    const targetTracksPreview: CanonicalTrack[] = [];
    const previewCacheKeys: string[] = [];
    const seenTargetIds = new Set<string>();

    for (const m of existingMappings) {
      if (m.direction === 'REVERSE') continue;
      if (currentSourceKeys.has(m.sourceTrackKey)) continue;
      if ((m.status === 'SYNCED' || m.status === 'DEGRADED') && m.targetTrackKey) {
        const targetId = m.targetTrackKey.startsWith(targetPrefix)
          ? m.targetTrackKey.slice(targetPrefix.length)
          : m.targetTrackKey;
        mappingIdsToRemove.push(m.id);
        if (
          !activeTargetKeys.has(m.targetTrackKey) &&
          !protectedTargetIds?.has(targetId) &&
          existingTargetIds.has(targetId) &&
          !seenTargetIds.has(targetId)
        ) {
          seenTargetIds.add(targetId);
          targetIdsToRemove.push(targetId);
          previewCacheKeys.push(m.targetTrackKey);
        }
      } else {
        // Track was removed from source before it was ever synced; safe to clear stale mapping/review
        orphanMappingIds.push(m.id);
      }
    }

    if (previewCacheKeys.length > 0) {
      const cachedMap = this.loadTracksByCacheKeys(previewCacheKeys);
      for (const cacheKey of previewCacheKeys) {
        const cached = cachedMap.get(cacheKey);
        if (cached) targetTracksPreview.push(cached);
      }
    }

    let circuitBreakerReason: string | null = null;
    if (sourceTracks.length === 0 && syncedMappings.length > 0) {
      circuitBreakerReason =
        '源歌单本次拉取为空，为防接口异常误清空目标歌单，已触发安全熔断并跳过镜像删除';
    } else if (
      ratioPct < 100 &&
      targetIdsToRemove.length >= MIRROR_DELETE_CIRCUIT_MIN_COUNT &&
      targetIdsToRemove.length / Math.max(syncedMappings.length, 1) > ratioLimit
    ) {
      circuitBreakerReason = `待镜像移除 ${targetIdsToRemove.length} 首（超过已同步曲目 ${ratioPct}% 安全阈值），为防误删已暂停自动移除`;
    }

    return {
      targetIdsToRemove,
      mappingIdsToRemove,
      orphanMappingIds,
      targetTracksPreview,
      circuitBreakerReason,
    };
  }

  private isDeletedPlaceholderTrack(track: CanonicalTrack): boolean {
    if (
      track.availability !== 'UNAVAILABLE' ||
      track.unavailableReason !== 'DELETED_OR_PRIVATE'
    ) {
      return false;
    }
    const normTitle = track.title.trim().toLowerCase();
    return (
      normTitle === 'deleted video' ||
      normTitle === 'private video' ||
      normTitle === 'unavailable video' ||
      normTitle === '已删除的视频' ||
      normTitle === '私享视频' ||
      normTitle === '不可用的视频' ||
      normTitle === '[deleted video]' ||
      normTitle === '[private video]'
    );
  }

  private upsertUnresolvedReviewRow(
    mappingId: string,
    candidatesJson: string,
    reason: ReviewReason,
    ts: number,
  ): void {
    const existingUnresolved = this.ctx.db
      .select({ id: reviewQueue.id })
      .from(reviewQueue)
      .where(and(eq(reviewQueue.mappingId, mappingId), eq(reviewQueue.resolved, false)))
      .all();

    if (existingUnresolved.length > 0) {
      const keepId = existingUnresolved[0]!.id;
      this.ctx.db
        .update(reviewQueue)
        .set({
          candidatesJson,
          reason,
          createdAt: ts,
        })
        .where(eq(reviewQueue.id, keepId))
        .run();

      if (existingUnresolved.length > 1) {
        const dupIds = existingUnresolved.slice(1).map((r) => r.id);
        this.ctx.db
          .update(reviewQueue)
          .set({ resolved: true })
          .where(inArray(reviewQueue.id, dupIds))
          .run();
      }
      return;
    }

    this.ctx.db
      .insert(reviewQueue)
      .values({
        id: crypto.randomUUID(),
        mappingId,
        candidatesJson,
        reason,
        resolved: false,
        createdAt: ts,
      })
      .run();
  }

  private stripPlatformPrefix(trackKey: string, platform: Platform): string {
    const prefix = `${platform}:`;
    return trackKey.startsWith(prefix) ? trackKey.slice(prefix.length) : trackKey;
  }

  private computeBidirectionalRemovals(params: {
    sourceTracks: CanonicalTrack[];
    targetTracks: CanonicalTrack[];
    prevSourceIds: Set<string>;
    prevTargetIds: Set<string>;
    existingMappings: Array<typeof syncTrackMappings.$inferSelect>;
    sourcePlatform: Platform;
    targetPlatform: Platform;
    circuitRatioPercent?: number | null;
  }): {
    removeFromTargetIds: string[];
    removeFromTargetMappingIds: string[];
    removeFromSourceIds: string[];
    removeFromSourceMappingIds: string[];
    orphanMappingIds: string[];
    previewTracks: CanonicalTrack[];
    targetCircuitBreaker: string | null;
    sourceCircuitBreaker: string | null;
  } {
    const {
      sourceTracks,
      targetTracks,
      prevSourceIds,
      prevTargetIds,
      existingMappings,
      sourcePlatform,
      targetPlatform,
      circuitRatioPercent,
    } = params;
    const ratioPct = Math.min(Math.max(Number(circuitRatioPercent ?? 30) || 30, 10), 100);
    const ratioLimit = ratioPct / 100;

    const currentSourceIds = new Set(sourceTracks.map((t) => t.trackId));
    const currentTargetIds = new Set(targetTracks.map((t) => t.trackId));

    const syncedPairs = existingMappings.filter(
      (m) =>
        m.direction !== 'REVERSE' &&
        (m.status === 'SYNCED' || m.status === 'DEGRADED') &&
        Boolean(m.targetTrackKey),
    );

    const removeFromTargetIds: string[] = [];
    const removeFromTargetMappingIds: string[] = [];
    const removeFromSourceIds: string[] = [];
    const removeFromSourceMappingIds: string[] = [];
    const orphanMappingIds: string[] = [];
    const previewTracks: CanonicalTrack[] = [];
    const previewCacheKeys: string[] = [];
    const seenTargetDel = new Set<string>();
    const seenSourceDel = new Set<string>();

    for (const m of syncedPairs) {
      const aId = this.stripPlatformPrefix(m.sourceTrackKey, sourcePlatform);
      const bId = this.stripPlatformPrefix(m.targetTrackKey!, targetPlatform);
      const inA = currentSourceIds.has(aId);
      const inB = currentTargetIds.has(bId);
      const wasInA = prevSourceIds.has(aId);
      const wasInB = prevTargetIds.has(bId);

      if (!inA && inB && wasInA) {
        // Deleted on Side A since last snapshot -> remove from Side B
        removeFromTargetMappingIds.push(m.id);
        if (!seenTargetDel.has(bId)) {
          seenTargetDel.add(bId);
          removeFromTargetIds.push(bId);
          previewCacheKeys.push(m.targetTrackKey!);
        }
      } else if (inA && !inB && wasInB) {
        // Deleted on Side B since last snapshot -> remove from Side A
        removeFromSourceMappingIds.push(m.id);
        if (!seenSourceDel.has(aId)) {
          seenSourceDel.add(aId);
          removeFromSourceIds.push(aId);
          previewCacheKeys.push(m.sourceTrackKey);
        }
      } else if (!inA && !inB) {
        orphanMappingIds.push(m.id);
      }
    }

    if (previewCacheKeys.length > 0) {
      const cachedMap = this.loadTracksByCacheKeys(previewCacheKeys);
      for (const cacheKey of previewCacheKeys) {
        const cached = cachedMap.get(cacheKey);
        if (cached) previewTracks.push(cached);
      }
    }

    let targetCircuitBreaker: string | null = null;
    if (sourceTracks.length === 0 && prevSourceIds.size > 0 && syncedPairs.length > 0) {
      targetCircuitBreaker =
        '源歌单本次拉取为空，为防接口异常误清空目标歌单，已触发安全熔断并跳过 A→B 删除';
    } else if (
      ratioPct < 100 &&
      removeFromTargetIds.length >= MIRROR_DELETE_CIRCUIT_MIN_COUNT &&
      removeFromTargetIds.length / Math.max(syncedPairs.length, 1) > ratioLimit
    ) {
      targetCircuitBreaker = `待向目标端移除 ${removeFromTargetIds.length} 首（超过已同步曲目 ${ratioPct}% 阈值），已触发防误删熔断`;
    }

    let sourceCircuitBreaker: string | null = null;
    if (targetTracks.length === 0 && prevTargetIds.size > 0 && syncedPairs.length > 0) {
      sourceCircuitBreaker =
        '目标歌单本次拉取为空，为防接口异常误清空源歌单，已触发安全熔断并跳过 B→A 删除';
    } else if (
      ratioPct < 100 &&
      removeFromSourceIds.length >= MIRROR_DELETE_CIRCUIT_MIN_COUNT &&
      removeFromSourceIds.length / Math.max(syncedPairs.length, 1) > ratioLimit
    ) {
      sourceCircuitBreaker = `待向源端移除 ${removeFromSourceIds.length} 首（超过已同步曲目 ${ratioPct}% 阈值），已触发防误删熔断`;
    }

    return {
      removeFromTargetIds,
      removeFromTargetMappingIds,
      removeFromSourceIds,
      removeFromSourceMappingIds,
      orphanMappingIds,
      previewTracks,
      targetCircuitBreaker,
      sourceCircuitBreaker,
    };
  }

  markAccountExpired(accountId: string, message: string): void {
    try {
      this.ctx.db
        .update(platformAccounts)
        .set({
          healthStatus: 'EXPIRED',
          healthMessage: message,
          lastCheckedAt: Date.now(),
        })
        .where(eq(platformAccounts.id, accountId))
        .run();
    } catch {
      // Ignore DB update error during auth-expiry reporting
    }
  }

  /**
   * Proactively keeps QQ Music ~72h cookies alive by silently renewing any account
   * whose qm_keyst is >= 36h old (or recovering expired accounts with a valid refresh_token).
   */
  async keepaliveQQMusicAccounts(): Promise<void> {
    const qqAdapter = this.adapters.get('qqmusic') as {
      ensureFreshCookieIfNeeded?: (
        account: AccountContext<PlatformCredentials>,
        thresholdHours?: number,
      ) => Promise<boolean>;
      checkAuthHealth: (account: AccountContext<PlatformCredentials>) => Promise<{
        status: string;
        message?: string;
      }>;
    };
    if (!qqAdapter) return;

    const rows = this.ctx.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.platform, 'qqmusic'))
      .all();

    for (const row of rows) {
      if (row.authMode !== 'cookie') continue;
      try {
        const accountCtx = this.loadAccountContext(row.id);
        const refreshed =
          (await qqAdapter.ensureFreshCookieIfNeeded?.(accountCtx, 36)) ?? false;
        if (refreshed) {
          const health = await qqAdapter.checkAuthHealth(accountCtx);
          this.ctx.db
            .update(platformAccounts)
            .set({
              healthStatus: health.status,
              healthMessage: health.message,
              lastCheckedAt: Date.now(),
            })
            .where(eq(platformAccounts.id, row.id))
            .run();
        }
      } catch {
        // Best-effort background keepalive; never crash scheduler loop
      }
    }
  }

  /**
   * Proactively keeps Bilibili Web Cookie sessions alive using the user-supplied
   * `ac_time_value` (`refresh_token`) via Bilibili's official cookie/info + cookie/refresh flow.
   */
  async keepaliveBilibiliAccounts(): Promise<void> {
    const biliAdapter = this.adapters.get('bilibili') as {
      ensureFreshCookieIfNeeded?: (
        account: AccountContext<PlatformCredentials>,
      ) => Promise<boolean>;
      checkAuthHealth: (account: AccountContext<PlatformCredentials>) => Promise<{
        status: string;
        message?: string;
      }>;
    };
    if (!biliAdapter) return;

    const rows = this.ctx.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.platform, 'bilibili'))
      .all();

    for (const row of rows) {
      if (row.authMode !== 'cookie') continue;
      try {
        const accountCtx = this.loadAccountContext(row.id);
        const refreshed = (await biliAdapter.ensureFreshCookieIfNeeded?.(accountCtx)) ?? false;
        if (refreshed) {
          const health = await biliAdapter.checkAuthHealth(accountCtx);
          this.ctx.db
            .update(platformAccounts)
            .set({
              healthStatus: health.status,
              healthMessage: health.message,
              lastCheckedAt: Date.now(),
            })
            .where(eq(platformAccounts.id, row.id))
            .run();
        }
      } catch {
        // Best-effort background keepalive; never crash scheduler loop
      }
    }
  }

  loadAccountContext(accountId: string): AccountContext<PlatformCredentials> {
    const row = this.ctx.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.id, accountId))
      .get();

    if (!row || (hasActiveRequestUserContext() && row.userId !== getCurrentUserId())) {
      throw new Error(`账号不存在: ${accountId}`);
    }

    const creds = decryptJson<PlatformCredentials>(row.credentialsEncrypted, this.ctx.dataDir);
    return {
      id: row.id,
      platform: row.platform as Platform,
      displayName: row.displayName,
      storefront: row.storefront,
      authMode: row.authMode,
      credentials: creds,
      onAuthExpired: (message) => {
        this.markAccountExpired(row.id, message);
      },
      onCredentialsUpdated: async (updated) => {
        const encrypted = encryptJson(updated, this.ctx.dataDir);
        const storefront =
          'storefront' in updated
            ? updated.storefront
            : 'market' in updated
              ? updated.market ?? row.storefront
              : row.storefront;
        this.ctx.db
          .update(platformAccounts)
          .set({ credentialsEncrypted: encrypted, storefront })
          .where(eq(platformAccounts.id, row.id))
          .run();
      },
    };
  }

  private upsertTrackCache(track: CanonicalTrack): string {
    const key = makeTrackCacheKey(track.platform, track.trackId);
    const now = Date.now();
    this.ctx.db
      .insert(trackCatalogCache)
      .values({
        cacheKey: key,
        platform: track.platform,
        trackId: track.trackId,
        title: track.title,
        localizedTitlesJson: track.localizedTitles ? JSON.stringify(track.localizedTitles) : null,
        subtitle: track.subtitle ?? null,
        artistsJson: JSON.stringify(track.artists),
        album: track.album ?? null,
        releaseDate: track.releaseDate ?? null,
        durationMs: track.durationMs ?? null,
        isrc: track.isrc ?? null,
        previewUrl: track.previewUrl ?? null,
        coverUrl: track.coverUrl ?? null,
        externalUrl: track.externalUrl ?? null,
        versionType: track.versionType ?? 'UNKNOWN',
        classifierSource: track.classifierSource ?? 'RULE',
        versionConfidence: track.versionConfidence ?? 0,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: trackCatalogCache.cacheKey,
        set: {
          title: track.title,
          localizedTitlesJson: track.localizedTitles ? JSON.stringify(track.localizedTitles) : null,
          subtitle: track.subtitle ?? null,
          artistsJson: JSON.stringify(track.artists),
          album: track.album ?? null,
          durationMs: track.durationMs ?? null,
          isrc: track.isrc ?? null,
          previewUrl: track.previewUrl ?? null,
          coverUrl: track.coverUrl ?? null,
          versionType: track.versionType ?? 'UNKNOWN',
          classifierSource: track.classifierSource ?? 'RULE',
          versionConfidence: track.versionConfidence ?? 0,
          updatedAt: now,
        },
      })
      .run();
    return key;
  }

  private buildCrossSourceEquivContext(options?: {
    allMappings?: Array<typeof syncTrackMappings.$inferSelect>;
    userId?: string;
    seedTrackKeys?: Iterable<string>;
  }): {
    equivAdj: Map<string, Set<string>>;
    cachedIsrcByKey: Map<string, string>;
    cachedTitleTrackByKey: Map<string, CanonicalTrack>;
  } {
    let mappings: Array<typeof syncTrackMappings.$inferSelect>;
    if (options?.allMappings) {
      mappings = options.allMappings;
    } else {
      const scopeUserId = options?.userId ?? getCurrentUserId();
      const userRuleIds = this.ctx.db
        .select({ id: syncRules.id })
        .from(syncRules)
        .where(eq(syncRules.userId, scopeUserId))
        .all()
        .map((r) => r.id);
      mappings = [];
      for (const chunk of chunkArray(userRuleIds, 500)) {
        mappings.push(
          ...this.ctx.db
            .select()
            .from(syncTrackMappings)
            .where(inArray(syncTrackMappings.ruleId, chunk))
            .all(),
        );
      }
    }

    const equivAdj = new Map<string, Set<string>>();
    const linkEquiv = (a: string, b: string) => {
      if (!a || !b || a === b) return;
      let setA = equivAdj.get(a);
      if (!setA) {
        setA = new Set();
        equivAdj.set(a, setA);
      }
      setA.add(b);
      let setB = equivAdj.get(b);
      if (!setB) {
        setB = new Set();
        equivAdj.set(b, setB);
      }
      setB.add(a);
    };

    const confirmedMappings: Array<typeof syncTrackMappings.$inferSelect> = [];
    const relevantCacheKeys = new Set<string>();
    if (options?.seedTrackKeys) {
      for (const k of options.seedTrackKeys) {
        if (k) relevantCacheKeys.add(k);
      }
    }
    for (const m of mappings) {
      if (
        (m.status === 'SYNCED' || m.status === 'DEGRADED') &&
        m.sourceTrackKey &&
        m.targetTrackKey
      ) {
        confirmedMappings.push(m);
        relevantCacheKeys.add(m.sourceTrackKey);
        relevantCacheKeys.add(m.targetTrackKey);
      }
    }

    const cachedIsrcByKey = new Map<string, string>();
    const cachedTitleTrackByKey = new Map<string, CanonicalTrack>();
    if (relevantCacheKeys.size > 0) {
      for (const chunk of chunkArray(Array.from(relevantCacheKeys), 500)) {
        const cacheRows = this.ctx.db
          .select({
            cacheKey: trackCatalogCache.cacheKey,
            platform: trackCatalogCache.platform,
            trackId: trackCatalogCache.trackId,
            title: trackCatalogCache.title,
            localizedTitlesJson: trackCatalogCache.localizedTitlesJson,
            isrc: trackCatalogCache.isrc,
          })
          .from(trackCatalogCache)
          .where(inArray(trackCatalogCache.cacheKey, chunk))
          .all();
        for (const row of cacheRows) {
          if (row.isrc?.trim()) {
            cachedIsrcByKey.set(row.cacheKey, row.isrc.trim().toUpperCase());
          }
          cachedTitleTrackByKey.set(row.cacheKey, {
            platform: row.platform as Platform,
            trackId: row.trackId,
            title: row.title,
            localizedTitles: row.localizedTitlesJson
              ? JSON.parse(row.localizedTitlesJson)
              : undefined,
            artists: [],
          });
        }
      }
    }

    for (const m of confirmedMappings) {
      const targetTrackKey = m.targetTrackKey!;
      const cachedSrc = cachedTitleTrackByKey.get(m.sourceTrackKey);
      const cachedDst = cachedTitleTrackByKey.get(targetTrackKey);
      if (cachedSrc && cachedDst && areTitlesMutuallyExclusive(cachedSrc, cachedDst)) {
        continue;
      }
      linkEquiv(m.sourceTrackKey, targetTrackKey);
    }

    return { equivAdj, cachedIsrcByKey, cachedTitleTrackByKey };
  }

  private async fetchAndMergeRuleSources(
    rule: typeof syncRules.$inferSelect,
    options?: {
      prefetchedSourceTracks?: CanonicalTrack[];
      prefetchedSourceMap?: Map<string, CanonicalTrack[]>;
      emitProgress?: boolean;
      runId?: string;
      dryRun?: boolean;
    },
  ): Promise<{
    isMultiSource: boolean;
    tracks: CanonicalTrack[];
    crossSourceDedupCount: number;
    sourceBreakdown: MultiSourceBreakdownItem[];
    resolvedSources: RuleSourceDto[];
    warnings: string[];
  }> {
    const sourceSpecs = getRuleSourceSpecs(rule);
    const primaryAccount = this.loadAccountContext(rule.sourceAccountId);

    if (sourceSpecs.length <= 1) {
      const primarySpec = sourceSpecs[0]!;
      const primaryAdapter = this.adapters.get(primaryAccount.platform);
      const cacheKey = `${primarySpec.accountId}:${primarySpec.playlistId}`;
      const tracks =
        options?.prefetchedSourceTracks ??
        options?.prefetchedSourceMap?.get(cacheKey) ??
        (await primaryAdapter.getPlaylistTracks(primaryAccount, primarySpec.playlistId));

      return {
        isMultiSource: false,
        tracks,
        crossSourceDedupCount: 0,
        sourceBreakdown: [
          {
            accountId: primarySpec.accountId,
            platform: primaryAccount.platform,
            playlistId: primarySpec.playlistId,
            playlistName: primarySpec.playlistName ?? null,
            rawCount: tracks.length,
          },
        ],
        resolvedSources: [
          {
            accountId: primarySpec.accountId,
            platform: primaryAccount.platform,
            accountName: primaryAccount.displayName,
            playlistId: primarySpec.playlistId,
            playlistName: primarySpec.playlistName ?? null,
            trackCount: tracks.length,
          },
        ],
        warnings: [],
      };
    }

    const batches: MultiSourceBatch[] = [];
    const resolvedSources: RuleSourceDto[] = [];
    const warnings: string[] = [];

    for (let idx = 0; idx < sourceSpecs.length; idx++) {
      const spec = sourceSpecs[idx]!;
      let srcAcc: AccountContext<PlatformCredentials>;
      if (idx === 0) {
        srcAcc = primaryAccount;
      } else {
        const exists = this.ctx.db
          .select({ id: platformAccounts.id })
          .from(platformAccounts)
          .where(eq(platformAccounts.id, spec.accountId))
          .get();
        if (!exists) {
          warnings.push(`附加源账号不存在（${spec.accountId}），已自动跳过该来源`);
          continue;
        }
        srcAcc = this.loadAccountContext(spec.accountId);
      }

      const srcAdapter = this.adapters.get(srcAcc.platform);
      const cacheKey = `${spec.accountId}:${spec.playlistId}`;
      let tracks: CanonicalTrack[];
      try {
        tracks =
          options?.prefetchedSourceMap?.get(cacheKey) ??
          (await srcAdapter.getPlaylistTracks(srcAcc, spec.playlistId));
      } catch (err) {
        if (err instanceof RateLimitError) {
          throw err;
        }
        const label = spec.playlistName || spec.playlistId;
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`拉取来源歌单「${label}」(${srcAcc.displayName}) 失败: ${msg}`);
      }

      batches.push({
        source: spec,
        platform: srcAcc.platform,
        tracks,
      });
      resolvedSources.push({
        accountId: spec.accountId,
        platform: srcAcc.platform,
        accountName: srcAcc.displayName,
        playlistId: spec.playlistId,
        playlistName: spec.playlistName ?? null,
        trackCount: tracks.length,
      });
    }

    if (batches.length <= 1) {
      const only = batches[0];
      return {
        isMultiSource: false,
        tracks: only?.tracks ?? [],
        crossSourceDedupCount: 0,
        sourceBreakdown: only
          ? [
              {
                accountId: only.source.accountId,
                platform: only.platform,
                playlistId: only.source.playlistId,
                playlistName: only.source.playlistName ?? null,
                rawCount: only.tracks.length,
              },
            ]
          : [],
        resolvedSources,
        warnings,
      };
    }

    const batchSeedKeys = new Set<string>();
    for (const b of batches) {
      for (const tr of b.tracks) {
        batchSeedKeys.add(makeTrackCacheKey(tr.platform ?? b.platform, tr.trackId));
      }
    }
    const { equivAdj, cachedIsrcByKey } = this.buildCrossSourceEquivContext({
      userId: rule.userId,
      seedTrackKeys: batchSeedKeys,
    });
    const dedup = deduplicateMultiSourceTracks(batches, {
      equivAdj,
      cachedIsrcByKey,
      artistAliases: this.loadArtistAliasCache(),
    });

    if (options?.emitProgress && dedup.crossSourceDedupCount > 0) {
      const rawTotal = dedup.sourceBreakdown.reduce((sum, b) => sum + b.rawCount, 0);
      syncEventBus.emit({
        type: 'track_processed',
        ruleId: rule.id,
        runId: options?.runId,
        dryRun: options?.dryRun,
        message: `多源聚合：从 ${batches.length} 个来源共读取 ${rawTotal} 首曲目，自动跨源去重 ${dedup.crossSourceDedupCount} 首，合并后待比对 ${dedup.tracks.length} 首`,
        timestamp: Date.now(),
      });
    }

    return {
      isMultiSource: true,
      tracks: dedup.tracks,
      crossSourceDedupCount: dedup.crossSourceDedupCount,
      sourceBreakdown: dedup.sourceBreakdown,
      resolvedSources,
      warnings,
    };
  }

  async runDryPreview(ruleId: string, maxTracks = 50): Promise<DryRunResultDto> {
    const rule = this.ctx.db.select().from(syncRules).where(eq(syncRules.id, ruleId)).get();
    if (!rule) throw new Error(`同步规则不存在: ${ruleId}`);

    const sourceAccount = this.loadAccountContext(rule.sourceAccountId);
    const targetAccount = this.loadAccountContext(rule.targetAccountId);
    const sourceAdapter = this.adapters.get(sourceAccount.platform);
    const targetAdapter = this.adapters.get(targetAccount.platform);
    const aiSettings = this.getAiSettings();
    const policy = rule.versionPolicy as VersionPolicy;

    const mergedSources = await this.fetchAndMergeRuleSources(rule, {
      emitProgress: true,
      dryRun: true,
    });
    const sourceTracks = mergedSources.tracks;
    const existingTargetTracks = await targetAdapter.getPlaylistTracks(
      targetAccount,
      rule.targetPlaylistId,
    );
    this.setLiveRuleCounts(rule.id, sourceTracks.length, existingTargetTracks.length);
    const existingTargetIds = new Set(existingTargetTracks.map((t) => t.trackId));

    const existingMappings = this.ctx.db
      .select()
      .from(syncTrackMappings)
      .where(eq(syncTrackMappings.ruleId, rule.id))
      .all();
    const mappingBySource = new Map(existingMappings.map((m) => [m.sourceTrackKey, m]));

    const pendingTracks: CanonicalTrack[] = [];
    let alreadySynced = 0;

    let dryRunMusicMap:
      | Map<string, import('@tunesync/shared').MusicContentClassificationDto>
      | undefined;
    if (rule.skipNonMusic && sourceTracks.length > 0) {
      const clsRes = await classifyTracksMusicContent(this.ctx, sourceTracks, {
        aiSettings,
        useAi: aiSettings.mode !== 'disabled',
      });
      dryRunMusicMap = clsRes.map;
    }

    for (const track of sourceTracks) {
      const key = makeTrackCacheKey(track.platform, track.trackId);
      const existing = mappingBySource.get(key);
      if (existing && (existing.status === 'SYNCED' || existing.status === 'IGNORED')) {
        alreadySynced++;
        continue;
      }
      if (this.getRuleFilterSkipReason(track, rule, dryRunMusicMap)) {
        alreadySynced++;
        continue;
      }
      pendingTracks.push(track);
    }

    const slice = pendingTracks.slice(0, maxTracks);

    // Batch prefetch ISRCs ONLY for platforms with true batch ISRC endpoints (Apple Music / Tidal)
    const batchIsrcs: string[] = [];
    if (supportsTrueBatchIsrc(targetAccount.platform)) {
      for (const t of slice) {
        const srcCls = classifyTrackByRules(t);
        const dec = resolveVersionPolicy(policy, srcCls.versionType);
        if (!dec.needsCrossVersion && t.isrc) batchIsrcs.push(t.isrc);
      }
    }
    const prefetchedIsrcMap = await prefetchBatchIsrcsSafe({
      adapter: targetAdapter,
      account: targetAccount,
      isrcs: batchIsrcs,
      ruleId: rule.id,
      dryRun: true,
    });

    const items: DryRunTrackPreview[] = [];
    let synced = 0;
    let degraded = 0;
    let needsReview = 0;
    let notFound = 0;

    syncEventBus.emit({
      type: 'sync_started',
      ruleId: rule.id,
      dryRun: true,
      total: slice.length,
      processed: 0,
      message: `开始试运行预览（共 ${slice.length} 首待匹配曲目）`,
      timestamp: Date.now(),
    });

    const resolveArtistAliases = this.makeArtistAliasResolver(aiSettings);
    const lookupCachedTargetByIsrc = this.makeCachedIsrcLookup(targetAccount.platform);
    const prematchEnricher = this.shouldUseFreePrematch(targetAccount)
      ? prematchFreeMetadata
      : undefined;

    const ruleVideoOptions = this.parseRuleVideoOptions(rule);
    const ruleVersionPriorities = this.parseRuleVersionPriorities(rule);
    const customAliasLookup = buildArtistAliasLookup(this.loadArtistAliasCache());
    const blockedArtistsSet = this.getBlockedCoverArtistsSet();
    for (let i = 0; i < slice.length; i++) {
      const track = slice[i]!;
      const outcome = await matchTrackAcrossPlatforms({
        sourceTrack: track,
        targetAdapter,
        targetAccount,
        policy,
        versionPriorities: ruleVersionPriorities,
        strictVersionOnly: Boolean(rule.strictVersionOnly),
        aiSettings,
        prefetchedIsrcMap,
        resolveArtistAliases,
        customAliasLookup,
        blockedArtists: blockedArtistsSet,
        prematchEnricher,
        lookupCachedTargetByIsrc,
        videoOptions: ruleVideoOptions,
        includeUnavailable: Boolean(rule.includeUnavailable),
      });

      const alreadyInTarget = Boolean(
        outcome.selectedCandidate && existingTargetIds.has(outcome.selectedCandidate.track.trackId),
      );

      if (outcome.status === 'SYNCED') synced++;
      else if (outcome.status === 'DEGRADED') degraded++;
      else if (outcome.status === 'NEEDS_REVIEW') needsReview++;
      else notFound++;

      items.push({
        ...outcome,
        alreadyInTarget,
      });

      syncEventBus.emit({
        type: 'track_processed',
        ruleId: rule.id,
        dryRun: true,
        processed: i + 1,
        total: slice.length,
        trackTitle: track.title,
        status: outcome.status,
        message: `${track.title} → ${outcome.status}`,
        timestamp: Date.now(),
      });
    }

    let toRemoveTracks: CanonicalTrack[] = [];
    if (rule.syncMode === 'MIRROR') {
      const protectedTargetIds = new Set<string>();
      for (const item of items) {
        if (
          (item.status === 'SYNCED' || item.status === 'DEGRADED') &&
          item.selectedCandidate?.track.trackId
        ) {
          protectedTargetIds.add(item.selectedCandidate.track.trackId);
        }
      }
      const mirrorPreview = this.computeMirrorRemovals({
        sourceTracks,
        existingMappings,
        existingTargetIds,
        targetPlatform: targetAccount.platform,
        circuitRatioPercent: rule.deleteCircuitRatio,
        protectedTargetIds,
      });
      toRemoveTracks = mirrorPreview.targetTracksPreview;
    } else if (rule.syncMode === 'BIDIRECTIONAL') {
      const prevSrcSnap = this.ctx.db
        .select()
        .from(playlistSnapshots)
        .where(and(eq(playlistSnapshots.ruleId, rule.id), eq(playlistSnapshots.side, 'SOURCE')))
        .get();
      const prevDstSnap = this.ctx.db
        .select()
        .from(playlistSnapshots)
        .where(and(eq(playlistSnapshots.ruleId, rule.id), eq(playlistSnapshots.side, 'TARGET')))
        .get();
      if (prevSrcSnap && prevDstSnap) {
        const biPreview = this.computeBidirectionalRemovals({
          sourceTracks,
          targetTracks: existingTargetTracks,
          prevSourceIds: new Set(JSON.parse(prevSrcSnap.trackIdsJson) as string[]),
          prevTargetIds: new Set(JSON.parse(prevDstSnap.trackIdsJson) as string[]),
          existingMappings,
          sourcePlatform: sourceAccount.platform,
          targetPlatform: targetAccount.platform,
          circuitRatioPercent: rule.deleteCircuitRatio,
        });
        toRemoveTracks = biPreview.previewTracks;
      }

      // Also preview B -> A reverse additions (up to remaining maxTracks budget)
      const mappedTargetKeys = new Set<string>();
      for (const m of existingMappings) {
        if (m.direction === 'REVERSE') mappedTargetKeys.add(m.sourceTrackKey);
        else if (m.targetTrackKey) mappedTargetKeys.add(m.targetTrackKey);
      }
      const existingSourceIds = new Set(sourceTracks.map((t) => t.trackId));
      const reverseCandidates = existingTargetTracks
        .filter(
          (t) =>
            !mappedTargetKeys.has(makeTrackCacheKey(t.platform, t.trackId)) &&
            !this.getRuleFilterSkipReason(t, rule),
        )
        .slice(0, Math.max(0, maxTracks - items.length));

      const reversePrematchEnricher = this.shouldUseFreePrematch(sourceAccount)
        ? prematchFreeMetadata
        : undefined;
      const reverseIsrcLookup = this.makeCachedIsrcLookup(sourceAccount.platform);

      const reverseCustomAliasLookup = buildArtistAliasLookup(this.loadArtistAliasCache());
      for (const bTrack of reverseCandidates) {
        const outcome = await matchTrackAcrossPlatforms({
          sourceTrack: bTrack,
          targetAdapter: sourceAdapter,
          targetAccount: sourceAccount,
          policy,
          versionPriorities: ruleVersionPriorities,
          strictVersionOnly: Boolean(rule.strictVersionOnly),
          aiSettings,
          resolveArtistAliases,
          customAliasLookup: reverseCustomAliasLookup,
          blockedArtists: blockedArtistsSet,
          prematchEnricher: reversePrematchEnricher,
          lookupCachedTargetByIsrc: reverseIsrcLookup,
          videoOptions: ruleVideoOptions,
          includeUnavailable: Boolean(rule.includeUnavailable),
        });
        const alreadyInSource = Boolean(
          outcome.selectedCandidate && existingSourceIds.has(outcome.selectedCandidate.track.trackId),
        );
        if (outcome.status === 'SYNCED') synced++;
        else if (outcome.status === 'DEGRADED') degraded++;
        else if (outcome.status === 'NEEDS_REVIEW') needsReview++;
        else notFound++;
        items.push({ ...outcome, alreadyInTarget: alreadyInSource });
      }
    }

    syncEventBus.emit({
      type: 'sync_finished',
      ruleId: rule.id,
      dryRun: true,
      processed: items.length,
      total: items.length,
      status: 'SUCCESS',
      message: `试运行完成：命中 ${synced}，降级 ${degraded}，待确认 ${needsReview}，未找到 ${notFound}${
        toRemoveTracks.length > 0 ? `，待移除 ${toRemoveTracks.length}` : ''
      }`,
      timestamp: Date.now(),
    });

    return {
      ruleId: rule.id,
      totalSourceTracks: sourceTracks.length,
      pendingCount: pendingTracks.length,
      crossSourceDedupCount: mergedSources.crossSourceDedupCount,
      sourceBreakdown: mergedSources.sourceBreakdown,
      summary: {
        synced,
        degraded,
        needsReview,
        notFound,
        alreadySynced,
        toRemove: toRemoveTracks.length,
      },
      items,
      toRemoveTracks,
    };
  }

  async runSyncRule(
    ruleId: string,
    options: {
      force?: boolean;
      prefetchedSourceTracks?: CanonicalTrack[];
      prefetchedSourceMap?: Map<string, CanonicalTrack[]>;
    } = {},
  ): Promise<SyncRunDto> {
    if (this.runningRules.has(ruleId)) {
      throw new Error('该同步规则正在运行中，请稍后再试');
    }

    const rule = this.ctx.db.select().from(syncRules).where(eq(syncRules.id, ruleId)).get();
    if (!rule) throw new Error(`同步规则不存在: ${ruleId}`);

    const sourceSpecs = getRuleSourceSpecs(rule);
    const hasConfiguredExtraSources = sourceSpecs.length > 1;
    if (hasConfiguredExtraSources && rule.syncMode === 'BIDIRECTIONAL') {
      throw new Error('多源聚合（N → 1）仅支持「单向只增」或「主从镜像」模式，不支持双向同步');
    }

    // Skip scheduled (non-force) polls cleanly when any source or target platform account is inside a 429 cooldown window
    // so cron ticks never poke a rate-limited Spotify account and extend its ban!
    if (!options.force) {
      const accountIdsToCheck = new Set<string>([
        ...sourceSpecs.map((s) => s.accountId),
        rule.targetAccountId,
      ]);
      let cooldownSec = 0;
      for (const accId of accountIdsToCheck) {
        const exists = this.ctx.db
          .select({ id: platformAccounts.id })
          .from(platformAccounts)
          .where(eq(platformAccounts.id, accId))
          .get();
        if (!exists) {
          if (accId === rule.sourceAccountId || accId === rule.targetAccountId) {
            throw new Error(`账号不存在: ${accId}`);
          }
          continue;
        }
        const preAccount = this.loadAccountContext(accId);
        const rem =
          this.adapters.get(preAccount.platform).getRateLimitRemainingSec?.(preAccount.id) ?? 0;
        if (rem > cooldownSec) cooldownSec = rem;
      }
      if (cooldownSec > 0) {
        const waitText =
          cooldownSec >= 120 ? `约 ${Math.ceil(cooldownSec / 60)} 分钟` : `约 ${cooldownSec} 秒`;
        syncEventBus.emit({
          type: 'track_processed',
          ruleId: rule.id,
          message: `已跳过本轮定时同步「${rule.name}」：平台仍在限流冷却期（剩余${waitText}），避免延长封禁`,
          timestamp: Date.now(),
        });
        const nowTs = Date.now();
        return {
          id: `cooldown-skip-${nowTs}`,
          ruleId: rule.id,
          dryRun: false,
          status: 'SUCCESS',
          addedCount: 0,
          degradedCount: 0,
          reviewCount: 0,
          notFoundCount: 0,
          skippedCount: 0,
          errorMessage: null,
          startedAt: nowTs,
          finishedAt: nowTs,
        };
      }
    }

    const abortController = new AbortController();
    this.runningRules.set(ruleId, abortController);
    const runId = crypto.randomUUID();
    const startedAt = Date.now();

    this.ctx.db
      .insert(syncRuns)
      .values({
        id: runId,
        ruleId: rule.id,
        dryRun: false,
        status: 'RUNNING',
        startedAt,
      })
      .run();

    let addedCount = 0;
    let removedCount = 0;
    let degradedCount = 0;
    let reviewCount = 0;
    let notFoundCount = 0;
    const newlyNotFoundTracks: CanonicalTrack[] = [];
    const seenNewlyNotFoundKeys = new Set<string>();
    let skippedCount = 0;
    let flushedWriteCount = 0;
    let flushPendingWrites: () => Promise<void> = async () => {};

    try {
      const sourceAccount = this.loadAccountContext(rule.sourceAccountId);
      const targetAccount = this.loadAccountContext(rule.targetAccountId);
      const sourceAdapter = this.adapters.get(sourceAccount.platform);
      const targetAdapter = this.adapters.get(targetAccount.platform);
      const aiSettings = this.getAiSettings();
      const policy = rule.versionPolicy as VersionPolicy;

      // Step 1: Fast fingerprint check for Spotify (saves pulling all tracks when unchanged; skipped for BIDIRECTIONAL since Target may have changed)
      const prevSnap = this.ctx.db
        .select()
        .from(playlistSnapshots)
        .where(and(eq(playlistSnapshots.ruleId, rule.id), eq(playlistSnapshots.side, 'SOURCE')))
        .get();
      const prevTargetSnap = this.ctx.db
        .select()
        .from(playlistSnapshots)
        .where(and(eq(playlistSnapshots.ruleId, rule.id), eq(playlistSnapshots.side, 'TARGET')))
        .get();

      if (
        !hasConfiguredExtraSources &&
        !options.force &&
        rule.syncMode !== 'BIDIRECTIONAL' &&
        sourceAccount.platform === 'spotify' &&
        prevSnap
      ) {
        const currentFp = await sourceAdapter.getPlaylistFingerprint(
          sourceAccount,
          rule.sourcePlaylistId,
        );
        if (currentFp && currentFp === prevSnap.fingerprint) {
          const finishedAt = Date.now();
          this.ctx.db
            .update(syncRuns)
            .set({ status: 'SUCCESS', finishedAt })
            .where(eq(syncRuns.id, runId))
            .run();
          return {
            id: runId,
            ruleId: rule.id,
            dryRun: false,
            status: 'SUCCESS',
            addedCount: 0,
            degradedCount: 0,
            reviewCount: 0,
            notFoundCount: 0,
            skippedCount: 0,
            errorMessage: null,
            startedAt,
            finishedAt,
          };
        }
      }

      // Step 2: Pull source tracks FIRST so unchanged non-bidirectional scheduled polls can short-circuit
      // BEFORE touching the target platform (saves 100% of target playlist reads).
      const mergedSources = await this.fetchAndMergeRuleSources(rule, {
        prefetchedSourceTracks: hasConfiguredExtraSources ? undefined : options.prefetchedSourceTracks,
        prefetchedSourceMap: options.prefetchedSourceMap,
        emitProgress: true,
        runId,
        dryRun: false,
      });
      const isMultiSource = mergedSources.isMultiSource;
      let sourceTracks = mergedSources.tracks;

      let existingMappings = this.ctx.db
        .select()
        .from(syncTrackMappings)
        .where(eq(syncTrackMappings.ruleId, rule.id))
        .all();

      if (!options.force && rule.syncMode !== 'BIDIRECTIONAL' && prevSnap) {
        const currentSourceFp = computeTrackListFingerprint(
          isMultiSource
            ? [...new Set(sourceTracks.map((t) => makeTrackCacheKey(t.platform, t.trackId)))]
            : [...new Set(sourceTracks.map((t) => t.trackId))],
        );
        if (currentSourceFp === prevSnap.fingerprint) {
          const checkNow = Date.now();
          const forwardMap = new Map<string, typeof syncTrackMappings.$inferSelect>();
          const currentSourceKeySet = new Set<string>();
          for (const m of existingMappings) {
            if (m.direction !== 'REVERSE') {
              forwardMap.set(m.sourceTrackKey, m);
            }
          }
          let hasPendingWork = false;
          for (const t of sourceTracks) {
            const sKey = makeTrackCacheKey(t.platform, t.trackId);
            currentSourceKeySet.add(sKey);
            const m = forwardMap.get(sKey);
            if (m) {
              if (
                m.status === 'SYNCED' ||
                m.status === 'DEGRADED' ||
                m.status === 'IGNORED' ||
                m.status === 'NEEDS_REVIEW'
              ) {
                continue;
              }
              if (m.status === 'NOT_FOUND' && m.nextRetryAt && m.nextRetryAt > checkNow) {
                continue;
              }
            }
            if (this.getRuleFilterSkipReason(t, rule) || this.isDeletedPlaceholderTrack(t)) {
              continue;
            }
            hasPendingWork = true;
            break;
          }
          const hasMirrorRemoval =
            rule.syncMode === 'MIRROR' &&
            existingMappings.some(
              (m) =>
                m.direction !== 'REVERSE' &&
                (m.status === 'SYNCED' || m.status === 'DEGRADED') &&
                !currentSourceKeySet.has(m.sourceTrackKey),
            );

          if (!hasPendingWork && !hasMirrorRemoval) {
            const finishedAt = Date.now();
            this.ctx.db
              .update(syncRuns)
              .set({ status: 'SUCCESS', skippedCount: sourceTracks.length, finishedAt })
              .where(eq(syncRuns.id, runId))
              .run();
            syncEventBus.emit({
              type: 'sync_finished',
              ruleId: rule.id,
              runId,
              dryRun: false,
              processed: 0,
              total: 0,
              status: 'SUCCESS',
              message: `源歌单无变动且无待同步曲目，已零配额跳过目标端拉取`,
              timestamp: finishedAt,
            });
            return {
              id: runId,
              ruleId: rule.id,
              dryRun: false,
              status: 'SUCCESS',
              addedCount: 0,
              degradedCount: 0,
              reviewCount: 0,
              notFoundCount: 0,
              skippedCount: sourceTracks.length,
              errorMessage: null,
              startedAt,
              finishedAt,
            };
          }
        }
      }

      syncEventBus.emit({
        type: 'track_processed',
        ruleId: rule.id,
        runId,
        dryRun: false,
        message: `正在读取目标歌单「${rule.targetPlaylistName || rule.targetPlaylistId}」...`,
        timestamp: Date.now(),
      });
      const existingTargetTracksInitial = await targetAdapter.getPlaylistTracks(
        targetAccount,
        rule.targetPlaylistId,
      );
      let existingTargetTracks = existingTargetTracksInitial;
      this.setLiveRuleCounts(rule.id, sourceTracks.length, existingTargetTracks.length);

      const bidirectionalNotices: string[] = [];

      // Step 2.5: For BIDIRECTIONAL mode with existing SOURCE & TARGET snapshots, execute 3-way deletion diff FIRST
      // (doing deletions before additions prevents a track deleted on B from being re-added by A->B!)
      if (rule.syncMode === 'BIDIRECTIONAL' && prevSnap && prevTargetSnap) {
        const biDiff = this.computeBidirectionalRemovals({
          sourceTracks,
          targetTracks: existingTargetTracks,
          prevSourceIds: new Set(JSON.parse(prevSnap.trackIdsJson) as string[]),
          prevTargetIds: new Set(JSON.parse(prevTargetSnap.trackIdsJson) as string[]),
          existingMappings,
          sourcePlatform: sourceAccount.platform,
          targetPlatform: targetAccount.platform,
          circuitRatioPercent: rule.deleteCircuitRatio,
        });

        const deletedMappingIds = new Set<string>(biDiff.orphanMappingIds);

        if (biDiff.orphanMappingIds.length > 0) {
          this.ctx.db
            .delete(syncTrackMappings)
            .where(inArray(syncTrackMappings.id, biDiff.orphanMappingIds))
            .run();
        }

        // Propagate A-deletes -> remove from B
        if (biDiff.targetCircuitBreaker) {
          bidirectionalNotices.push(biDiff.targetCircuitBreaker);
          syncEventBus.emit({
            type: 'track_processed',
            ruleId: rule.id,
            runId,
            message: biDiff.targetCircuitBreaker,
            timestamp: Date.now(),
          });
        } else if (biDiff.removeFromTargetIds.length > 0) {
          if (typeof targetAdapter.removeTracks === 'function') {
            await targetAdapter.removeTracks(
              targetAccount,
              rule.targetPlaylistId,
              biDiff.removeFromTargetIds,
            );
            removedCount += biDiff.removeFromTargetIds.length;
            const removedBSet = new Set(biDiff.removeFromTargetIds);
            existingTargetTracks = existingTargetTracks.filter((t) => !removedBSet.has(t.trackId));
            for (const mid of biDiff.removeFromTargetMappingIds) deletedMappingIds.add(mid);
            this.ctx.db
              .delete(syncTrackMappings)
              .where(inArray(syncTrackMappings.id, biDiff.removeFromTargetMappingIds))
              .run();
            syncEventBus.emit({
              type: 'track_processed',
              ruleId: rule.id,
              runId,
              message: `双向同步（A → B）：已从目标歌单移除 ${biDiff.removeFromTargetIds.length} 首`,
              timestamp: Date.now(),
            });
          } else {
            bidirectionalNotices.push(
              `目标平台（${targetAccount.platform}）不支持删曲，跳过向目标端移除 ${biDiff.removeFromTargetIds.length} 首`,
            );
          }
        }

        // Propagate B-deletes -> remove from A
        const sourceIsReadOnly = isPublicOnlyReadOnlyAccount(sourceAccount);
        if (biDiff.sourceCircuitBreaker) {
          bidirectionalNotices.push(biDiff.sourceCircuitBreaker);
          syncEventBus.emit({
            type: 'track_processed',
            ruleId: rule.id,
            runId,
            message: biDiff.sourceCircuitBreaker,
            timestamp: Date.now(),
          });
        } else if (biDiff.removeFromSourceIds.length > 0) {
          if (sourceIsReadOnly || typeof sourceAdapter.removeTracks !== 'function') {
            bidirectionalNotices.push(
              `源账号（${sourceAccount.displayName}）不支持写入/删曲，跳过向源端移除 ${biDiff.removeFromSourceIds.length} 首`,
            );
          } else {
            await sourceAdapter.removeTracks(
              sourceAccount,
              rule.sourcePlaylistId,
              biDiff.removeFromSourceIds,
            );
            removedCount += biDiff.removeFromSourceIds.length;
            const removedASet = new Set(biDiff.removeFromSourceIds);
            sourceTracks = sourceTracks.filter((t) => !removedASet.has(t.trackId));
            for (const mid of biDiff.removeFromSourceMappingIds) deletedMappingIds.add(mid);
            this.ctx.db
              .delete(syncTrackMappings)
              .where(inArray(syncTrackMappings.id, biDiff.removeFromSourceMappingIds))
              .run();
            syncEventBus.emit({
              type: 'track_processed',
              ruleId: rule.id,
              runId,
              message: `双向同步（B → A）：已从源歌单移除 ${biDiff.removeFromSourceIds.length} 首`,
              timestamp: Date.now(),
            });
          }
        }

        if (deletedMappingIds.size > 0) {
          existingMappings = existingMappings.filter((m) => !deletedMappingIds.has(m.id));
        }
      }

      const existingTargetIds = new Set(existingTargetTracks.map((t) => t.trackId));
      const existingSourceIds = new Set(sourceTracks.map((t) => t.trackId));
      const addedToTargetIds: string[] = [];
      const addedToSourceIds: string[] = [];

      const mappingBySource = new Map(
        existingMappings.filter((m) => m.direction !== 'REVERSE').map((m) => [m.sourceTrackKey, m]),
      );

      const notFoundRetryMs = this.getNotFoundRetryIntervalMs(rule);
      const now = Date.now();
      const pendingTracks: CanonicalTrack[] = [];

      let sourceMusicContentMap:
        | Map<string, import('@tunesync/shared').MusicContentClassificationDto>
        | undefined;
      if (rule.skipNonMusic && sourceTracks.length > 0) {
        const clsRes = await classifyTracksMusicContent(this.ctx, sourceTracks, {
          aiSettings,
          useAi: aiSettings.mode !== 'disabled',
        });
        sourceMusicContentMap = clsRes.map;
        let nonMusicCount = 0;
        for (const t of sourceTracks) {
          const hit = sourceMusicContentMap.get(makeMusicTrackKey(t.platform, t.trackId));
          if (hit && hit.verdict === 'NON_MUSIC' && (hit.source === 'MANUAL' || hit.confidence >= 0.65)) {
            nonMusicCount += 1;
          }
        }
        if (nonMusicCount > 0) {
          syncEventBus.emit({
            type: 'track_processed',
            ruleId: rule.id,
            runId,
            message: `AI / 规则音乐甄别已自动排除 ${nonMusicCount} 条非音乐内容`,
            timestamp: Date.now(),
          });
        }
      }

      for (const track of sourceTracks) {
        const sourceKey = makeTrackCacheKey(track.platform, track.trackId);
        const existing = mappingBySource.get(sourceKey);
        if (existing) {
          if (
            existing.status === 'SYNCED' ||
            existing.status === 'DEGRADED' ||
            existing.status === 'IGNORED' ||
            existing.status === 'NEEDS_REVIEW'
          ) {
            skippedCount++;
            continue;
          }
          if (
            !options.force &&
            existing.status === 'NOT_FOUND' &&
            existing.nextRetryAt &&
            existing.nextRetryAt > now
          ) {
            skippedCount++;
            continue;
          }
        }
        if (
          this.getRuleFilterSkipReason(track, rule, sourceMusicContentMap) ||
          this.isDeletedPlaceholderTrack(track)
        ) {
          skippedCount++;
          continue;
        }
        pendingTracks.push(track);
      }

      syncEventBus.emit({
        type: 'sync_started',
        ruleId: rule.id,
        runId,
        dryRun: false,
        total: pendingTracks.length,
        processed: 0,
        message: `开始同步「${rule.name}」（待处理 ${pendingTracks.length} 首）`,
        timestamp: Date.now(),
      });

      // Step 2.5: MusicBrainz ISRC & version enrichment settings (executed inline per-track in Step 4
      // instead of blocking the entire playlist upfront for 15-20 minutes at 1 req/s with 0 progress!)
      const mbSettings = this.getMusicBrainzSettings();
      const mbActiveForRule =
        !isVideoPlatform(targetAccount.platform) &&
        mbSettings.enabled &&
        (mbSettings.enrichMissingIsrc || mbSettings.assistVersionClassification);

      // Hydrate any previously cached MusicBrainz ISRCs / classifications from SQLite in 0ms
      const cachedSourceMetaMap = new Map<
        string,
        { isrc: string | null; versionType: string; versionConfidence: number; classifierSource: string }
      >();
      if (mbActiveForRule && pendingTracks.length > 0) {
        const keys = pendingTracks.map((t) => makeTrackCacheKey(t.platform, t.trackId));
        for (const chunk of chunkArray(keys, 400)) {
          const rows = this.ctx.db
            .select({
              cacheKey: trackCatalogCache.cacheKey,
              isrc: trackCatalogCache.isrc,
              versionType: trackCatalogCache.versionType,
              versionConfidence: trackCatalogCache.versionConfidence,
              classifierSource: trackCatalogCache.classifierSource,
            })
            .from(trackCatalogCache)
            .where(inArray(trackCatalogCache.cacheKey, chunk))
            .all();
          for (const r of rows) {
            cachedSourceMetaMap.set(r.cacheKey, r);
          }
        }
        for (let idx = 0; idx < pendingTracks.length; idx++) {
          const t = pendingTracks[idx]!;
          const cached = cachedSourceMetaMap.get(makeTrackCacheKey(t.platform, t.trackId));
          if (!cached) continue;
          const patchedIsrc = !t.isrc && cached.isrc ? cached.isrc : t.isrc;
          const patchedVersion =
            cached.classifierSource === 'MUSICBRAINZ'
              ? {
                  versionType: cached.versionType as TrackVersionType,
                  versionConfidence: cached.versionConfidence,
                  classifierSource: 'MUSICBRAINZ' as const,
                }
              : null;
          if (patchedIsrc !== t.isrc || patchedVersion) {
            pendingTracks[idx] = {
              ...t,
              ...(patchedIsrc ? { isrc: patchedIsrc } : {}),
              ...(patchedVersion ?? {}),
            };
          }
        }
      }

      // Step 3: Batch ISRC prefetch ONLY for platforms with true multi-ISRC batch endpoints
      // (Apple Music / Tidal) and skip any ISRC already cached in local SQLite!
      const lookupCachedTargetByIsrc = this.makeCachedIsrcLookup(targetAccount.platform);
      const batchIsrcs: string[] = [];
      if (supportsTrueBatchIsrc(targetAccount.platform)) {
        for (const t of pendingTracks) {
          const srcCls = classifyTrackByRules(t);
          const dec = resolveVersionPolicy(policy, srcCls.versionType);
          if (!dec.needsCrossVersion && t.isrc && !lookupCachedTargetByIsrc(t.isrc.toUpperCase())) {
            batchIsrcs.push(t.isrc);
          }
        }
      }
      const prefetchedIsrcMap = await prefetchBatchIsrcsSafe({
        adapter: targetAdapter,
        account: targetAccount,
        isrcs: batchIsrcs,
        ruleId: rule.id,
        runId,
        dryRun: false,
        signal: abortController.signal,
      });

      // Step 4: Match each pending track and flush target writes in batches (so rate limits / network blips never lose progress)
      let stopNotice: string | null = null;
      let trackErrorCount = 0;
      let consecutiveTrackErrors = 0;
      let consecutiveFlushErrors = 0;
      let consecutiveRateLimitWaits = 0;
      let consecutiveEmptyVideoSearches = 0;
      const recentEmptyNotFoundEntries: Array<{ mappingId: string; sourceKey: string }> = [];
      const rollbackRecentEmptyNotFound = (): number => {
        const rollbackEntries = recentEmptyNotFoundEntries.splice(
          0,
          recentEmptyNotFoundEntries.length,
        );
        consecutiveEmptyVideoSearches = 0;
        if (rollbackEntries.length === 0) return 0;
        const rollbackIds = rollbackEntries.map((e) => e.mappingId);
        const rollbackSourceKeys = new Set(rollbackEntries.map((e) => e.sourceKey));
        this.ctx.db.delete(reviewQueue).where(inArray(reviewQueue.mappingId, rollbackIds)).run();
        this.ctx.db
          .delete(syncTrackMappings)
          .where(inArray(syncTrackMappings.id, rollbackIds))
          .run();
        notFoundCount = Math.max(0, notFoundCount - rollbackEntries.length);
        for (const sk of rollbackSourceKeys) {
          seenNewlyNotFoundKeys.delete(sk);
          mappingBySource.delete(sk);
        }
        for (let idx = newlyNotFoundTracks.length - 1; idx >= 0; idx--) {
          const nt = newlyNotFoundTracks[idx]!;
          if (rollbackSourceKeys.has(`${nt.platform}:${nt.trackId}`)) {
            newlyNotFoundTracks.splice(idx, 1);
          }
        }
        return rollbackEntries.length;
      };
      const isVideoTarget = isVideoPlatform(targetAccount.platform);
      const maxAutoRateLimitWaits = isVideoTarget ? 3 : 0;
      const targetPlatformLabel = formatPlatformDisplayName(targetAccount.platform);
      type PendingWriteEntry = {
        targetId: string;
        trackTitle: string;
        commitSuccess: () => void;
        commitCopyrightSkip: (reason: string) => void;
      };
      const pendingWrites: PendingWriteEntry[] = [];
      const resolveArtistAliases = this.makeArtistAliasResolver(aiSettings);
      const useFreePrematch = this.shouldUseFreePrematch(targetAccount);
      const prematchEnricher = useFreePrematch ? prematchFreeMetadata : undefined;

      const waitForRateLimitCooldown = async (
        err: RateLimitError,
        processedCount: number,
        phase: 'search' | 'write',
      ): Promise<boolean> => {
        const waitSec = Math.max(5, Math.min((err.retryAfterSec || 35) + 2, 100));
        const phaseLabel = phase === 'write' ? '写入' : '搜索';
        if (process.env.VITEST) {
          return sleepWithAbort(Math.min(waitSec, 5), abortController.signal);
        }
        let remainingSec = waitSec;
        while (remainingSec > 0) {
          syncEventBus.emit({
            type: 'track_processed',
            ruleId: rule.id,
            runId,
            dryRun: false,
            processed: processedCount,
            total: pendingTracks.length,
            message: `${targetPlatformLabel} ${phaseLabel}触发安全限流，自动冷却 ${remainingSec} 秒后继续（已保存 ${flushedWriteCount} 首，可随时点击停止）`,
            timestamp: Date.now(),
          });
          const sliceSec = Math.min(5, remainingSec);
          const ok = await sleepWithAbort(sliceSec * 1000, abortController.signal);
          if (!ok) return false;
          remainingSec -= sliceSec;
        }
        return !abortController.signal.aborted;
      };

      const commitPendingBatch = this.ctx.sqlite.transaction((fns: Array<() => void>) => {
        for (const commit of fns) commit();
      });

      flushPendingWrites = async () => {
        if (pendingWrites.length === 0) return;
        const batch = pendingWrites.splice(0, pendingWrites.length);
        const batchIds = batch.map((item) => item.targetId);
        try {
          await targetAdapter.addTracks(targetAccount, rule.targetPlaylistId, batchIds);
          flushedWriteCount += batch.length;
          consecutiveFlushErrors = 0;
          consecutiveRateLimitWaits = 0;
          commitPendingBatch(batch.map((item) => item.commitSuccess));
        } catch (err) {
          if (err instanceof RateLimitError) {
            pendingWrites.unshift(...batch);
            throw err;
          }
          const errMsg = err instanceof Error ? err.message : String(err);
          if (isTrackCopyrightWriteError(errMsg)) {
            if (batch.length === 1) {
              const single = batch[0]!;
              commitPendingBatch([() => single.commitCopyrightSkip(errMsg)]);
              consecutiveFlushErrors = 0;
              syncEventBus.emit({
                type: 'track_processed',
                ruleId: rule.id,
                runId,
                trackTitle: single.trackTitle,
                status: 'NOT_FOUND',
                message: `已跳过无版权/下架曲目「${single.trackTitle}」：${errMsg}`,
                timestamp: Date.now(),
              });
              return;
            }
            // Isolate copyright-unavailable tracks in a multi-track batch so valid tracks still write
            for (let idx = 0; idx < batch.length; idx++) {
              const item = batch[idx]!;
              try {
                await targetAdapter.addTracks(targetAccount, rule.targetPlaylistId, [
                  item.targetId,
                ]);
                flushedWriteCount += 1;
                consecutiveRateLimitWaits = 0;
                commitPendingBatch([item.commitSuccess]);
              } catch (singleErr) {
                if (singleErr instanceof RateLimitError) {
                  pendingWrites.unshift(...batch.slice(idx));
                  throw singleErr;
                }
                const singleMsg =
                  singleErr instanceof Error ? singleErr.message : String(singleErr);
                if (isTrackCopyrightWriteError(singleMsg)) {
                  commitPendingBatch([() => item.commitCopyrightSkip(singleMsg)]);
                  syncEventBus.emit({
                    type: 'track_processed',
                    ruleId: rule.id,
                    runId,
                    trackTitle: item.trackTitle,
                    status: 'NOT_FOUND',
                    message: `已跳过无版权/下架曲目「${item.trackTitle}」：${singleMsg}`,
                    timestamp: Date.now(),
                  });
                  continue;
                }
                pendingWrites.unshift(...batch.slice(idx));
                throw singleErr;
              }
            }
            consecutiveFlushErrors = 0;
            return;
          }
          // Put unwritten tracks & DB commits back so failed writes are NEVER falsely marked SYNCED!
          pendingWrites.unshift(...batch);
          throw err;
        }
      };

      const ruleVideoOptions = this.parseRuleVideoOptions(rule);
      const ruleVersionPriorities = this.parseRuleVersionPriorities(rule);
      const customAliasLookup = buildArtistAliasLookup(this.loadArtistAliasCache());
      const blockedArtistsSet = this.getBlockedCoverArtistsSet();
      for (let i = 0; i < pendingTracks.length; i++) {
        if (abortController.signal.aborted) {
          try {
            await flushPendingWrites();
          } catch {
            // Ignore flush error on manual cancel
          }
          stopNotice = `已由用户手动停止（已保存本批写入的 ${flushedWriteCount} 首，剩余 ${pendingTracks.length - i} 首将在下次同步继续）`;
          break;
        }
        let track = pendingTracks[i]!;

        // Inline per-track MusicBrainz enrichment (streams live progress & flushes batches continuously
        // instead of stalling at 0% for 20 minutes before processing track #1)
        if (mbActiveForRule && !abortController.signal.aborted) {
          const ruleCls = classifyTrackByRules(track);
          const needsIsrc = mbSettings.enrichMissingIsrc && !track.isrc;
          const needsVersion =
            mbSettings.assistVersionClassification &&
            track.classifierSource !== 'MUSICBRAINZ' &&
            ruleCls.confidence < 0.85;
          if (needsIsrc || needsVersion) {
            const mbInfo = await lookupMusicBrainzRecording({
              title: track.title,
              artists: track.artists,
              album: track.album,
              durationMs: track.durationMs,
            });
            if (mbInfo) {
              const enrichedTrack: CanonicalTrack = {
                ...track,
                ...(needsIsrc && mbInfo.isrc ? { isrc: mbInfo.isrc } : {}),
                ...(needsVersion && mbInfo.versionType
                  ? {
                      versionType: mbInfo.versionType,
                      versionConfidence: mbInfo.confidence,
                      classifierSource: 'MUSICBRAINZ' as const,
                    }
                  : {}),
              };
              track = enrichedTrack;
              pendingTracks[i] = enrichedTrack;
              if ((needsIsrc && mbInfo.isrc) || (needsVersion && mbInfo.versionType)) {
                this.upsertTrackCache(enrichedTrack);
              }
            }
          }
        }

        let outcome;
        try {
          outcome = await matchTrackAcrossPlatforms({
            sourceTrack: track,
            targetAdapter,
            targetAccount,
            policy,
            versionPriorities: ruleVersionPriorities,
            strictVersionOnly: Boolean(rule.strictVersionOnly),
            aiSettings,
            prefetchedIsrcMap,
            resolveArtistAliases,
            customAliasLookup,
            blockedArtists: blockedArtistsSet,
            prematchEnricher,
            lookupCachedTargetByIsrc,
            quotaSaverMode: useFreePrematch,
            videoOptions: ruleVideoOptions,
            includeUnavailable: Boolean(rule.includeUnavailable),
          });
          consecutiveTrackErrors = 0;
          if (isVideoTarget && outcome.zeroRawCandidates) {
            consecutiveEmptyVideoSearches++;
          } else {
            consecutiveEmptyVideoSearches = 0;
            recentEmptyNotFoundEntries.length = 0;
          }
        } catch (err) {
          if (err instanceof RateLimitError) {
            // Gracefully flush already matched tracks before cooling down or stopping
            try {
              await flushPendingWrites();
            } catch {
              // If even write is rate-limited, keep notice accurate
            }
            // If immediately preceding video searches returned empty right before explicit WAF/rate-limit,
            // roll them back as well so they are retried cleanly after cooldown instead of poisoned as NOT_FOUND.
            const rolledBack = isVideoTarget ? rollbackRecentEmptyNotFound() : 0;
            const resumeProcessed = Math.max(0, i - rolledBack);

            if (consecutiveRateLimitWaits < maxAutoRateLimitWaits) {
              consecutiveRateLimitWaits++;
              const resumed = await waitForRateLimitCooldown(err, resumeProcessed, 'search');
              if (!resumed) {
                stopNotice = `已由用户手动停止（已保存本批写入的 ${flushedWriteCount} 首，剩余 ${pendingTracks.length - resumeProcessed} 首将在下次同步继续）`;
                break;
              }
              // Retry rolled-back tracks + current track after cooldown
              i = Math.max(-1, i - rolledBack - 1);
              continue;
            }

            stopNotice = `已先写入本批匹配成功的 ${flushedWriteCount} 首；${err.message}，剩余 ${pendingTracks.length - resumeProcessed} 首将在下次同步自动续传`;
            syncEventBus.emit({
              type: 'track_processed',
              ruleId: rule.id,
              runId,
              processed: resumeProcessed,
              total: pendingTracks.length,
              message: stopNotice,
              timestamp: Date.now(),
            });
            break;
          }

          // Transient network error (e.g. fetch failed / ECONNRESET / timeout) after adapter retries:
          // Do NOT abort the entire playlist! Skip this track (leave unmapped for automatic retry next run)
          // and keep going unless 5 consecutive tracks fail (indicating full network outage).
          trackErrorCount++;
          consecutiveTrackErrors++;
          const errMsg = err instanceof Error ? err.message : String(err);
          syncEventBus.emit({
            type: 'track_processed',
            ruleId: rule.id,
            runId,
            dryRun: false,
            processed: i + 1,
            total: pendingTracks.length,
            trackTitle: track.title,
            message: `「${track.title}」网络请求失败（已跳过，下次自动重试）: ${errMsg}`,
            timestamp: Date.now(),
          });

          if (consecutiveTrackErrors >= 5) {
            try {
              await flushPendingWrites();
            } catch {
              // Ignore secondary write error during outage
            }
            stopNotice = `连续 ${consecutiveTrackErrors} 首曲目网络请求失败（${errMsg}），已保存本批写入的 ${flushedWriteCount} 首，剩余 ${pendingTracks.length - i - 1} 首将在下次同步自动续传`;
            break;
          }

          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }

        const sourceKey = this.upsertTrackCache({
          ...track,
          versionType:
            track.classifierSource === 'MUSICBRAINZ' && track.versionType
              ? track.versionType
              : outcome.sourceVersion,
        });

        let targetKey: string | null = null;
        if (outcome.selectedCandidate) {
          targetKey = this.upsertTrackCache(outcome.selectedCandidate.track);
        }

        const shouldAutoAppend =
          (outcome.status === 'SYNCED' || outcome.status === 'DEGRADED') &&
          outcome.selectedCandidate !== null;
        const targetIdToAppend =
          shouldAutoAppend && outcome.selectedCandidate
            ? outcome.selectedCandidate.track.trackId
            : null;
        const needsTargetWrite = Boolean(
          targetIdToAppend &&
            !existingTargetIds.has(targetIdToAppend) &&
            !pendingWrites.some((item) => item.targetId === targetIdToAppend),
        );

        const prevMapping = mappingBySource.get(sourceKey);
        const mappingId = prevMapping?.id ?? crypto.randomUUID();
        const ts = Date.now();

        const commitMappingAndStats = () => {
          if (targetIdToAppend) {
            if (!existingTargetIds.has(targetIdToAppend)) {
              addedToTargetIds.push(targetIdToAppend);
              existingTargetIds.add(targetIdToAppend);
            }
          }

          this.ctx.db
            .insert(syncTrackMappings)
            .values({
              id: mappingId,
              ruleId: rule.id,
              sourceTrackKey: sourceKey,
              targetTrackKey: targetKey,
              status: outcome.status,
              matchScore: outcome.selectedCandidate?.score ?? 0,
              matchReason: outcome.reason,
              retryCount: outcome.status === 'NOT_FOUND' ? (prevMapping?.retryCount ?? 0) + 1 : 0,
              nextRetryAt:
                outcome.status === 'NOT_FOUND' ? ts + notFoundRetryMs : null,
              lastSyncedAt: ts,
            })
            .onConflictDoUpdate({
              target: [syncTrackMappings.ruleId, syncTrackMappings.sourceTrackKey],
              set: {
                targetTrackKey: targetKey,
                status: outcome.status,
                matchScore: outcome.selectedCandidate?.score ?? 0,
                matchReason: outcome.reason,
                retryCount: outcome.status === 'NOT_FOUND' ? (prevMapping?.retryCount ?? 0) + 1 : 0,
                nextRetryAt:
                  outcome.status === 'NOT_FOUND' ? ts + notFoundRetryMs : null,
                lastSyncedAt: ts,
              },
            })
            .run();

          // Enqueue into review_queue only when human action is needed or explicitly requested:
          // - SYNCED: auto-resolve prior reviews
          // - DEGRADED: resolved quietly by default when user allowed fallback priority;
          //   only enqueue VERSION_DEGRADED if rule.reviewOnVersionFallback is explicitly enabled!
          if (
            outcome.status === 'SYNCED' ||
            (outcome.status === 'DEGRADED' && !rule.reviewOnVersionFallback)
          ) {
            this.ctx.db
              .update(reviewQueue)
              .set({ resolved: true })
              .where(and(eq(reviewQueue.mappingId, mappingId), eq(reviewQueue.resolved, false)))
              .run();
          } else {
            const reason: ReviewReason =
              outcome.status === 'DEGRADED'
                ? 'VERSION_DEGRADED'
                : outcome.status === 'NOT_FOUND'
                  ? 'NOT_FOUND'
                  : outcome.reason.includes('严格模式')
                    ? 'STRICT_MISMATCH'
                    : 'LOW_CONFIDENCE';

            this.upsertUnresolvedReviewRow(
              mappingId,
              JSON.stringify(outcome.candidates),
              reason,
              ts,
            );
          }

          if (outcome.status === 'SYNCED') addedCount++;
          else if (outcome.status === 'DEGRADED') {
            addedCount++;
            degradedCount++;
          } else if (outcome.status === 'NEEDS_REVIEW') reviewCount++;
          else if (outcome.status === 'NOT_FOUND') {
            notFoundCount++;
            if (isVideoTarget && outcome.zeroRawCandidates) {
              recentEmptyNotFoundEntries.push({ mappingId, sourceKey });
            }
            if (
              (!prevMapping || prevMapping.status !== 'NOT_FOUND') &&
              !seenNewlyNotFoundKeys.has(sourceKey)
            ) {
              seenNewlyNotFoundKeys.add(sourceKey);
              newlyNotFoundTracks.push(track);
            }
          }
        };

        const commitCopyrightSkip = (skipErrMsg: string) => {
          const skipReason = `目标平台当前区域无版权或已下架，已跳过写入（${skipErrMsg}）`;
          this.ctx.db
            .insert(syncTrackMappings)
            .values({
              id: mappingId,
              ruleId: rule.id,
              sourceTrackKey: sourceKey,
              targetTrackKey: null,
              status: 'NOT_FOUND',
              matchScore: 0,
              matchReason: skipReason,
              retryCount: (prevMapping?.retryCount ?? 0) + 1,
              nextRetryAt: ts + notFoundRetryMs,
              lastSyncedAt: ts,
            })
            .onConflictDoUpdate({
              target: [syncTrackMappings.ruleId, syncTrackMappings.sourceTrackKey],
              set: {
                targetTrackKey: null,
                status: 'NOT_FOUND',
                matchScore: 0,
                matchReason: skipReason,
                retryCount: (prevMapping?.retryCount ?? 0) + 1,
                nextRetryAt: ts + notFoundRetryMs,
                lastSyncedAt: ts,
              },
            })
            .run();

          this.upsertUnresolvedReviewRow(
            mappingId,
            JSON.stringify(outcome.candidates),
            'NOT_FOUND',
            ts,
          );

          notFoundCount++;
          if (
            (!prevMapping || prevMapping.status !== 'NOT_FOUND') &&
            !seenNewlyNotFoundKeys.has(sourceKey)
          ) {
            seenNewlyNotFoundKeys.add(sourceKey);
            newlyNotFoundTracks.push(track);
          }
        };

        if (needsTargetWrite && targetIdToAppend) {
          // Defer SQLite SYNCED/DEGRADED commit until targetAdapter.addTracks() actually succeeds!
          pendingWrites.push({
            targetId: targetIdToAppend,
            trackTitle: track.title,
            commitSuccess: commitMappingAndStats,
            commitCopyrightSkip,
          });
        } else {
          commitMappingAndStats();

          // Silent-WAF circuit breaker for video targets (e.g. Bilibili soft-blocking search with empty results):
          // If 4 consecutive tracks return 0 raw search candidates, roll back those bogus NOT_FOUND rows
          // so famous tracks are never locked into a 7-day retry cooldown, cool down, and retry cleanly.
          if (isVideoTarget && consecutiveEmptyVideoSearches >= 4) {
            try {
              await flushPendingWrites();
            } catch {
              // Ignore secondary write error during cooldown
            }
            const trippedCount = consecutiveEmptyVideoSearches;
            rollbackRecentEmptyNotFound();

            const wafErr = new RateLimitError(
              targetAccount.platform,
              45,
              `${targetPlatformLabel} 连续 ${trippedCount} 首搜索返回空结果，疑似触发静默风控，已撤回误判记录`,
            );
            if (consecutiveRateLimitWaits < maxAutoRateLimitWaits) {
              consecutiveRateLimitWaits++;
              const resumed = await waitForRateLimitCooldown(
                wafErr,
                Math.max(0, i + 1 - trippedCount),
                'search',
              );
              if (!resumed) {
                stopNotice = `已由用户手动停止（已保存本批写入的 ${flushedWriteCount} 首，剩余 ${pendingTracks.length - Math.max(0, i + 1 - trippedCount)} 首将在下次同步继续）`;
                break;
              }
              i = Math.max(-1, i - trippedCount);
              continue;
            }
            const remainingCount = pendingTracks.length - Math.max(0, i + 1 - trippedCount);
            stopNotice = `已先写入本批匹配成功的 ${flushedWriteCount} 首；${wafErr.message}，剩余 ${remainingCount} 首将在下次同步自动续传`;
            syncEventBus.emit({
              type: 'track_processed',
              ruleId: rule.id,
              runId,
              processed: Math.max(0, i + 1 - trippedCount),
              total: pendingTracks.length,
              message: stopNotice,
              timestamp: Date.now(),
            });
            break;
          }
        }

        // Periodically flush writes to target playlist so large playlists commit incrementally.
        // For single-ID endpoints (Bilibili fav-add, Apple Music /v1/me/favorites), each track is 1 HTTP POST anyway:
        // flushing 1-by-1 interleaves search -> write naturally and commits every track atomically.
        const isSingleIdWriteTarget =
          targetAccount.platform === 'bilibili' ||
          (targetAccount.platform === 'apple_music' &&
            isAppleMusicFavoriteSongsId(rule.targetPlaylistId));
        const flushBatchSize = isSingleIdWriteTarget
          ? 1
          : isVideoTarget
            ? 3
            : WRITE_FLUSH_BATCH_SIZE;
        if (pendingWrites.length >= flushBatchSize) {
          let flushDone = false;
          while (!flushDone) {
            try {
              await flushPendingWrites();
              flushDone = true;
            } catch (err) {
              if (err instanceof RateLimitError) {
                if (consecutiveRateLimitWaits < maxAutoRateLimitWaits) {
                  consecutiveRateLimitWaits++;
                  const resumed = await waitForRateLimitCooldown(err, i + 1, 'write');
                  if (!resumed) {
                    stopNotice = `已由用户手动停止（已保存本批写入的 ${flushedWriteCount} 首，剩余 ${pendingTracks.length - i - 1} 首将在下次同步继续）`;
                    break;
                  }
                  continue;
                }
                stopNotice = `已写入 ${flushedWriteCount} 首；写入阶段触发限流（${err.message}），下次同步将继续`;
                break;
              }
              consecutiveFlushErrors++;
              const errMsg = err instanceof Error ? err.message : String(err);
              const isHardWriteFailure =
                /code=(524|80105|301|401|403)|HTTP (401|403)|Cookie|风控/i.test(errMsg) ||
                consecutiveFlushErrors >= 2;
              if (isHardWriteFailure) {
                stopNotice = `已实际写入 ${flushedWriteCount} 首；写入目标歌单失败（${errMsg}），已中止本轮同步以防继续空跑`;
                syncEventBus.emit({
                  type: 'track_processed',
                  ruleId: rule.id,
                  runId,
                  processed: i + 1,
                  total: pendingTracks.length,
                  message: stopNotice,
                  timestamp: Date.now(),
                });
                break;
              }
              syncEventBus.emit({
                type: 'track_processed',
                ruleId: rule.id,
                runId,
                processed: i + 1,
                total: pendingTracks.length,
                message: `批量写入目标歌单遇到网络波动（${errMsg}），将在批次结束时重试写入`,
                timestamp: Date.now(),
              });
              flushDone = true;
            }
          }
          if (stopNotice) break;
        } else if (!needsTargetWrite && !(isVideoTarget && outcome.zeroRawCandidates)) {
          consecutiveRateLimitWaits = 0;
        }

        syncEventBus.emit({
          type: 'track_processed',
          ruleId: rule.id,
          runId,
          dryRun: false,
          processed: i + 1,
          total: pendingTracks.length,
          trackTitle: track.title,
          status: outcome.status,
          message: `${track.title} → ${outcome.status}`,
          timestamp: Date.now(),
        });
      }

      // Step 5: Flush any remaining matched tracks
      if (!stopNotice) {
        try {
          await flushPendingWrites();
        } catch (err) {
          if (err instanceof RateLimitError) {
            stopNotice = `已写入 ${flushedWriteCount} 首；尾批写入触发限流（${err.message}），下次同步将继续`;
          } else {
            throw err;
          }
        }
      }

      // Step 5.5: MIRROR mode removal (only removes tracks previously mapped by Tunesync, protected by circuit breaker)
      let mirrorNotice: string | null = null;
      if (!stopNotice && rule.syncMode === 'MIRROR') {
        const latestMappingsForMirror = this.ctx.db
          .select()
          .from(syncTrackMappings)
          .where(eq(syncTrackMappings.ruleId, rule.id))
          .all();

        let mirrorSafetyGateReason: string | null = null;
        if (trackErrorCount > 0) {
          mirrorSafetyGateReason = `本轮同步存在 ${trackErrorCount} 首曲目匹配/网络异常，为防误删存活曲目，已触发安全熔断并跳过镜像删除`;
        } else if (mergedSources.warnings.length > 0) {
          mirrorSafetyGateReason = `多源拉取存在告警（${mergedSources.warnings[0]}），为防丢失该来源已同步曲目，已触发安全熔断并跳过镜像删除`;
        } else if (isMultiSource) {
          const emptySourceEntry = mergedSources.sourceBreakdown.find(
            (entry) =>
              entry.rawCount === 0 &&
              latestMappingsForMirror.some(
                (m) =>
                  m.direction !== 'REVERSE' &&
                  (m.status === 'SYNCED' || m.status === 'DEGRADED') &&
                  m.sourceTrackKey.startsWith(`${entry.platform}:`),
              ),
          );
          if (emptySourceEntry) {
            const emptyLabel = emptySourceEntry.playlistName || emptySourceEntry.playlistId;
            mirrorSafetyGateReason = `多源聚合中来源「${emptyLabel}」(${emptySourceEntry.platform}) 本次拉取为空，为防接口异常误删该来源已同步曲目，已触发安全熔断并跳过镜像删除`;
          }
        }

        if (mirrorSafetyGateReason) {
          mirrorNotice = mirrorSafetyGateReason;
          syncEventBus.emit({
            type: 'track_processed',
            ruleId: rule.id,
            runId,
            message: mirrorNotice,
            timestamp: Date.now(),
          });
        } else {
          const removalPlan = this.computeMirrorRemovals({
            sourceTracks,
            existingMappings: latestMappingsForMirror,
            existingTargetIds,
            targetPlatform: targetAccount.platform,
            circuitRatioPercent: rule.deleteCircuitRatio,
          });

          if (removalPlan.orphanMappingIds.length > 0) {
            this.ctx.db
              .delete(syncTrackMappings)
              .where(inArray(syncTrackMappings.id, removalPlan.orphanMappingIds))
              .run();
          }

          if (removalPlan.circuitBreakerReason) {
            mirrorNotice = removalPlan.circuitBreakerReason;
            syncEventBus.emit({
              type: 'track_processed',
              ruleId: rule.id,
              runId,
              message: mirrorNotice,
              timestamp: Date.now(),
            });
          } else if (removalPlan.targetIdsToRemove.length > 0) {
            if (typeof targetAdapter.removeTracks !== 'function') {
              mirrorNotice = `目标平台（${targetAccount.platform}）官方接口不支持删除歌单单曲，已跳过 ${removalPlan.targetIdsToRemove.length} 首镜像移除`;
              syncEventBus.emit({
                type: 'track_processed',
                ruleId: rule.id,
                runId,
                message: mirrorNotice,
                timestamp: Date.now(),
              });
            } else {
              await targetAdapter.removeTracks(
                targetAccount,
                rule.targetPlaylistId,
                removalPlan.targetIdsToRemove,
              );
              removedCount = removalPlan.targetIdsToRemove.length;
              const removedMirrorSet = new Set(removalPlan.targetIdsToRemove);
              existingTargetTracks = existingTargetTracks.filter(
                (t) => !removedMirrorSet.has(t.trackId),
              );
              if (removalPlan.mappingIdsToRemove.length > 0) {
                this.ctx.db
                  .delete(syncTrackMappings)
                  .where(inArray(syncTrackMappings.id, removalPlan.mappingIdsToRemove))
                  .run();
              }
              syncEventBus.emit({
                type: 'track_processed',
                ruleId: rule.id,
                runId,
                message: `镜像模式已从目标歌单移除 ${removedCount} 首源歌单已删除的曲目`,
                timestamp: Date.now(),
              });
            }
          } else if (removalPlan.mappingIdsToRemove.length > 0) {
            // Track was already manually removed from target playlist; just clean mapping
            this.ctx.db
              .delete(syncTrackMappings)
              .where(inArray(syncTrackMappings.id, removalPlan.mappingIdsToRemove))
              .run();
          }
        }
      }

      // Step 5.6: BIDIRECTIONAL reverse additions (Side B -> Side A)
      if (!stopNotice && rule.syncMode === 'BIDIRECTIONAL') {
        const sourceIsReadOnly = isPublicOnlyReadOnlyAccount(sourceAccount);
        if (sourceIsReadOnly) {
          const roMsg = `源账号「${sourceAccount.displayName}」为${formatPlatformDisplayName(sourceAccount.platform)}公开只读模式，无法执行反向（B → A）写入，请改用 Cookie 模式`;
          bidirectionalNotices.push(roMsg);
          syncEventBus.emit({
            type: 'track_processed',
            ruleId: rule.id,
            runId,
            message: roMsg,
            timestamp: Date.now(),
          });
        } else {
          // Reload latest mappings so tracks just matched A->B are already known as mapped!
          const latestMappings = this.ctx.db
            .select()
            .from(syncTrackMappings)
            .where(eq(syncTrackMappings.ruleId, rule.id))
            .all();
          const mappedTargetKeys = new Set<string>();
          const reverseMappingByBKey = new Map<string, typeof syncTrackMappings.$inferSelect>();
          for (const m of latestMappings) {
            if (m.direction === 'REVERSE') {
              reverseMappingByBKey.set(m.sourceTrackKey, m);
            } else if (m.targetTrackKey) {
              mappedTargetKeys.add(m.targetTrackKey);
            }
          }

          const pendingReverseTracks: CanonicalTrack[] = [];
          const revNow = Date.now();
          for (const bTrack of existingTargetTracks) {
            const bKey = makeTrackCacheKey(bTrack.platform, bTrack.trackId);
            if (mappedTargetKeys.has(bKey)) {
              continue;
            }
            const prevRev = reverseMappingByBKey.get(bKey);
            if (prevRev) {
              if (
                prevRev.status === 'SYNCED' ||
                prevRev.status === 'DEGRADED' ||
                prevRev.status === 'IGNORED' ||
                prevRev.status === 'NEEDS_REVIEW'
              ) {
                skippedCount++;
                continue;
              }
              if (
                !options.force &&
                prevRev.status === 'NOT_FOUND' &&
                prevRev.nextRetryAt &&
                prevRev.nextRetryAt > revNow
              ) {
                skippedCount++;
                continue;
              }
            }
            if (this.getRuleFilterSkipReason(bTrack, rule, sourceMusicContentMap)) {
              skippedCount++;
              continue;
            }
            pendingReverseTracks.push(bTrack);
          }

          if (pendingReverseTracks.length > 0) {
            syncEventBus.emit({
              type: 'track_processed',
              ruleId: rule.id,
              runId,
              message: `开始反向同步（B → A，待处理 ${pendingReverseTracks.length} 首）`,
              timestamp: Date.now(),
            });

            const reverseBatchIsrcs: string[] = [];
            if (supportsTrueBatchIsrc(sourceAccount.platform)) {
              for (const t of pendingReverseTracks) {
                const cls = classifyTrackByRules(t);
                const dec = resolveVersionPolicy(policy, cls.versionType);
                if (!dec.needsCrossVersion && t.isrc) reverseBatchIsrcs.push(t.isrc);
              }
            }
            const reverseIsrcMap = await prefetchBatchIsrcsSafe({
              adapter: sourceAdapter,
              account: sourceAccount,
              isrcs: reverseBatchIsrcs,
              ruleId: rule.id,
              runId,
              dryRun: false,
              signal: abortController.signal,
            });

            type PendingReverseWriteEntry = {
              sourceId: string;
              trackTitle: string;
              commitSuccess: () => void;
              commitCopyrightSkip: (reason: string) => void;
            };
            const pendingReverseWrites: PendingReverseWriteEntry[] = [];
            const reversePrematchEnricher = this.shouldUseFreePrematch(sourceAccount)
              ? prematchFreeMetadata
              : undefined;
            const reverseIsrcLookup = this.makeCachedIsrcLookup(sourceAccount.platform);

            const flushReverseWrites = async () => {
              if (pendingReverseWrites.length === 0) return;
              const batch = pendingReverseWrites.splice(0, pendingReverseWrites.length);
              const batchIds = batch.map((item) => item.sourceId);
              try {
                await sourceAdapter.addTracks(sourceAccount, rule.sourcePlaylistId, batchIds);
                flushedWriteCount += batch.length;
                commitPendingBatch(batch.map((item) => item.commitSuccess));
              } catch (err) {
                if (err instanceof RateLimitError) {
                  pendingReverseWrites.unshift(...batch);
                  throw err;
                }
                const errMsg = err instanceof Error ? err.message : String(err);
                if (isTrackCopyrightWriteError(errMsg)) {
                  if (batch.length === 1) {
                    const single = batch[0]!;
                    commitPendingBatch([() => single.commitCopyrightSkip(errMsg)]);
                    syncEventBus.emit({
                      type: 'track_processed',
                      ruleId: rule.id,
                      runId,
                      trackTitle: single.trackTitle,
                      status: 'NOT_FOUND',
                      message: `[B→A] 已跳过无版权/下架曲目「${single.trackTitle}」：${errMsg}`,
                      timestamp: Date.now(),
                    });
                    return;
                  }
                  for (let idx = 0; idx < batch.length; idx++) {
                    const item = batch[idx]!;
                    try {
                      await sourceAdapter.addTracks(sourceAccount, rule.sourcePlaylistId, [
                        item.sourceId,
                      ]);
                      flushedWriteCount += 1;
                      commitPendingBatch([item.commitSuccess]);
                    } catch (singleErr) {
                      if (singleErr instanceof RateLimitError) {
                        pendingReverseWrites.unshift(...batch.slice(idx));
                        throw singleErr;
                      }
                      const singleMsg =
                        singleErr instanceof Error ? singleErr.message : String(singleErr);
                      if (isTrackCopyrightWriteError(singleMsg)) {
                        commitPendingBatch([() => item.commitCopyrightSkip(singleMsg)]);
                        syncEventBus.emit({
                          type: 'track_processed',
                          ruleId: rule.id,
                          runId,
                          trackTitle: item.trackTitle,
                          status: 'NOT_FOUND',
                          message: `[B→A] 已跳过无版权/下架曲目「${item.trackTitle}」：${singleMsg}`,
                          timestamp: Date.now(),
                        });
                        continue;
                      }
                      pendingReverseWrites.unshift(...batch.slice(idx));
                      throw singleErr;
                    }
                  }
                  return;
                }
                pendingReverseWrites.unshift(...batch);
                throw err;
              }
            };

            const prevFlush = flushPendingWrites;
            flushPendingWrites = async () => {
              await prevFlush();
              await flushReverseWrites();
            };

            let revConsecutiveErrors = 0;
            const reverseCustomAliasLookup = buildArtistAliasLookup(this.loadArtistAliasCache());
            const reverseBlockedArtistsSet = this.getBlockedCoverArtistsSet();
            for (let i = 0; i < pendingReverseTracks.length; i++) {
              if (abortController.signal.aborted) {
                try {
                  await flushReverseWrites();
                } catch {
                  // ignore
                }
                stopNotice = `已由用户手动停止（已保存本批写入的 ${flushedWriteCount} 首）`;
                break;
              }

              const bTrack = pendingReverseTracks[i]!;
              let outcome;
              try {
                outcome = await matchTrackAcrossPlatforms({
                  sourceTrack: bTrack,
                  targetAdapter: sourceAdapter,
                  targetAccount: sourceAccount,
                  policy,
                  versionPriorities: ruleVersionPriorities,
                  strictVersionOnly: Boolean(rule.strictVersionOnly),
                  aiSettings,
                  prefetchedIsrcMap: reverseIsrcMap,
                  resolveArtistAliases,
                  customAliasLookup: reverseCustomAliasLookup,
                  blockedArtists: reverseBlockedArtistsSet,
                  prematchEnricher: reversePrematchEnricher,
                  lookupCachedTargetByIsrc: reverseIsrcLookup,
                  videoOptions: ruleVideoOptions,
                  includeUnavailable: Boolean(rule.includeUnavailable),
                });
                revConsecutiveErrors = 0;
              } catch (err) {
                if (err instanceof RateLimitError) {
                  try {
                    await flushReverseWrites();
                  } catch {
                    // ignore
                  }
                  stopNotice = `已先写入 ${flushedWriteCount} 首；反向同步触发限流（${err.message}），剩余曲目将在下次同步自动续传`;
                  break;
                }
                trackErrorCount++;
                revConsecutiveErrors++;
                const errMsg = err instanceof Error ? err.message : String(err);
                syncEventBus.emit({
                  type: 'track_processed',
                  ruleId: rule.id,
                  runId,
                  processed: i + 1,
                  total: pendingReverseTracks.length,
                  trackTitle: bTrack.title,
                  message: `反向同步「${bTrack.title}」网络请求失败（已跳过，下次重试）: ${errMsg}`,
                  timestamp: Date.now(),
                });
                if (revConsecutiveErrors >= 5) {
                  try {
                    await flushReverseWrites();
                  } catch {
                    // ignore
                  }
                  stopNotice = `反向同步连续 ${revConsecutiveErrors} 首网络失败（${errMsg}），已保存当前进度`;
                  break;
                }
                await new Promise((r) => setTimeout(r, 1500));
                continue;
              }

              const bKey = this.upsertTrackCache({
                ...bTrack,
                versionType: outcome.sourceVersion,
              });
              const ts = Date.now();
              const prevRev = reverseMappingByBKey.get(bKey);

              if (
                (outcome.status === 'SYNCED' || outcome.status === 'DEGRADED') &&
                outcome.selectedCandidate
              ) {
                const aTrack = outcome.selectedCandidate.track;
                const aKey = this.upsertTrackCache(aTrack);
                const needsReverseWrite =
                  !existingSourceIds.has(aTrack.trackId) &&
                  !pendingReverseWrites.some((item) => item.sourceId === aTrack.trackId);

                const commitReverseSuccess = () => {
                  if (!existingSourceIds.has(aTrack.trackId)) {
                    addedToSourceIds.push(aTrack.trackId);
                    existingSourceIds.add(aTrack.trackId);
                  }

                  // Clear any previous unmatched REVERSE row for bKey before saving canonical FORWARD pair (A, B)
                  if (prevRev) {
                    this.ctx.db
                      .delete(syncTrackMappings)
                      .where(eq(syncTrackMappings.id, prevRev.id))
                      .run();
                  }

                  const mappingId = crypto.randomUUID();
                  this.ctx.db
                    .insert(syncTrackMappings)
                    .values({
                      id: mappingId,
                      ruleId: rule.id,
                      sourceTrackKey: aKey,
                      targetTrackKey: bKey,
                      direction: 'FORWARD',
                      status: outcome.status,
                      matchScore: outcome.selectedCandidate!.score,
                      matchReason: `[B→A] ${outcome.reason}`,
                      retryCount: 0,
                      nextRetryAt: null,
                      lastSyncedAt: ts,
                    })
                    .onConflictDoUpdate({
                      target: [syncTrackMappings.ruleId, syncTrackMappings.sourceTrackKey],
                      set: {
                        targetTrackKey: bKey,
                        direction: 'FORWARD',
                        status: outcome.status,
                        matchScore: outcome.selectedCandidate!.score,
                        matchReason: `[B→A] ${outcome.reason}`,
                        retryCount: 0,
                        nextRetryAt: null,
                        lastSyncedAt: ts,
                      },
                    })
                    .run();

                  if (outcome.status === 'DEGRADED') {
                    addedCount++;
                    degradedCount++;
                    if (rule.reviewOnVersionFallback) {
                      const savedRow = this.ctx.db
                        .select()
                        .from(syncTrackMappings)
                        .where(
                          and(
                            eq(syncTrackMappings.ruleId, rule.id),
                            eq(syncTrackMappings.sourceTrackKey, aKey),
                          ),
                        )
                        .get();
                      if (savedRow) {
                        this.upsertUnresolvedReviewRow(
                          savedRow.id,
                          JSON.stringify(outcome.candidates),
                          'VERSION_DEGRADED',
                          ts,
                        );
                      }
                    }
                  } else {
                    addedCount++;
                  }
                };

                const commitReverseCopyrightSkip = (skipErrMsg: string) => {
                  const mappingId = prevRev?.id ?? crypto.randomUUID();
                  const skipReason = `[B→A] 目标平台当前区域无版权或已下架，已跳过写入（${skipErrMsg}）`;
                  this.ctx.db
                    .insert(syncTrackMappings)
                    .values({
                      id: mappingId,
                      ruleId: rule.id,
                      sourceTrackKey: bKey,
                      targetTrackKey: null,
                      direction: 'REVERSE',
                      status: 'NOT_FOUND',
                      matchScore: 0,
                      matchReason: skipReason,
                      retryCount: (prevRev?.retryCount ?? 0) + 1,
                      nextRetryAt: ts + notFoundRetryMs,
                      lastSyncedAt: ts,
                    })
                    .onConflictDoUpdate({
                      target: [syncTrackMappings.ruleId, syncTrackMappings.sourceTrackKey],
                      set: {
                        targetTrackKey: null,
                        direction: 'REVERSE',
                        status: 'NOT_FOUND',
                        matchScore: 0,
                        matchReason: skipReason,
                        retryCount: (prevRev?.retryCount ?? 0) + 1,
                        nextRetryAt: ts + notFoundRetryMs,
                        lastSyncedAt: ts,
                      },
                    })
                    .run();
                  this.upsertUnresolvedReviewRow(
                    mappingId,
                    JSON.stringify(outcome.candidates),
                    'NOT_FOUND',
                    ts,
                  );
                  notFoundCount++;
                };

                if (needsReverseWrite) {
                  pendingReverseWrites.push({
                    sourceId: aTrack.trackId,
                    trackTitle: bTrack.title,
                    commitSuccess: commitReverseSuccess,
                    commitCopyrightSkip: commitReverseCopyrightSkip,
                  });
                } else {
                  commitReverseSuccess();
                }
              } else {
                // Unmatched reverse track -> save with direction='REVERSE' so Review Queue knows to write to Side A!
                const mappingId = prevRev?.id ?? crypto.randomUUID();
                this.ctx.db
                  .insert(syncTrackMappings)
                  .values({
                    id: mappingId,
                    ruleId: rule.id,
                    sourceTrackKey: bKey,
                    targetTrackKey: null,
                    direction: 'REVERSE',
                    status: outcome.status,
                    matchScore: outcome.selectedCandidate?.score ?? 0,
                    matchReason: `[B→A] ${outcome.reason}`,
                    retryCount: outcome.status === 'NOT_FOUND' ? (prevRev?.retryCount ?? 0) + 1 : 0,
                    nextRetryAt:
                      outcome.status === 'NOT_FOUND' ? ts + notFoundRetryMs : null,
                    lastSyncedAt: ts,
                  })
                  .onConflictDoUpdate({
                    target: [syncTrackMappings.ruleId, syncTrackMappings.sourceTrackKey],
                    set: {
                      targetTrackKey: null,
                      direction: 'REVERSE',
                      status: outcome.status,
                      matchScore: outcome.selectedCandidate?.score ?? 0,
                      matchReason: `[B→A] ${outcome.reason}`,
                      retryCount:
                        outcome.status === 'NOT_FOUND' ? (prevRev?.retryCount ?? 0) + 1 : 0,
                      nextRetryAt:
                        outcome.status === 'NOT_FOUND' ? ts + notFoundRetryMs : null,
                      lastSyncedAt: ts,
                    },
                  })
                  .run();

                const reason: ReviewReason =
                  outcome.status === 'NOT_FOUND'
                    ? 'NOT_FOUND'
                    : outcome.reason.includes('严格模式')
                      ? 'STRICT_MISMATCH'
                      : 'LOW_CONFIDENCE';

                this.upsertUnresolvedReviewRow(
                  mappingId,
                  JSON.stringify(outcome.candidates),
                  reason,
                  ts,
                );

                if (outcome.status === 'NEEDS_REVIEW') reviewCount++;
                else if (outcome.status === 'NOT_FOUND') notFoundCount++;
              }

              const reverseFlushBatchSize =
                sourceAccount.platform === 'bilibili' ||
                (sourceAccount.platform === 'apple_music' &&
                  isAppleMusicFavoriteSongsId(rule.sourcePlaylistId))
                  ? 1
                  : WRITE_FLUSH_BATCH_SIZE;
              if (pendingReverseWrites.length >= reverseFlushBatchSize) {
                try {
                  await flushReverseWrites();
                } catch (err) {
                  if (err instanceof RateLimitError) {
                    stopNotice = `已写入 ${flushedWriteCount} 首；反向写入触发限流（${err.message}）`;
                    break;
                  }
                  const errMsg = err instanceof Error ? err.message : String(err);
                  syncEventBus.emit({
                    type: 'track_processed',
                    ruleId: rule.id,
                    runId,
                    message: `反向批量写入遇到网络波动（${errMsg}），将在结束时重试`,
                    timestamp: Date.now(),
                  });
                }
              }

              syncEventBus.emit({
                type: 'track_processed',
                ruleId: rule.id,
                runId,
                dryRun: false,
                processed: i + 1,
                total: pendingReverseTracks.length,
                trackTitle: bTrack.title,
                status: outcome.status,
                message: `[B→A] ${bTrack.title} → ${outcome.status}`,
                timestamp: Date.now(),
              });
            }

            if (!stopNotice) {
              try {
                await flushReverseWrites();
              } catch (err) {
                if (err instanceof RateLimitError) {
                  stopNotice = `已写入 ${flushedWriteCount} 首；反向尾批写入触发限流（${err.message}）`;
                } else {
                  throw err;
                }
              }
            }
          }
        }
      }

      // Step 6: Persist latest SOURCE (and TARGET for BIDIRECTIONAL) snapshots when run completes cleanly
      if (!stopNotice && trackErrorCount === 0) {
        const snapTime = Date.now();
        const finalSourceTrackIds = isMultiSource
          ? [...new Set(sourceTracks.map((t) => makeTrackCacheKey(t.platform, t.trackId)))]
          : [...new Set([...sourceTracks.map((t) => t.trackId), ...addedToSourceIds])];
        const finalSourceFp = computeTrackListFingerprint(finalSourceTrackIds);
        this.ctx.db
          .insert(playlistSnapshots)
          .values({
            id: crypto.randomUUID(),
            ruleId: rule.id,
            side: 'SOURCE',
            fingerprint: finalSourceFp,
            trackIdsJson: JSON.stringify(finalSourceTrackIds),
            capturedAt: snapTime,
          })
          .onConflictDoUpdate({
            target: [playlistSnapshots.ruleId, playlistSnapshots.side],
            set: {
              fingerprint: finalSourceFp,
              trackIdsJson: JSON.stringify(finalSourceTrackIds),
              capturedAt: snapTime,
            },
          })
          .run();

        const finalTargetTrackIds = [
          ...new Set([...existingTargetTracks.map((t) => t.trackId), ...addedToTargetIds]),
        ];
        const finalTargetFp = computeTrackListFingerprint(finalTargetTrackIds);
        this.ctx.db
          .insert(playlistSnapshots)
          .values({
            id: crypto.randomUUID(),
            ruleId: rule.id,
            side: 'TARGET',
            fingerprint: finalTargetFp,
            trackIdsJson: JSON.stringify(finalTargetTrackIds),
            capturedAt: snapTime,
          })
          .onConflictDoUpdate({
            target: [playlistSnapshots.ruleId, playlistSnapshots.side],
            set: {
              fingerprint: finalTargetFp,
              trackIdsJson: JSON.stringify(finalTargetTrackIds),
              capturedAt: snapTime,
            },
          })
          .run();

        this.setLiveRuleCounts(rule.id, finalSourceTrackIds.length, finalTargetTrackIds.length);
      }

      const combinedNotice =
        bidirectionalNotices.length > 0 ? bidirectionalNotices.join('；') : null;
      const finalNotice =
        stopNotice ??
        mirrorNotice ??
        combinedNotice ??
        (trackErrorCount > 0
          ? `已完成本轮同步，其中 ${trackErrorCount} 首因网络波动跳过（将在下次同步自动重试）`
          : null);

      const finalStatus =
        finalNotice || reviewCount > 0 || notFoundCount > 0 || degradedCount > 0
          ? 'PARTIAL'
          : 'SUCCESS';
      const finishedAt = Date.now();

      this.ctx.db
        .update(syncRuns)
        .set({
          status: finalStatus,
          addedCount,
          removedCount,
          degradedCount,
          reviewCount,
          notFoundCount,
          skippedCount,
          errorMessage: finalNotice,
          finishedAt,
        })
        .where(eq(syncRuns.id, runId))
        .run();

      const summaryMessage =
        finalNotice ??
        `同步完成：新增 ${flushedWriteCount} 首${
          removedCount > 0 ? `，移除 ${removedCount} 首` : ''
        }，降级 ${degradedCount}，待审 ${reviewCount}，未找到 ${notFoundCount}`;

      syncEventBus.emit({
        type: 'sync_finished',
        ruleId: rule.id,
        runId,
        dryRun: false,
        processed: pendingTracks.length,
        total: pendingTracks.length,
        status: finalStatus,
        message: summaryMessage,
        timestamp: finishedAt,
      });

      this.notifyEvent(
        {
          event: 'sync_finished',
          title: `Tunesync 同步完成 · ${rule.name}`,
          body: summaryMessage,
        },
        addedCount > 0 || removedCount > 0 || reviewCount > 0 || Boolean(finalNotice),
      );

      if (newlyNotFoundTracks.length > 0) {
        const notifSettings = this.getNotificationSettings();
        const shouldDispatchMissing =
          Boolean(notifSettings.missingTrackWebhookUrl?.trim()) ||
          Boolean(notifSettings.enabled && notifSettings.onMissingTracks);
        if (shouldDispatchMissing) {
          const missingPayload: MissingTrackWebhookPayload = {
            event: 'tunesync.tracks_missing',
            timestamp: finishedAt,
            rule: {
              id: rule.id,
              name: rule.name,
              targetPlatform: targetAccount.platform,
              targetAccountId: targetAccount.id,
              targetPlaylistId: rule.targetPlaylistId,
              targetPlaylistName: rule.targetPlaylistName ?? null,
            },
            missingCount: newlyNotFoundTracks.length,
            tracks: newlyNotFoundTracks.map((t) => ({
              title: t.title,
              artists: t.artists,
              album: t.album,
              durationMs: t.durationMs,
              isrc: t.isrc,
              sourcePlatform: t.platform,
              sourceTrackId: t.trackId,
            })),
          };
          try {
            await dispatchMissingTracksWebhook(notifSettings, missingPayload);
          } catch {
            // Non-fatal: webhook failures must never break sync completion
          }
        }
      }

      return {
        id: runId,
        ruleId: rule.id,
        dryRun: false,
        status: finalStatus,
        addedCount,
        removedCount,
        degradedCount,
        reviewCount,
        notFoundCount,
        skippedCount,
        errorMessage: finalNotice,
        startedAt,
        finishedAt,
      };
    } catch (err) {
      try {
        await flushPendingWrites();
      } catch {
        // Ignore secondary flush failure in error handler
      }
      const finishedAt = Date.now();
      const message = err instanceof Error ? err.message : String(err);
      this.ctx.db
        .update(syncRuns)
        .set({
          status: 'FAILED',
          addedCount,
          removedCount,
          degradedCount,
          reviewCount,
          notFoundCount,
          skippedCount,
          errorMessage: message,
          finishedAt,
        })
        .where(eq(syncRuns.id, runId))
        .run();

      syncEventBus.emit({
        type: 'sync_error',
        ruleId: rule.id,
        runId,
        status: 'FAILED',
        message,
        timestamp: finishedAt,
      });

      this.notifyEvent(
        {
          event: 'sync_error',
          title: `Tunesync 同步失败 · ${rule.name}`,
          body: message,
        },
        true,
      );

      throw err;
    } finally {
      this.runningRules.delete(ruleId);
    }
  }

  /**
   * Batch-sync all enabled rules (or a subset of rule IDs), sharing source playlist fetches
   * across multi-platform fan-out rules (1 source -> N targets).
   */
  async runBatchRules(ruleIds?: string[]): Promise<{
    started: number;
    skipped: number;
    results: Array<{ ruleId: string; status: string; error?: string }>;
  }> {
    const allRules = this.ctx.db.select().from(syncRules).all();
    const targets = ruleIds
      ? allRules.filter((r) => ruleIds.includes(r.id))
      : allRules.filter((r) => r.enabled);

    const sourceTrackCache = new Map<string, CanonicalTrack[]>();
    const results: Array<{ ruleId: string; status: string; error?: string }> = [];
    let skipped = 0;

    for (const rule of targets) {
      if (this.runningRules.has(rule.id)) {
        skipped++;
        continue;
      }

      const specs = getRuleSourceSpecs(rule);
      const isMulti = specs.length > 1;

      for (const spec of specs) {
        const sourceCacheKey = `${spec.accountId}:${spec.playlistId}`;
        if (!sourceTrackCache.has(sourceCacheKey)) {
          try {
            const srcAcc = this.loadAccountContext(spec.accountId);
            const srcAdapter = this.adapters.get(srcAcc.platform);
            const tracks = await srcAdapter.getPlaylistTracks(srcAcc, spec.playlistId);
            sourceTrackCache.set(sourceCacheKey, tracks);
          } catch {
            // Let runSyncRule report the source fetch error cleanly in sync_runs
          }
        }
      }

      const primaryCacheKey = `${rule.sourceAccountId}:${rule.sourcePlaylistId}`;
      try {
        const run = await this.runSyncRule(rule.id, {
          force: true,
          prefetchedSourceTracks: isMulti ? undefined : sourceTrackCache.get(primaryCacheKey),
          prefetchedSourceMap: isMulti ? sourceTrackCache : undefined,
        });
        results.push({ ruleId: rule.id, status: run.status });
      } catch (err) {
        results.push({
          ruleId: rule.id,
          status: 'FAILED',
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      started: results.length,
      skipped,
      results,
    };
  }

  async resolveReview(
    reviewId: string,
    payload: {
      action: 'select_candidate' | 'manual_track' | 'ignore' | 'block_artist';
      candidateIndex?: number;
      customTrack?: CanonicalTrack;
      blockArtistName?: string;
    },
  ): Promise<{
    status: MappingStatus;
    addedTrackId?: string;
    alreadyExisted?: boolean;
    blockedArtist?: string;
  }> {
    const item = this.ctx.db
      .select()
      .from(reviewQueue)
      .where(eq(reviewQueue.id, reviewId))
      .get();
    if (!item) throw new Error('审核项不存在');

    const mapping = this.ctx.db
      .select()
      .from(syncTrackMappings)
      .where(eq(syncTrackMappings.id, item.mappingId))
      .get();
    if (!mapping) throw new Error('关联曲目映射不存在');

    const rule = this.ctx.db
      .select()
      .from(syncRules)
      .where(eq(syncRules.id, mapping.ruleId))
      .get();
    if (!rule) throw new Error('关联同步规则不存在');
    if (hasActiveRequestUserContext() && rule.userId !== getCurrentUserId()) {
      throw new Error('审核项不存在');
    }

    if (payload.action === 'ignore') {
      this.ctx.db
        .update(syncTrackMappings)
        .set({ status: 'IGNORED', matchReason: '用户手动忽略', lastSyncedAt: Date.now() })
        .where(eq(syncTrackMappings.id, mapping.id))
        .run();
      this.ctx.db
        .update(reviewQueue)
        .set({ resolved: true })
        .where(eq(reviewQueue.id, reviewId))
        .run();
      return { status: 'IGNORED' };
    }

    if (payload.action === 'block_artist') {
      const candidates = JSON.parse(item.candidatesJson) as MatchCandidate[];
      const targetCand = candidates[payload.candidateIndex ?? 0];
      const artistToBlock =
        payload.blockArtistName?.trim() ||
        targetCand?.track.artists[0]?.trim() ||
        targetCand?.track.channelName?.trim() ||
        '';
      if (!artistToBlock) {
        throw new Error('未指定要拉黑的山寨/翻唱歌手名');
      }
      if (isCurrentUserAdmin()) {
        this.addBlockedCoverArtist(artistToBlock);
      }
      const blockedSet = new Set(this.getBlockedCoverArtistsSet());
      blockedSet.add(artistToBlock.toLowerCase());
      const remaining = candidates.filter(
        (c) =>
          !findBlockedCoverArtist(
            [...c.track.artists, ...(c.track.channelName ? [c.track.channelName] : [])],
            blockedSet,
          ),
      );
      if (remaining.length === 0) {
        this.ctx.db
          .update(syncTrackMappings)
          .set({
            status: 'NOT_FOUND',
            matchScore: 0,
            matchReason: `已拉黑山寨/翻唱歌手「${artistToBlock}」，无其他可用候选`,
            lastSyncedAt: Date.now(),
          })
          .where(eq(syncTrackMappings.id, mapping.id))
          .run();
        this.ctx.db
          .update(reviewQueue)
          .set({ candidatesJson: '[]', reason: 'NOT_FOUND', resolved: false })
          .where(eq(reviewQueue.id, reviewId))
          .run();
        return { status: 'NOT_FOUND', blockedArtist: artistToBlock };
      }
      this.ctx.db
        .update(reviewQueue)
        .set({ candidatesJson: JSON.stringify(remaining) })
        .where(eq(reviewQueue.id, reviewId))
        .run();
      return { status: 'NEEDS_REVIEW', blockedArtist: artistToBlock };
    }

    let chosenTrack: CanonicalTrack | null = null;
    if (payload.action === 'select_candidate') {
      const candidates = JSON.parse(item.candidatesJson) as MatchCandidate[];
      const picked = candidates[payload.candidateIndex ?? 0];
      if (!picked) throw new Error('候选下标无效');
      chosenTrack = picked.track;
    } else if (payload.action === 'manual_track' && payload.customTrack) {
      chosenTrack = payload.customTrack;
    }

    if (!chosenTrack) throw new Error('未提供有效的目标曲目');

    const isReverse = mapping.direction === 'REVERSE';
    const writeAccount = this.loadAccountContext(
      isReverse ? rule.sourceAccountId : rule.targetAccountId,
    );
    const writePlaylistId = isReverse ? rule.sourcePlaylistId : rule.targetPlaylistId;
    const writeAdapter = this.adapters.get(writeAccount.platform);

    // Prevent adding duplicate same-ID entries when the track already exists in the playlist
    let alreadyExisted = false;
    try {
      const existingTracks = await writeAdapter.getPlaylistTracks(writeAccount, writePlaylistId);
      alreadyExisted = existingTracks.some((t) => t.trackId === chosenTrack.trackId);
    } catch {
      // Best-effort check; proceed with addTracks if read fails transiently
    }
    if (!alreadyExisted) {
      await writeAdapter.addTracks(writeAccount, writePlaylistId, [chosenTrack.trackId]);
    }

    const chosenKey = this.upsertTrackCache({
      ...chosenTrack,
      classifierSource: 'MANUAL',
    });
    const ts = Date.now();
    const confirmNote = alreadyExisted
      ? '人工审核确认（歌单中已存在，跳过重复写入）'
      : '人工审核确认并写入';

    if (isReverse) {
      // Promote REVERSE review item (sourceTrackKey = B:id) into canonical FORWARD pair (sourceTrackKey = A:chosenId, targetTrackKey = B:id)
      const bKey = mapping.sourceTrackKey;
      this.ctx.db.delete(reviewQueue).where(eq(reviewQueue.id, reviewId)).run();
      this.ctx.db.delete(syncTrackMappings).where(eq(syncTrackMappings.id, mapping.id)).run();
      this.ctx.db
        .insert(syncTrackMappings)
        .values({
          id: crypto.randomUUID(),
          ruleId: rule.id,
          sourceTrackKey: chosenKey,
          targetTrackKey: bKey,
          direction: 'FORWARD',
          status: 'SYNCED',
          matchScore: 1,
          matchReason: `[B→A] ${confirmNote}`,
          retryCount: 0,
          nextRetryAt: null,
          lastSyncedAt: ts,
        })
        .onConflictDoUpdate({
          target: [syncTrackMappings.ruleId, syncTrackMappings.sourceTrackKey],
          set: {
            targetTrackKey: bKey,
            direction: 'FORWARD',
            status: 'SYNCED',
            matchScore: 1,
            matchReason: `[B→A] ${confirmNote}`,
            retryCount: 0,
            nextRetryAt: null,
            lastSyncedAt: ts,
          },
        })
        .run();
    } else {
      this.ctx.db
        .update(syncTrackMappings)
        .set({
          targetTrackKey: chosenKey,
          status: 'SYNCED',
          matchScore: 1,
          matchReason: confirmNote,
          lastSyncedAt: ts,
        })
        .where(eq(syncTrackMappings.id, mapping.id))
        .run();

      this.ctx.db
        .update(reviewQueue)
        .set({ resolved: true })
        .where(eq(reviewQueue.id, reviewId))
        .run();
    }

    // Self-learning: if user manually confirmed a cross-script artist pair (e.g. 陈势安 <-> Andrew Tan),
    // automatically persist the alias so future syncs pass without human review!
    try {
      const srcRow = this.ctx.db
        .select({ artistsJson: trackCatalogCache.artistsJson })
        .from(trackCatalogCache)
        .where(eq(trackCatalogCache.cacheKey, mapping.sourceTrackKey))
        .get();
      if (srcRow && chosenTrack.artists.length > 0) {
        const srcArtists = JSON.parse(srcRow.artistsJson) as string[];
        if (
          srcArtists.length > 0 &&
          isCrossScriptArtistPair(srcArtists, chosenTrack.artists)
        ) {
          const sa = srcArtists[0]!.trim();
          const ca = chosenTrack.artists[0]!.trim();
          if (sa && ca) {
            const cache = this.loadArtistAliasCache();
            const existing = cache[sa] ?? [];
            if (!existing.some((x) => normalizeComparable(x) === normalizeComparable(ca))) {
              this.saveArtistAliasCache({
                ...cache,
                [sa]: [...existing, ca].slice(0, 6),
              });
            }
          }
        }
      }
    } catch {
      // Non-fatal alias learning
    }

    return { status: 'SYNCED', addedTrackId: chosenTrack.trackId, alreadyExisted };
  }

  async revertReview(reviewId: string): Promise<{
    status: MappingStatus;
    removedFromPlaylist: boolean;
    removeWarning?: string;
  }> {
    const item = this.ctx.db
      .select()
      .from(reviewQueue)
      .where(eq(reviewQueue.id, reviewId))
      .get();
    if (!item) throw new Error('审核项不存在');
    if (!item.resolved) throw new Error('该审核项尚未处理，无需撤回');

    const mapping = this.ctx.db
      .select()
      .from(syncTrackMappings)
      .where(eq(syncTrackMappings.id, item.mappingId))
      .get();
    if (!mapping) throw new Error('关联曲目映射不存在');

    const rule = this.ctx.db
      .select()
      .from(syncRules)
      .where(eq(syncRules.id, mapping.ruleId))
      .get();
    if (hasActiveRequestUserContext() && (!rule || rule.userId !== getCurrentUserId())) {
      throw new Error('审核项不存在');
    }

    // Snapshot remote-removal info BEFORE updating SQLite so the local revert commits immediately (<1ms)
    // and switching tabs or refreshing can never read a stale `resolved = true` row while a slow
    // remote platform (e.g. cold-cache Tidal playlist pagination) is still removing the track.
    const wasSkippedAsPreExisting = Boolean(
      mapping.matchReason && mapping.matchReason.includes('跳过重复写入'),
    );
    let remoteRemoveTarget: {
      accountId: string;
      playlistId: string;
      trackId: string;
    } | null = null;
    if (
      rule &&
      mapping.status === 'SYNCED' &&
      mapping.targetTrackKey &&
      !wasSkippedAsPreExisting
    ) {
      const targetCacheRow = this.ctx.db
        .select({ trackId: trackCatalogCache.trackId })
        .from(trackCatalogCache)
        .where(eq(trackCatalogCache.cacheKey, mapping.targetTrackKey))
        .get();
      if (targetCacheRow?.trackId) {
        const isReverse = mapping.direction === 'REVERSE';
        remoteRemoveTarget = {
          accountId: isReverse ? rule.sourceAccountId : rule.targetAccountId,
          playlistId: isReverse ? rule.sourcePlaylistId : rule.targetPlaylistId,
          trackId: targetCacheRow.trackId,
        };
      }
    }

    let candidates: MatchCandidate[] = [];
    try {
      candidates = JSON.parse(item.candidatesJson) as MatchCandidate[];
    } catch {
      candidates = [];
    }
    const restoredStatus: MappingStatus =
      item.reason === 'NOT_FOUND' && candidates.length === 0 ? 'NOT_FOUND' : 'NEEDS_REVIEW';
    const topScore = candidates[0]?.score ?? 0;

    // 1) Commit local SQLite revert immediately so UI & subsequent list queries are 100% consistent
    this.ctx.db
      .update(syncTrackMappings)
      .set({
        targetTrackKey: null,
        status: restoredStatus,
        matchScore: topScore,
        matchReason: '用户撤回已处理决定，已放回待审核队列',
        lastSyncedAt: Date.now(),
      })
      .where(eq(syncTrackMappings.id, mapping.id))
      .run();

    this.ctx.db
      .update(reviewQueue)
      .set({ resolved: false })
      .where(eq(reviewQueue.id, reviewId))
      .run();

    // 2) Best-effort remove previously written track from target playlist (bounded wait so slow APIs never hang revert)
    let removedFromPlaylist = false;
    let removeWarning: string | undefined;

    if (remoteRemoveTarget) {
      try {
        const writeAccount = this.loadAccountContext(remoteRemoveTarget.accountId);
        const writeAdapter = this.adapters.get(writeAccount.platform);
        if (typeof writeAdapter.removeTracks === 'function') {
          const REMOTE_REMOVE_WAIT_MS = 5000;
          const removePromise = writeAdapter.removeTracks(
            writeAccount,
            remoteRemoveTarget.playlistId,
            [remoteRemoveTarget.trackId],
          );
          let timeoutId: ReturnType<typeof setTimeout> | null = null;
          const outcome = await Promise.race([
            removePromise
              .then(() => ({ kind: 'done' as const }))
              .catch((err) => ({
                kind: 'error' as const,
                message: err instanceof Error ? err.message : String(err),
              })),
            new Promise<{ kind: 'timeout' }>((resolve) => {
              timeoutId = setTimeout(() => resolve({ kind: 'timeout' }), REMOTE_REMOVE_WAIT_MS);
            }),
          ]);
          if (timeoutId) clearTimeout(timeoutId);

          if (outcome.kind === 'done') {
            removedFromPlaylist = true;
          } else if (outcome.kind === 'error') {
            removeWarning = outcome.message;
          } else {
            // Let slow remote removal finish quietly in background without unhandled rejection
            removePromise.catch(() => {});
            removeWarning = '远端歌单移除较慢，正在后台继续处理';
          }
        }
      } catch (err) {
        removeWarning = err instanceof Error ? err.message : String(err);
      }
    }

    return {
      status: restoredStatus,
      removedFromPlaylist,
      ...(removeWarning ? { removeWarning } : {}),
    };
  }

  clearReviewQueue(options: {
    ruleId?: string;
    mode: 'reset_for_resync' | 'ignore_all';
  }): { clearedReviews: number; resetMappings: number } {
    const uid = getCurrentUserId();
    const enforceTenant = hasActiveRequestUserContext();
    const ownedRuleIds = enforceTenant
      ? new Set(
          this.ctx.db
            .select({ id: syncRules.id })
            .from(syncRules)
            .where(eq(syncRules.userId, uid))
            .all()
            .map((r) => r.id),
        )
      : null;

    if (options.ruleId && ownedRuleIds && !ownedRuleIds.has(options.ruleId)) {
      return { clearedReviews: 0, resetMappings: 0 };
    }

    const unresolved = this.ctx.db
      .select()
      .from(reviewQueue)
      .where(eq(reviewQueue.resolved, false))
      .all();

    if (unresolved.length === 0) {
      return { clearedReviews: 0, resetMappings: 0 };
    }

    const mappingIdsNeeded = Array.from(new Set(unresolved.map((u) => u.mappingId)));
    const mappingMap = new Map<string, typeof syncTrackMappings.$inferSelect>();
    for (const chunk of chunkArray(mappingIdsNeeded, 400)) {
      const rows = this.ctx.db
        .select()
        .from(syncTrackMappings)
        .where(inArray(syncTrackMappings.id, chunk))
        .all();
      for (const m of rows) {
        mappingMap.set(m.id, m);
      }
    }

    const targetReviewIds: string[] = [];
    const targetMappingIds = new Set<string>();
    const affectedRuleIds = new Set<string>();

    for (const item of unresolved) {
      const mapping = mappingMap.get(item.mappingId);
      if (!mapping) {
        if (!enforceTenant || isCurrentUserAdmin()) {
          targetReviewIds.push(item.id);
        }
        continue;
      }
      if (ownedRuleIds && !ownedRuleIds.has(mapping.ruleId)) {
        continue;
      }
      if (options.ruleId && mapping.ruleId !== options.ruleId) {
        continue;
      }
      targetReviewIds.push(item.id);
      targetMappingIds.add(mapping.id);
      affectedRuleIds.add(mapping.ruleId);
    }

    if (targetReviewIds.length === 0) {
      return { clearedReviews: 0, resetMappings: 0 };
    }

    const nonSyncedMappingIds = Array.from(targetMappingIds).filter((id) => {
      const m = mappingMap.get(id);
      return Boolean(m && m.status !== 'SYNCED');
    });

    let resetMappings = 0;

    if (options.mode === 'ignore_all') {
      const now = Date.now();
      this.ctx.sqlite.transaction(() => {
        for (const chunk of chunkArray(targetReviewIds, 400)) {
          this.ctx.db
            .update(reviewQueue)
            .set({ resolved: true })
            .where(inArray(reviewQueue.id, chunk))
            .run();
        }
        for (const chunk of chunkArray(nonSyncedMappingIds, 400)) {
          const res = this.ctx.db
            .update(syncTrackMappings)
            .set({ status: 'IGNORED', matchReason: '批量清空并忽略', lastSyncedAt: now })
            .where(inArray(syncTrackMappings.id, chunk))
            .run();
          resetMappings += res.changes;
        }
      })();
      return { clearedReviews: targetReviewIds.length, resetMappings };
    }

    // Default: reset_for_resync — delete pending reviews & reset non-SYNCED mappings so next sync re-evaluates with current LLM
    this.ctx.sqlite.transaction(() => {
      for (const chunk of chunkArray(targetReviewIds, 400)) {
        this.ctx.db.delete(reviewQueue).where(inArray(reviewQueue.id, chunk)).run();
      }
      for (const chunk of chunkArray(nonSyncedMappingIds, 400)) {
        const res = this.ctx.db
          .delete(syncTrackMappings)
          .where(inArray(syncTrackMappings.id, chunk))
          .run();
        resetMappings += res.changes;
      }
      if (affectedRuleIds.size > 0) {
        for (const chunk of chunkArray(Array.from(affectedRuleIds), 400)) {
          this.ctx.db
            .delete(playlistSnapshots)
            .where(
              and(
                inArray(playlistSnapshots.ruleId, chunk),
                eq(playlistSnapshots.side, 'SOURCE'),
              ),
            )
            .run();
        }
      }
    })();

    return { clearedReviews: targetReviewIds.length, resetMappings };
  }

  /**
   * Pulls live source and target playlists and computes the exact diff without modifying
   * either playlist or overwriting BIDIRECTIONAL 3-way baseline snapshots.
   */
  async getRuleDiff(ruleId: string): Promise<RuleDiffDto> {
    const rule = this.ctx.db.select().from(syncRules).where(eq(syncRules.id, ruleId)).get();
    if (!rule) throw new Error(`同步规则不存在: ${ruleId}`);

    const sourceAccount = this.loadAccountContext(rule.sourceAccountId);
    const targetAccount = this.loadAccountContext(rule.targetAccountId);
    const targetAdapter = this.adapters.get(targetAccount.platform);

    const [mergedSources, targetTracks] = await Promise.all([
      this.fetchAndMergeRuleSources(rule, { emitProgress: false }),
      targetAdapter.getPlaylistTracks(targetAccount, rule.targetPlaylistId),
    ]);
    const sourceTracks = mergedSources.tracks;

    const checkedAt = Date.now();
    this.setLiveRuleCounts(rule.id, sourceTracks.length, targetTracks.length);

    const userRuleIds = this.ctx.db
      .select({ id: syncRules.id })
      .from(syncRules)
      .where(eq(syncRules.userId, rule.userId))
      .all()
      .map((r) => r.id);
    const allMappings: Array<typeof syncTrackMappings.$inferSelect> = [];
    for (const chunk of chunkArray(userRuleIds, 500)) {
      allMappings.push(
        ...this.ctx.db
          .select()
          .from(syncTrackMappings)
          .where(inArray(syncTrackMappings.ruleId, chunk))
          .all(),
      );
    }
    const mappings = allMappings.filter((m) => m.ruleId === rule.id);

    const forwardBySourceKey = new Map<string, typeof syncTrackMappings.$inferSelect>();
    const forwardByTargetKey = new Map<string, typeof syncTrackMappings.$inferSelect>();
    const reverseByTargetKey = new Map<string, typeof syncTrackMappings.$inferSelect>();

    for (const m of mappings) {
      if (m.direction === 'REVERSE') {
        reverseByTargetKey.set(m.sourceTrackKey, m);
      } else {
        forwardBySourceKey.set(m.sourceTrackKey, m);
        if (m.targetTrackKey) {
          forwardByTargetKey.set(m.targetTrackKey, m);
        }
      }
    }

    const seedTrackKeys = new Set<string>();
    for (const s of sourceTracks) seedTrackKeys.add(makeTrackCacheKey(s.platform, s.trackId));
    for (const t of targetTracks) seedTrackKeys.add(makeTrackCacheKey(t.platform, t.trackId));

    // Build cross-rule equivalence graph & ISRC enrichment from current user's confirmed mappings + relevant cache rows
    const { equivAdj, cachedIsrcByKey } = this.buildCrossSourceEquivContext({
      allMappings,
      userId: rule.userId,
      seedTrackKeys,
    });

    // Collect equivalence component (up to 2 hops) and all known ISRCs for a track
    const getEquivInfo = (track: CanonicalTrack): { keys: Set<string>; isrcs: Set<string> } => {
      const rootKey = makeTrackCacheKey(track.platform, track.trackId);
      const keys = new Set<string>([rootKey]);
      const isrcs = new Set<string>();
      if (track.isrc?.trim()) isrcs.add(track.isrc.trim().toUpperCase());
      const rootCachedIsrc = cachedIsrcByKey.get(rootKey);
      if (rootCachedIsrc) isrcs.add(rootCachedIsrc);

      const hop1 = equivAdj.get(rootKey);
      if (hop1) {
        for (const k1 of hop1) {
          keys.add(k1);
          const i1 = cachedIsrcByKey.get(k1);
          if (i1) isrcs.add(i1);
          const hop2 = equivAdj.get(k1);
          if (hop2) {
            for (const k2 of hop2) {
              keys.add(k2);
              const i2 = cachedIsrcByKey.get(k2);
              if (i2) isrcs.add(i2);
            }
          }
        }
      }
      return { keys, isrcs };
    };

    const aliasCache = this.loadArtistAliasCache();
    const getCachedAliases = (artists: string[]): string[] => {
      const out: string[] = [];
      for (const a of artists) {
        const hit = aliasCache[a.trim().toLowerCase()];
        if (hit) out.push(...hit);
      }
      return out;
    };

    const DUET_RE = /(?:合唱版?|对唱版?|\bduet\b)/i;
    const YUE_RE = /粤语|粵語|cantonese/i;
    const GUO_RE = /国语|國語|mandarin/i;
    const VOCAL_VARIANT_RE = /(?:女声版|男声版|童声版|戏腔版|民谣版|摇滚版|吉他版|钢琴版|DJ版|粤语版|国语版|英文版|日语版)/i;
    const SOLO_EDITION_RE = /(?:独唱版|\bsolo\s*version\b)/i;
    const DUET_EDITION_RE = /(?:合唱版|对唱版|\bduet\s*version\b)/i;

    const extractDiffTitleIndexKeys = (
      track: CanonicalTrack,
    ): { exactNormTitles: string[]; titleTokens: string[] } => {
      const variants = [
        ...extractTitleVariants(track.title),
        ...Object.values(track.localizedTitles ?? {}).flatMap(extractTitleVariants),
      ];
      const exactNorms = new Set<string>();
      const tokens = new Set<string>();
      const addNormKeys = (norm: string) => {
        if (!norm) return;
        exactNorms.add(norm);
        for (const w of norm.split(' ')) {
          if (w.length >= 2) tokens.add(`w:${w.slice(0, 16)}`);
        }
        const compact = norm.replace(/\s+/g, '');
        for (let i = 0; i < compact.length - 1 && i < 24; i++) {
          tokens.add(`b:${compact.slice(i, i + 2)}`);
        }
        if (compact.length > 0 && compact.length <= 4 && hasCjkChars(compact)) {
          for (const ch of compact) tokens.add(`c:${ch}`);
        } else if (compact.length === 1) {
          tokens.add(`c:${compact}`);
        }
      };
      for (const v of variants) {
        const norm = normalizeComparable(v);
        addNormKeys(norm);
        if (/[0-9０-９零〇一二两三四五六七八九十百千万]/.test(v)) {
          const numNorm = normalizeComparable(normalizeChineseNumeralsToArabic(v));
          if (numNorm && numNorm !== norm) addNormKeys(numNorm);
        }
      }
      return { exactNormTitles: [...exactNorms], titleTokens: [...tokens] };
    };

    interface DiffTrackMeta {
      track: CanonicalTrack;
      key: string;
      equivKeys: Set<string>;
      isrcs: Set<string>;
      effectiveVersion: TrackVersionType;
      editionDuet: boolean;
      editionYue: boolean;
      editionGuo: boolean;
      editionVocalVar: string | null;
      hasSoloEditionTag: boolean;
      hasDuetEditionTag: boolean;
      hasCjkArtist: boolean;
      cachedAliases: string[];
      exactNormTitles: string[];
      titleTokens: string[];
    }

    const buildDiffTrackMeta = (
      track: CanonicalTrack,
      equivCache: Map<string, { keys: Set<string>; isrcs: Set<string> }>,
    ): DiffTrackMeta => {
      const key = makeTrackCacheKey(track.platform, track.trackId);
      let equiv = equivCache.get(key);
      if (!equiv) {
        equiv = getEquivInfo(track);
        equivCache.set(key, equiv);
      }
      const editionText = `${track.title} ${track.subtitle ?? ''} ${track.album ?? ''}`;
      const effectiveVersion: TrackVersionType =
        track.versionType && track.versionType !== 'UNKNOWN'
          ? track.versionType
          : classifyTrackByRules(track).versionType;
      const { exactNormTitles, titleTokens } = extractDiffTitleIndexKeys(track);
      return {
        track,
        key,
        equivKeys: equiv.keys,
        isrcs: equiv.isrcs,
        effectiveVersion,
        editionDuet: DUET_RE.test(editionText),
        editionYue: YUE_RE.test(editionText),
        editionGuo: GUO_RE.test(editionText),
        editionVocalVar: editionText.match(VOCAL_VARIANT_RE)?.[0]?.toLowerCase() ?? null,
        hasSoloEditionTag: SOLO_EDITION_RE.test(track.title),
        hasDuetEditionTag: DUET_EDITION_RE.test(track.title),
        hasCjkArtist: track.artists.some((a) => hasCjkChars(a)),
        cachedAliases: getCachedAliases(track.artists),
        exactNormTitles,
        titleTokens,
      };
    };

    const equivMemo = new Map<string, { keys: Set<string>; isrcs: Set<string> }>();
    const sourceMetas: DiffTrackMeta[] = sourceTracks.map((s) => buildDiffTrackMeta(s, equivMemo));
    const targetMetas: DiffTrackMeta[] = targetTracks.map((t) => buildDiffTrackMeta(t, equivMemo));

    interface DiffTrackIndex {
      metas: DiffTrackMeta[];
      byOwnKey: Map<string, DiffTrackMeta[]>;
      byIsrc: Map<string, DiffTrackMeta[]>;
      byNormTitle: Map<string, DiffTrackMeta[]>;
      byTitleToken: Map<string, DiffTrackMeta[]>;
    }

    const buildDiffIndex = (metas: DiffTrackMeta[]): DiffTrackIndex => {
      const byOwnKey = new Map<string, DiffTrackMeta[]>();
      const byIsrc = new Map<string, DiffTrackMeta[]>();
      const byNormTitle = new Map<string, DiffTrackMeta[]>();
      const byTitleToken = new Map<string, DiffTrackMeta[]>();
      const pushMap = (map: Map<string, DiffTrackMeta[]>, k: string, item: DiffTrackMeta) => {
        let arr = map.get(k);
        if (!arr) {
          arr = [];
          map.set(k, arr);
        }
        arr.push(item);
      };
      for (const meta of metas) {
        pushMap(byOwnKey, meta.key, meta);
        for (const isrc of meta.isrcs) pushMap(byIsrc, isrc, meta);
        for (const nt of meta.exactNormTitles) pushMap(byNormTitle, nt, meta);
        for (const tok of meta.titleTokens) pushMap(byTitleToken, tok, meta);
      }
      return { metas, byOwnKey, byIsrc, byNormTitle, byTitleToken };
    };

    const DIFF_MAX_POSTING_LIST = 400;
    const DIFF_MAX_SHORTLIST = 120;

    const shortlistDiffCandidates = (
      query: DiffTrackMeta,
      index: DiffTrackIndex,
    ): DiffTrackMeta[] => {
      if (index.metas.length <= 64) {
        return index.metas;
      }
      const candidates: DiffTrackMeta[] = [];
      const seen = new Set<DiffTrackMeta>();
      const addList = (list: DiffTrackMeta[] | undefined) => {
        if (!list) return;
        for (const item of list) {
          if (!seen.has(item)) {
            seen.add(item);
            candidates.push(item);
          }
        }
      };

      // Priority 1: direct/transitive mapping equivalence keys
      for (const ek of query.equivKeys) addList(index.byOwnKey.get(ek));
      // Priority 2: direct or inherited ISRCs
      for (const isrc of query.isrcs) addList(index.byIsrc.get(isrc));
      // Priority 3: exact normalized title (including localized & cross-numeral variants)
      for (const nt of query.exactNormTitles) addList(index.byNormTitle.get(nt));

      // Priority 4: inverted title-token / bigram shortlist
      const tokenHits = new Map<DiffTrackMeta, number>();
      for (const tok of query.titleTokens) {
        const posting = index.byTitleToken.get(tok);
        if (!posting || posting.length > DIFF_MAX_POSTING_LIST) continue;
        for (const item of posting) {
          if (seen.has(item)) continue;
          tokenHits.set(item, (tokenHits.get(item) ?? 0) + 1);
        }
      }
      if (tokenHits.size > 0) {
        const sorted = Array.from(tokenHits.entries())
          .sort((a, b) => b[1] - a[1])
          .slice(0, DIFF_MAX_SHORTLIST);
        for (const [item] of sorted) {
          candidates.push(item);
        }
      }
      return candidates;
    };

    const sourceIndex = buildDiffIndex(sourceMetas);
    const targetIndex = buildDiffIndex(targetMetas);

    const hasDistinctEditionConflictMeta = (a: DiffTrackMeta, b: DiffTrackMeta): boolean => {
      // Duet vs solo edition (e.g. "半城烟沙 (合唱版)" by 许嵩/金莎 vs "半城烟沙" by 许嵩)
      if (a.editionDuet !== b.editionDuet) return true;
      // Explicit Cantonese vs Mandarin edition
      if ((a.editionYue && b.editionGuo) || (a.editionGuo && b.editionYue)) return true;
      // Explicit vocal/arrangement variant tag present on only one side
      if (a.editionVocalVar !== b.editionVocalVar) return true;
      return false;
    };

    const scorePairEquivalence = (
      sMeta: DiffTrackMeta,
      tMeta: DiffTrackMeta,
    ): { score: number; reason: string } => {
      const sTrack = sMeta.track;
      const tTrack = tMeta.track;

      // 1. Direct or cross-rule transitive mapping equivalence (cheap O(1) check first)
      if (sMeta.equivKeys.has(tMeta.key) || tMeta.equivKeys.has(sMeta.key)) {
        // Hard sanity check: unrelated same-script titles must never match even if a stale mapping collided.
        if (areTitlesMutuallyExclusive(sTrack, tTrack)) {
          return { score: 0, reason: '' };
        }
        return { score: 1.0, reason: '跨规则映射表已记录为同一曲目' };
      }

      // 2. Direct or inherited ISRC match (cheap O(1) check before title comparison)
      if (sMeta.isrcs.size > 0 && tMeta.isrcs.size > 0) {
        for (const isrc of sMeta.isrcs) {
          if (tMeta.isrcs.has(isrc)) {
            if (areTitlesMutuallyExclusive(sTrack, tTrack)) {
              return { score: 0, reason: '' };
            }
            return { score: 0.99, reason: `ISRC 编码一致（${isrc}）` };
          }
        }
      }

      // Distinct musical editions (e.g. Duet/合唱版 vs Solo, Cantonese vs Mandarin) are NOT duplicates
      if (hasDistinctEditionConflictMeta(sMeta, tMeta)) {
        return { score: 0, reason: '' };
      }

      // 3. Title + Artist similarity (Traditional/Simplified + bilingual variants + alias table + LLM alias cache)
      const tSim = titleSimilarity(sTrack, tTrack);
      if (tSim < 0.84) return { score: 0, reason: '' };
      if (tSim < 0.85 && areTitlesMutuallyExclusive(sTrack, tTrack, tSim)) {
        return { score: 0, reason: '' };
      }

      const dynamicAliases =
        sMeta.cachedAliases.length > 0 || tMeta.cachedAliases.length > 0
          ? [...sMeta.cachedAliases, ...tMeta.cachedAliases]
          : [];

      // Duet vs solo & Live vs Studio distinction in unmapped diff equivalence / duplicate detection:
      // Intentional cross-version syncs (e.g. Live -> Studio) are already matched via Pass 1 sync_track_mappings;
      // unmapped Pass 2/3 must NOT conflate duet vs solo (蔡依林/五月天 vs 五月天) or Live vs Studio copies.
      if (
        sMeta.hasSoloEditionTag !== tMeta.hasSoloEditionTag ||
        sMeta.hasDuetEditionTag !== tMeta.hasDuetEditionTag ||
        findMissingDuetArtists(sTrack, tTrack, dynamicAliases).length > 0 ||
        findMissingDuetArtists(tTrack, sTrack, dynamicAliases).length > 0
      ) {
        return { score: 0, reason: '' };
      }

      const sEffVer = sMeta.effectiveVersion;
      const tEffVer = tMeta.effectiveVersion;
      if (
        (sEffVer === 'LIVE' && (tEffVer === 'STUDIO' || tEffVer === 'ACOUSTIC')) ||
        (tEffVer === 'LIVE' && (sEffVer === 'STUDIO' || sEffVer === 'ACOUSTIC'))
      ) {
        return { score: 0, reason: '' };
      }

      const aSim = artistSimilarity(sTrack.artists, tTrack.artists, dynamicAliases);

      if (tSim >= 0.88 && aSim >= 0.65) {
        return {
          score: 0.7 + tSim * 0.18 + aSim * 0.1,
          reason: `标题与歌手高度一致（标题 ${Math.round(tSim * 100)}% / 歌手 ${Math.round(aSim * 100)}%）`,
        };
      }

      const durDiffMs =
        sTrack.durationMs && tTrack.durationMs
          ? Math.abs(sTrack.durationMs - tTrack.durationMs)
          : null;

      // 4. Exact/near-exact title + cross-script artist (e.g. CJK vs Latin Romanization not yet in alias table) + close duration
      const sHasCjk = sMeta.hasCjkArtist;
      const tHasCjk = tMeta.hasCjkArtist;
      if (tSim >= 0.95 && sHasCjk !== tHasCjk) {
        if (durDiffMs === null || durDiffMs <= 12_000) {
          return {
            score: 0.88,
            reason:
              durDiffMs !== null
                ? `标题一致且中英歌手对应（时长差 ${(durDiffMs / 1000).toFixed(1)} 秒）`
                : '标题一致且中英歌手对应',
          };
        }
      }

      // 5. Same-script artists with very low similarity (e.g. "棉子" vs "梁静茹" on "勇气")
      // are genuinely different singers — NEVER conflate them based on duration alone!
      if (sHasCjk === tHasCjk && aSim < 0.35) {
        return { score: 0, reason: '' };
      }

      // 6. Identical normalized title + partial artist overlap + very close duration
      if (tSim >= 0.98 && aSim >= 0.35 && durDiffMs !== null && durDiffMs <= 5_000) {
        return {
          score: 0.86,
          reason: `规范化标题完全一致且时长相近（差 ${(durDiffMs / 1000).toFixed(1)} 秒）`,
        };
      }

      return { score: 0, reason: '' };
    };

    const targetMetaByKey = new Map<string, DiffTrackMeta>();
    for (const tm of targetMetas) {
      if (!targetMetaByKey.has(tm.key)) targetMetaByKey.set(tm.key, tm);
    }
    const sourceMetaByKey = new Map<string, DiffTrackMeta>();
    for (const sm of sourceMetas) {
      if (!sourceMetaByKey.has(sm.key)) sourceMetaByKey.set(sm.key, sm);
    }

    const targetKeySet = new Set(targetMetaByKey.keys());
    const sourceKeySet = new Set(sourceMetaByKey.keys());

    const matchedSourceKeys = new Set<string>();
    const matchedTargetKeys = new Set<string>();
    const primaryTargetBySourceKey = new Map<string, DiffTrackMeta>();
    const primarySourceByTargetKey = new Map<string, DiffTrackMeta>();

    // Pass 1: Match via recorded sync_track_mappings for this rule
    for (const sMeta of sourceMetas) {
      const sKey = sMeta.key;
      const m = forwardBySourceKey.get(sKey);
      if (
        m &&
        (m.status === 'SYNCED' || m.status === 'DEGRADED') &&
        m.targetTrackKey &&
        targetKeySet.has(m.targetTrackKey)
      ) {
        const primaryTargetMeta = targetMetaByKey.get(m.targetTrackKey);
        const isManualConfirmed = Boolean(m.matchReason?.includes('人工审核'));
        if (
          primaryTargetMeta &&
          !isManualConfirmed &&
          areTitlesMutuallyExclusive(sMeta.track, primaryTargetMeta.track)
        ) {
          // Ignore historical AI-hallucinated mapping between obviously different songs
          continue;
        }
        matchedSourceKeys.add(sKey);
        matchedTargetKeys.add(m.targetTrackKey);
        if (primaryTargetMeta) {
          primaryTargetBySourceKey.set(sKey, primaryTargetMeta);
          primarySourceByTargetKey.set(m.targetTrackKey, sMeta);
        }
      }
    }

    // Pass 2: Best-pair matching among remaining unmatched source & target tracks (shortlisted via index)
    for (let i = 0; i < sourceMetas.length; i++) {
      if (i > 0 && i % 100 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const sMeta = sourceMetas[i]!;
      const sKey = sMeta.key;
      if (matchedSourceKeys.has(sKey)) continue;

      let bestTargetMeta: DiffTrackMeta | null = null;
      let bestScore = 0;

      const candidates = shortlistDiffCandidates(sMeta, targetIndex);
      for (const tMeta of candidates) {
        if (matchedTargetKeys.has(tMeta.key)) continue;
        const { score } = scorePairEquivalence(sMeta, tMeta);
        if (score > bestScore) {
          bestScore = score;
          bestTargetMeta = tMeta;
          if (score >= 0.99) break;
        }
      }

      if (bestTargetMeta && bestScore >= 0.85) {
        matchedSourceKeys.add(sKey);
        matchedTargetKeys.add(bestTargetMeta.key);
        primaryTargetBySourceKey.set(sKey, bestTargetMeta);
        primarySourceByTargetKey.set(bestTargetMeta.key, sMeta);
      }
    }

    // Pass 3: Duplicate / alternate-edition check with explicit explanations so tracks that ALREADY
    // exist on the other side under another album edition or duplicate entry are surfaced clearly
    const isLiveVsStudioDistinctMeta = (
      a: DiffTrackMeta,
      b: DiffTrackMeta | undefined,
    ): boolean => {
      if (!b) return false;
      const va = a.effectiveVersion;
      const vb = b.effectiveVersion;
      return (
        (va === 'LIVE' && (vb === 'STUDIO' || vb === 'ACOUSTIC')) ||
        (vb === 'LIVE' && (va === 'STUDIO' || va === 'ACOUSTIC'))
      );
    };

    const duplicateInTarget: RuleDiffDuplicateItem[] = [];
    const firstTargetPosByKey = new Map<string, number>();
    for (let idx = 0; idx < targetMetas.length; idx++) {
      if (idx > 0 && idx % 100 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const tMeta = targetMetas[idx]!;
      const tTrack = tMeta.track;
      const tKey = tMeta.key;
      const firstPos = firstTargetPosByKey.get(tKey);
      if (firstPos !== undefined) {
        // Exact same trackId appears multiple times in the target playlist
        const counterpart = primarySourceByTargetKey.get(tKey)?.track ?? tTrack;
        const primary = targetMetaByKey.get(tKey)?.track;
        duplicateInTarget.push({
          track: tTrack,
          side: 'TARGET',
          matchedCounterpart: counterpart,
          primarySameSideTrack: primary,
          sameTrackIdDuplicate: true,
          reason: `目标歌单第 ${firstPos} 首与第 ${idx + 1} 首为完全相同曲目 ID 的重复条目（点「去重」可安全保留 1 首）`,
        });
        continue;
      }
      firstTargetPosByKey.set(tKey, idx + 1);

      if (matchedTargetKeys.has(tKey)) continue;

      let bestSourceMeta: DiffTrackMeta | null = null;
      let bestRes = { score: 0, reason: '' };
      const candidates = shortlistDiffCandidates(tMeta, sourceIndex);
      for (const sMeta of candidates) {
        const res = scorePairEquivalence(sMeta, tMeta);
        if (res.score > bestRes.score) {
          bestRes = res;
          bestSourceMeta = sMeta;
          if (res.score >= 0.99) break;
        }
      }

      if (bestSourceMeta && bestRes.score >= 0.85) {
        const primarySameSideMeta = primaryTargetBySourceKey.get(bestSourceMeta.key);
        if (
          isLiveVsStudioDistinctMeta(tMeta, bestSourceMeta) ||
          isLiveVsStudioDistinctMeta(tMeta, primarySameSideMeta)
        ) {
          continue;
        }
        matchedTargetKeys.add(tKey);
        const primarySameSide = primarySameSideMeta?.track;
        const bestSource = bestSourceMeta.track;
        const albumHint =
          primarySameSide && primarySameSide.album && tTrack.album && primarySameSide.album !== tTrack.album
            ? `（当前副本专辑《${tTrack.album}》，目标歌单主版本专辑《${primarySameSide.album}》）`
            : primarySameSide
              ? `（目标歌单中已有主版本「${primarySameSide.title}」）`
              : '';
        duplicateInTarget.push({
          track: tTrack,
          side: 'TARGET',
          matchedCounterpart: bestSource,
          primarySameSideTrack: primarySameSide,
          sameTrackIdDuplicate: false,
          reason: `与源歌单「${bestSource.title} - ${bestSource.artists.join('/')}」同曲：${bestRes.reason}${albumHint}`,
        });
      }
    }

    const duplicateInSource: RuleDiffDuplicateItem[] = [];
    const firstSourcePosByKey = new Map<string, number>();
    for (let idx = 0; idx < sourceMetas.length; idx++) {
      if (idx > 0 && idx % 100 === 0) {
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const sMeta = sourceMetas[idx]!;
      const sTrack = sMeta.track;
      const sKey = sMeta.key;
      const firstPos = firstSourcePosByKey.get(sKey);
      if (firstPos !== undefined) {
        const counterpart = primaryTargetBySourceKey.get(sKey)?.track ?? sTrack;
        const primary = sourceMetaByKey.get(sKey)?.track;
        duplicateInSource.push({
          track: sTrack,
          side: 'SOURCE',
          matchedCounterpart: counterpart,
          primarySameSideTrack: primary,
          sameTrackIdDuplicate: true,
          reason: `源歌单第 ${firstPos} 首与第 ${idx + 1} 首为完全相同曲目 ID 的重复条目（点「去重」可安全保留 1 首）`,
        });
        continue;
      }
      firstSourcePosByKey.set(sKey, idx + 1);

      if (matchedSourceKeys.has(sKey)) continue;

      let bestTargetMeta: DiffTrackMeta | null = null;
      let bestRes = { score: 0, reason: '' };
      const candidates = shortlistDiffCandidates(sMeta, targetIndex);
      for (const tMeta of candidates) {
        const res = scorePairEquivalence(sMeta, tMeta);
        if (res.score > bestRes.score) {
          bestRes = res;
          bestTargetMeta = tMeta;
          if (res.score >= 0.99) break;
        }
      }

      if (bestTargetMeta && bestRes.score >= 0.85) {
        const primarySameSideMeta = primarySourceByTargetKey.get(bestTargetMeta.key);
        if (
          isLiveVsStudioDistinctMeta(sMeta, bestTargetMeta) ||
          isLiveVsStudioDistinctMeta(sMeta, primarySameSideMeta)
        ) {
          continue;
        }
        matchedSourceKeys.add(sKey);
        const primarySameSide = primarySameSideMeta?.track;
        const bestTarget = bestTargetMeta.track;
        const albumHint =
          primarySameSide && primarySameSide.album && sTrack.album && primarySameSide.album !== sTrack.album
            ? `（当前副本专辑《${sTrack.album}》，源歌单主版本专辑《${primarySameSide.album}》）`
            : primarySameSide
              ? `（源歌单中已有主版本「${primarySameSide.title}」）`
              : '';
        duplicateInSource.push({
          track: sTrack,
          side: 'SOURCE',
          matchedCounterpart: bestTarget,
          primarySameSideTrack: primarySameSide,
          sameTrackIdDuplicate: false,
          reason: `与目标歌单「${bestTarget.title} - ${bestTarget.artists.join('/')}」同曲：${bestRes.reason}${albumHint}`,
        });
      }
    }

    const onlyInSource: RuleDiffTrackItem[] = [];
    for (const sTrack of sourceTracks) {
      const sKey = makeTrackCacheKey(sTrack.platform, sTrack.trackId);
      if (matchedSourceKeys.has(sKey)) continue;
      const m = forwardBySourceKey.get(sKey);
      const isMappedButDeletedOnTarget = Boolean(
        m && (m.status === 'SYNCED' || m.status === 'DEGRADED') && m.targetTrackKey,
      );
      const mappedTargetTrackId =
        isMappedButDeletedOnTarget && m?.targetTrackKey
          ? this.stripPlatformPrefix(m.targetTrackKey, targetAccount.platform)
          : null;
      onlyInSource.push({
        track: sTrack,
        mappingStatus: m ? (m.status as MappingStatus) : 'UNSYNCED',
        matchReason: m?.matchReason ?? null,
        missingOnTarget: isMappedButDeletedOnTarget,
        mappedTargetTrackId,
        note: isMappedButDeletedOnTarget
          ? '曾已同步，但目标歌单中已不存在（可能已在目标端删除）'
          : !m
            ? '待同步的新增曲目'
            : undefined,
      });
    }

    const onlyInTarget: RuleDiffTrackItem[] = [];
    for (const tTrack of targetTracks) {
      const tKey = makeTrackCacheKey(tTrack.platform, tTrack.trackId);
      if (matchedTargetKeys.has(tKey)) continue;
      const fwd = forwardByTargetKey.get(tKey);
      const rev = reverseByTargetKey.get(tKey);
      const wasSyncedFromSource = Boolean(
        fwd &&
          (fwd.status === 'SYNCED' || fwd.status === 'DEGRADED') &&
          !sourceKeySet.has(fwd.sourceTrackKey),
      );
      onlyInTarget.push({
        track: tTrack,
        mappingStatus: rev ? (rev.status as MappingStatus) : 'UNSYNCED',
        matchReason: rev?.matchReason ?? null,
        note: wasSyncedFromSource
          ? '源歌单已删除（镜像/双向模式下下次同步将移除）'
          : '目标歌单独有 / 新增曲目',
      });
    }

    return {
      ruleId: rule.id,
      ruleName: rule.name,
      sourceAccountId: rule.sourceAccountId,
      targetAccountId: rule.targetAccountId,
      sourcePlaylistId: rule.sourcePlaylistId,
      targetPlaylistId: rule.targetPlaylistId,
      sourcePlatform: sourceAccount.platform,
      targetPlatform: targetAccount.platform,
      sourcePlaylistName: rule.sourcePlaylistName || rule.sourcePlaylistId,
      targetPlaylistName: rule.targetPlaylistName || rule.targetPlaylistId,
      sources: mergedSources.resolvedSources,
      crossSourceDedupCount: mergedSources.crossSourceDedupCount,
      sourceCount: sourceTracks.length,
      targetCount: targetTracks.length,
      matchedCount: matchedSourceKeys.size,
      duplicateInSourceCount: duplicateInSource.length,
      duplicateInTargetCount: duplicateInTarget.length,
      duplicateInSource,
      duplicateInTarget,
      onlyInSource,
      onlyInTarget,
      checkedAt,
    };
  }

  /**
   * Re-sync tracks that were previously marked SYNCED/DEGRADED in sync_track_mappings
   * but are currently missing from the target playlist.
   * - restore_mapped: fast path — writes the previously mapped targetTrackIds directly back in batches
   * - reset_and_resync: clears stale mappings so the caller can trigger a fresh search & sync
   */
  async resyncMissingTracks(
    ruleId: string,
    options: { mode: 'restore_mapped' | 'reset_and_resync'; sourceTrackIds?: string[] },
  ): Promise<{
    mode: 'restore_mapped' | 'reset_and_resync';
    restoredCount: number;
    resetCount: number;
    skippedCount: number;
    message: string;
  }> {
    if (this.isRuleRunning(ruleId)) {
      throw new Error('该规则正在同步中，请先等待完成或停止后再执行补回操作');
    }

    const rule = this.ctx.db.select().from(syncRules).where(eq(syncRules.id, ruleId)).get();
    if (!rule) throw new Error(`同步规则不存在: ${ruleId}`);

    const sourceAccount = this.loadAccountContext(rule.sourceAccountId);
    const targetAccount = this.loadAccountContext(rule.targetAccountId);
    const targetAdapter = this.adapters.get(targetAccount.platform);

    const existingTargetTracks = await targetAdapter.getPlaylistTracks(
      targetAccount,
      rule.targetPlaylistId,
    );
    const existingTargetIds = new Set(existingTargetTracks.map((t) => t.trackId));

    const ruleMappings = this.ctx.db
      .select()
      .from(syncTrackMappings)
      .where(eq(syncTrackMappings.ruleId, rule.id))
      .all();

    const filterSourceIds = options.sourceTrackIds?.length
      ? new Set(options.sourceTrackIds)
      : null;
    const matchesSourceFilter = (sourceTrackKey: string): boolean => {
      if (!filterSourceIds) return true;
      if (filterSourceIds.has(sourceTrackKey)) return true;
      const sepIdx = sourceTrackKey.indexOf(':');
      const rawId = sepIdx >= 0 ? sourceTrackKey.slice(sepIdx + 1) : sourceTrackKey;
      return filterSourceIds.has(rawId);
    };

    const missingMappings = ruleMappings.filter((m) => {
      if (m.direction === 'REVERSE') return false;
      if (!matchesSourceFilter(m.sourceTrackKey)) return false;
      if ((m.status === 'SYNCED' || m.status === 'DEGRADED') && m.targetTrackKey) {
        const tId = this.stripPlatformPrefix(m.targetTrackKey, targetAccount.platform);
        return !existingTargetIds.has(tId);
      }
      return false;
    });

    if (options.mode === 'reset_and_resync') {
      // Also reset any explicitly selected non-synced mappings so they get freshly re-matched
      const toResetIds = new Set<string>(missingMappings.map((m) => m.id));
      if (filterSourceIds) {
        for (const m of ruleMappings) {
          if (m.direction !== 'REVERSE' && matchesSourceFilter(m.sourceTrackKey)) {
            toResetIds.add(m.id);
          }
        }
      }
      const ids = [...toResetIds];
      if (ids.length > 0) {
        this.ctx.db
          .delete(syncTrackMappings)
          .where(inArray(syncTrackMappings.id, ids))
          .run();
      }
      // Clear SOURCE snapshot so subsequent sync won't short-circuit as NO_CHANGE
      this.ctx.db
        .delete(playlistSnapshots)
        .where(and(eq(playlistSnapshots.ruleId, rule.id), eq(playlistSnapshots.side, 'SOURCE')))
        .run();

      return {
        mode: 'reset_and_resync',
        restoredCount: 0,
        resetCount: ids.length,
        skippedCount: 0,
        message: `已重置 ${ids.length} 条旧映射记录，即将重新匹配同步`,
      };
    }

    // Fast path: restore_mapped — write mapped targetTrackIds directly back in batches
    const seen = new Set<string>();
    const targetIdsToRestore: string[] = [];
    for (const m of missingMappings) {
      if (!m.targetTrackKey) continue;
      const tId = this.stripPlatformPrefix(m.targetTrackKey, targetAccount.platform);
      if (tId && !existingTargetIds.has(tId) && !seen.has(tId)) {
        seen.add(tId);
        targetIdsToRestore.push(tId);
      }
    }

    if (targetIdsToRestore.length === 0) {
      return {
        mode: 'restore_mapped',
        restoredCount: 0,
        resetCount: 0,
        skippedCount: options.sourceTrackIds?.length ?? 0,
        message: '所选曲目均已在目标歌单中或暂无可复用映射 ID（可尝试「重置映射并重新匹配」）',
      };
    }

    let restoredCount = 0;
    const chunkSize = 50;
    for (let i = 0; i < targetIdsToRestore.length; i += chunkSize) {
      const chunk = targetIdsToRestore.slice(i, i + chunkSize);
      await targetAdapter.addTracks(targetAccount, rule.targetPlaylistId, chunk);
      restoredCount += chunk.length;
    }

    const live = this.getLiveRuleCounts(rule.id);
    if (live) {
      this.setLiveRuleCounts(rule.id, live.sourceCount, existingTargetTracks.length + restoredCount);
    }

    return {
      mode: 'restore_mapped',
      restoredCount,
      resetCount: 0,
      skippedCount: Math.max(0, (options.sourceTrackIds?.length ?? missingMappings.length) - restoredCount),
      message: `已直接补回 ${restoredCount} 首曲目到目标歌单`,
    };
  }

  /**
   * Remove specified tracks (e.g. duplicate/alternate editions) from a rule's SOURCE or TARGET playlist.
   */
  async removeTracksFromRuleSide(
    ruleId: string,
    options: {
      side: 'SOURCE' | 'TARGET';
      trackIds: string[];
      keepOne?: boolean;
      keepOneTrackIds?: string[];
    },
  ): Promise<{ side: 'SOURCE' | 'TARGET'; removedCount: number; message: string }> {
    if (this.isRuleRunning(ruleId)) {
      throw new Error('该规则正在同步中，请先等待完成或停止后再删除曲目');
    }
    const rule = this.ctx.db.select().from(syncRules).where(eq(syncRules.id, ruleId)).get();
    if (!rule) throw new Error(`同步规则不存在: ${ruleId}`);

    const uniqueIds = [...new Set(options.trackIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) {
      return { side: options.side, removedCount: 0, message: '未选择要处理的曲目' };
    }

    const keepOneIds = options.keepOne
      ? uniqueIds
      : [...new Set((options.keepOneTrackIds ?? []).map((id) => id.trim()).filter(Boolean))].filter(
          (id) => uniqueIds.includes(id),
        );
    const keepOneSet = new Set(keepOneIds);

    const sourceSpecs = options.side === 'SOURCE' ? getRuleSourceSpecs(rule) : [];
    let actualRemovedCount = 0;

    if (options.side === 'SOURCE' && sourceSpecs.length > 1) {
      const requestedIdSet = new Set(uniqueIds);
      const matchedRemovals: Array<{
        account: AccountContext<PlatformCredentials>;
        adapter: MusicPlatformAdapter<PlatformCredentials>;
        playlistId: string;
        idsToRemove: string[];
        idsToKeepOne: string[];
      }> = [];

      for (const spec of sourceSpecs) {
        const exists = this.ctx.db
          .select({ id: platformAccounts.id })
          .from(platformAccounts)
          .where(eq(platformAccounts.id, spec.accountId))
          .get();
        if (!exists) continue;
        const srcAccount = this.loadAccountContext(spec.accountId);
        const srcAdapter = this.adapters.get(srcAccount.platform);
        const srcTracks = await srcAdapter.getPlaylistTracks(srcAccount, spec.playlistId);
        const srcTrackIdSet = new Set(srcTracks.map((t) => t.trackId));
        const matchedIds = uniqueIds.filter((id) => requestedIdSet.has(id) && srcTrackIdSet.has(id));
        if (matchedIds.length === 0) continue;

        if (isPublicOnlyReadOnlyAccount(srcAccount)) {
          throw new Error(
            `源账号「${srcAccount.displayName}」(${formatPlatformDisplayName(srcAccount.platform)})为公开歌单只读模式，无法删除歌单曲目，请先改用 Cookie 模式`,
          );
        }
        if (typeof srcAdapter.removeTracks !== 'function') {
          throw new Error(`平台 ${srcAccount.platform} 暂不支持从歌单移除曲目`);
        }

        matchedRemovals.push({
          account: srcAccount,
          adapter: srcAdapter,
          playlistId: spec.playlistId,
          idsToRemove: matchedIds,
          idsToKeepOne: matchedIds.filter((id) => keepOneSet.has(id)),
        });
      }

      const removedUniqueIds = new Set<string>();
      for (const op of matchedRemovals) {
        await op.adapter.removeTracks!(op.account, op.playlistId, op.idsToRemove);
        for (const id of op.idsToRemove) removedUniqueIds.add(id);
        if (op.idsToKeepOne.length > 0) {
          for (let i = 0; i < op.idsToKeepOne.length; i += 50) {
            await op.adapter.addTracks(op.account, op.playlistId, op.idsToKeepOne.slice(i, i + 50));
          }
        }
      }
      actualRemovedCount = removedUniqueIds.size;
    } else {
      const accountId = options.side === 'SOURCE' ? rule.sourceAccountId : rule.targetAccountId;
      const playlistId = options.side === 'SOURCE' ? rule.sourcePlaylistId : rule.targetPlaylistId;
      const account = this.loadAccountContext(accountId);
      const adapter = this.adapters.get(account.platform);

      if (isPublicOnlyReadOnlyAccount(account)) {
        throw new Error(
          `该${formatPlatformDisplayName(account.platform)}账号为公开歌单只读模式，无法删除歌单曲目，请先改用 Cookie 模式`,
        );
      }
      if (typeof adapter.removeTracks !== 'function') {
        throw new Error(`平台 ${account.platform} 暂不支持从歌单移除曲目`);
      }

      await adapter.removeTracks(account, playlistId, uniqueIds);
      if (keepOneIds.length > 0) {
        // Re-add exactly 1 clean copy so same-ID duplicates collapse to a single entry safely
        for (let i = 0; i < keepOneIds.length; i += 50) {
          await adapter.addTracks(account, playlistId, keepOneIds.slice(i, i + 50));
        }
      }
      actualRemovedCount = uniqueIds.length;
    }

    const live = this.getLiveRuleCounts(rule.id);
    if (live) {
      if (options.side === 'SOURCE') {
        this.setLiveRuleCounts(
          rule.id,
          Math.max(0, live.sourceCount - actualRemovedCount),
          live.targetCount,
        );
      } else {
        this.setLiveRuleCounts(
          rule.id,
          live.sourceCount,
          Math.max(0, live.targetCount - actualRemovedCount),
        );
      }
    }

    const sideLabel = options.side === 'SOURCE' ? '源歌单' : '目标歌单';
    const diffIdRemovedCount = Math.max(0, actualRemovedCount - keepOneIds.length);
    const message =
      actualRemovedCount === 0
        ? `未在${sideLabel}中找到所选曲目，已跳过移除`
        : keepOneIds.length === actualRemovedCount
          ? `已为${sideLabel} ${actualRemovedCount} 首同 ID 重复曲目安全去重（各保留 1 首）`
          : keepOneIds.length > 0
            ? `已为${sideLabel}完成去重：移除 ${diffIdRemovedCount} 条多余副本，并为 ${keepOneIds.length} 首同 ID 重复曲目安全保留 1 首`
            : `已从${sideLabel}移除 ${actualRemovedCount} 首曲目`;

    return {
      side: options.side,
      removedCount: actualRemovedCount,
      message,
    };
  }

  /**
   * Copy (or move) selected diff tracks (such as duplicate/alternate editions) into another playlist.
   * Supports instant same-platform direct copy AND cross-platform search & match copy!
   */
  async copyTracksToPlaylist(
    ruleId: string,
    options: {
      sourceSide: 'SOURCE' | 'TARGET';
      tracks: CanonicalTrack[];
      destAccountId: string;
      destPlaylistId: string;
      removeAfterCopy?: boolean;
    },
  ): Promise<{
    copiedCount: number;
    alreadyPresentCount: number;
    notFoundCount: number;
    removedFromOriginCount: number;
    message: string;
  }> {
    if (this.isRuleRunning(ruleId)) {
      throw new Error('该规则正在同步中，请先等待完成或停止后再执行转存');
    }
    const rule = this.ctx.db.select().from(syncRules).where(eq(syncRules.id, ruleId)).get();
    if (!rule) throw new Error(`同步规则不存在: ${ruleId}`);

    const originAccountId =
      options.sourceSide === 'SOURCE' ? rule.sourceAccountId : rule.targetAccountId;
    const originPlaylistId =
      options.sourceSide === 'SOURCE' ? rule.sourcePlaylistId : rule.targetPlaylistId;

    if (
      originAccountId === options.destAccountId &&
      originPlaylistId.trim() === options.destPlaylistId.trim()
    ) {
      throw new Error('目标转存歌单不能与当前所在歌单相同');
    }

    const originAccount = this.loadAccountContext(originAccountId);
    const originAdapter = this.adapters.get(originAccount.platform);
    const destAccount = this.loadAccountContext(options.destAccountId);
    const destAdapter = this.adapters.get(destAccount.platform);

    if (isPublicOnlyReadOnlyAccount(destAccount)) {
      throw new Error(
        `所选转存目标${formatPlatformDisplayName(destAccount.platform)}账号为公开只读模式，无法写入歌单`,
      );
    }

    const existingDestTracks = await destAdapter.getPlaylistTracks(
      destAccount,
      options.destPlaylistId,
    );
    const existingDestIds = new Set(existingDestTracks.map((t) => t.trackId));

    const isCopyingBackToRuleSource =
      options.sourceSide === 'TARGET' &&
      options.destAccountId === rule.sourceAccountId &&
      options.destPlaylistId.trim() === rule.sourcePlaylistId.trim();

    const toAddDestIds: string[] = [];
    const originTracksEligibleForRemoval: CanonicalTrack[] = [];
    const matchedBackToSourcePairs: Array<{
      destTrack: CanonicalTrack;
      originTrack: CanonicalTrack;
      score: number;
      reason: string;
    }> = [];
    let alreadyPresentCount = 0;
    let notFoundCount = 0;
    const notFoundTitles: string[] = [];
    const seenDest = new Set<string>();

    // Partition per track by actual track.platform === destAccount.platform (safe for N -> 1 multi-source rules!)
    const directCopyTracks = options.tracks.filter((t) => t.platform === destAccount.platform);
    const crossPlatformTracks = options.tracks.filter((t) => t.platform !== destAccount.platform);

    for (const track of directCopyTracks) {
      if (existingDestIds.has(track.trackId)) {
        alreadyPresentCount++;
        originTracksEligibleForRemoval.push(track);
        if (isCopyingBackToRuleSource) {
          matchedBackToSourcePairs.push({
            destTrack: track,
            originTrack: track,
            score: 1,
            reason: '[B→A] 差异对比转存至源歌单（同平台直写）',
          });
        }
        continue;
      }
      if (!seenDest.has(track.trackId)) {
        seenDest.add(track.trackId);
        toAddDestIds.push(track.trackId);
        originTracksEligibleForRemoval.push(track);
        if (isCopyingBackToRuleSource) {
          matchedBackToSourcePairs.push({
            destTrack: track,
            originTrack: track,
            score: 1,
            reason: '[B→A] 差异对比转存至源歌单（同平台直写）',
          });
        }
      }
    }

    if (crossPlatformTracks.length > 0) {
      // Cross-platform match & copy
      const aiSettings = this.getAiSettings();
      const policy = rule.versionPolicy as VersionPolicy;
      const resolveArtistAliases = this.makeArtistAliasResolver(aiSettings);
      const lookupCachedTargetByIsrc = this.makeCachedIsrcLookup(destAccount.platform);
      const prematchEnricher = this.shouldUseFreePrematch(destAccount)
        ? prematchFreeMetadata
        : undefined;

      const batchIsrcs = supportsTrueBatchIsrc(destAccount.platform)
        ? crossPlatformTracks
            .map((t) => t.isrc)
            .filter((x): x is string => Boolean(x))
        : [];
      const prefetchedIsrcMap = await prefetchBatchIsrcsSafe({
        adapter: destAdapter,
        account: destAccount,
        isrcs: batchIsrcs,
      });

      const ruleVideoOptions = this.parseRuleVideoOptions(rule);
      const ruleVersionPriorities = this.parseRuleVersionPriorities(rule);
      const customAliasLookup = buildArtistAliasLookup(this.loadArtistAliasCache());
      const blockedArtistsSet = this.getBlockedCoverArtistsSet();
      for (const track of crossPlatformTracks) {
        try {
          const outcome = await matchTrackAcrossPlatforms({
            sourceTrack: track,
            targetAdapter: destAdapter,
            targetAccount: destAccount,
            policy,
            versionPriorities: ruleVersionPriorities,
            strictVersionOnly: Boolean(rule.strictVersionOnly),
            aiSettings,
            prefetchedIsrcMap,
            resolveArtistAliases,
            customAliasLookup,
            blockedArtists: blockedArtistsSet,
            prematchEnricher,
            lookupCachedTargetByIsrc,
            videoOptions: ruleVideoOptions,
            includeUnavailable: Boolean(rule.includeUnavailable),
          });
          if (
            (outcome.status === 'SYNCED' || outcome.status === 'DEGRADED') &&
            outcome.selectedCandidate
          ) {
            const destTrack = outcome.selectedCandidate.track;
            const destId = destTrack.trackId;
            if (existingDestIds.has(destId)) {
              alreadyPresentCount++;
              originTracksEligibleForRemoval.push(track);
              if (isCopyingBackToRuleSource) {
                matchedBackToSourcePairs.push({
                  destTrack,
                  originTrack: track,
                  score: outcome.selectedCandidate.score,
                  reason: `[B→A] 差异对比转存至源歌单 · ${outcome.reason}`,
                });
              }
            } else if (!seenDest.has(destId)) {
              seenDest.add(destId);
              toAddDestIds.push(destId);
              originTracksEligibleForRemoval.push(track);
              if (isCopyingBackToRuleSource) {
                matchedBackToSourcePairs.push({
                  destTrack,
                  originTrack: track,
                  score: outcome.selectedCandidate.score,
                  reason: `[B→A] 差异对比转存至源歌单 · ${outcome.reason}`,
                });
              }
            }
          } else {
            notFoundCount++;
            notFoundTitles.push(`${track.title} - ${track.artists[0] ?? ''}`);
          }
        } catch (err) {
          if (err instanceof RateLimitError) {
            break;
          }
          notFoundCount++;
          notFoundTitles.push(`${track.title} - ${track.artists[0] ?? ''}`);
        }
      }
    }

    let copiedCount = 0;
    for (let i = 0; i < toAddDestIds.length; i += 50) {
      const chunk = toAddDestIds.slice(i, i + 50);
      await destAdapter.addTracks(destAccount, options.destPlaylistId, chunk);
      copiedCount += chunk.length;
    }

    // If copied from TARGET back to the rule's own SOURCE playlist, persist confirmed mappings
    if (isCopyingBackToRuleSource && matchedBackToSourcePairs.length > 0) {
      const ts = Date.now();
      for (const pair of matchedBackToSourcePairs) {
        const aKey = this.upsertTrackCache(pair.destTrack);
        const bKey = this.upsertTrackCache(pair.originTrack);
        this.ctx.db
          .insert(syncTrackMappings)
          .values({
            id: crypto.randomUUID(),
            ruleId: rule.id,
            sourceTrackKey: aKey,
            targetTrackKey: bKey,
            direction: 'FORWARD',
            status: 'SYNCED',
            matchScore: pair.score,
            matchReason: pair.reason,
            retryCount: 0,
            nextRetryAt: null,
            lastSyncedAt: ts,
          })
          .onConflictDoUpdate({
            target: [syncTrackMappings.ruleId, syncTrackMappings.sourceTrackKey],
            set: {
              targetTrackKey: bKey,
              direction: 'FORWARD',
              status: 'SYNCED',
              matchScore: pair.score,
              matchReason: pair.reason,
              retryCount: 0,
              nextRetryAt: null,
              lastSyncedAt: ts,
            },
          })
          .run();
      }
      const live = this.getLiveRuleCounts(rule.id);
      if (live) {
        this.setLiveRuleCounts(rule.id, existingDestTracks.length + copiedCount, live.targetCount);
      }

      // Refresh this rule's SOURCE snapshot so scheduled polling doesn't trigger a redundant sync
      // for tracks we just copied back from TARGET and already recorded as SYNCED!
      const updatedSourceIds = [
        ...existingDestTracks.map((t) => t.trackId),
        ...toAddDestIds,
      ];
      const updatedSourceFp = computeTrackListFingerprint(updatedSourceIds);
      this.ctx.db
        .insert(playlistSnapshots)
        .values({
          id: crypto.randomUUID(),
          ruleId: rule.id,
          side: 'SOURCE',
          fingerprint: updatedSourceFp,
          trackIdsJson: JSON.stringify(updatedSourceIds),
          capturedAt: ts,
        })
        .onConflictDoUpdate({
          target: [playlistSnapshots.ruleId, playlistSnapshots.side],
          set: {
            fingerprint: updatedSourceFp,
            trackIdsJson: JSON.stringify(updatedSourceIds),
            capturedAt: ts,
          },
        })
        .run();
    }

    let removedFromOriginCount = 0;
    if (options.removeAfterCopy && originTracksEligibleForRemoval.length > 0) {
      const ruleSourceSpecs = options.sourceSide === 'SOURCE' ? getRuleSourceSpecs(rule) : [];
      if (options.sourceSide === 'SOURCE' && ruleSourceSpecs.length > 1) {
        const removedKeys = new Set<string>();
        for (const spec of ruleSourceSpecs) {
          const exists = this.ctx.db
            .select({ id: platformAccounts.id })
            .from(platformAccounts)
            .where(eq(platformAccounts.id, spec.accountId))
            .get();
          if (!exists) continue;
          const srcAccount = this.loadAccountContext(spec.accountId);
          const candidateForPlatform = originTracksEligibleForRemoval.filter(
            (t) => t.platform === srcAccount.platform,
          );
          if (candidateForPlatform.length === 0) continue;
          const srcAdapter = this.adapters.get(srcAccount.platform);
          const srcTracks = await srcAdapter.getPlaylistTracks(srcAccount, spec.playlistId);
          const srcTrackIdSet = new Set(srcTracks.map((t) => t.trackId));
          const idsToRemove = [
            ...new Set(
              candidateForPlatform
                .map((t) => t.trackId)
                .filter((id) => srcTrackIdSet.has(id)),
            ),
          ];
          if (idsToRemove.length === 0) continue;
          if (isPublicOnlyReadOnlyAccount(srcAccount)) {
            throw new Error(
              `已转存至目标歌单，但原${formatPlatformDisplayName(srcAccount.platform)}账号为公开只读模式无法移除原曲`,
            );
          }
          if (typeof srcAdapter.removeTracks === 'function') {
            await srcAdapter.removeTracks(srcAccount, spec.playlistId, idsToRemove);
            for (const id of idsToRemove) {
              removedKeys.add(`${srcAccount.platform}:${id}`);
            }
          }
        }
        removedFromOriginCount = removedKeys.size;
      } else {
        if (isPublicOnlyReadOnlyAccount(originAccount)) {
          throw new Error(
            `已转存至目标歌单，但原${formatPlatformDisplayName(originAccount.platform)}账号为公开只读模式无法移除原曲`,
          );
        }
        if (typeof originAdapter.removeTracks === 'function') {
          const uniqueRem = [...new Set(originTracksEligibleForRemoval.map((t) => t.trackId))];
          await originAdapter.removeTracks(originAccount, originPlaylistId, uniqueRem);
          removedFromOriginCount = uniqueRem.length;
        }
      }
    }

    const parts = [`已转存 ${copiedCount} 首到指定歌单`];
    if (alreadyPresentCount > 0) parts.push(`${alreadyPresentCount} 首已存在跳过`);
    if (notFoundCount > 0) {
      const sample = notFoundTitles.slice(0, 5).join('、');
      parts.push(
        `${notFoundCount} 首跨平台未找到${sample ? `（如：${sample}${notFoundTitles.length > 5 ? ' 等' : ''}）` : ''}`,
      );
    }
    if (removedFromOriginCount > 0) parts.push(`并从原歌单移除了 ${removedFromOriginCount} 首`);

    return {
      copiedCount,
      alreadyPresentCount,
      notFoundCount,
      removedFromOriginCount,
      message: parts.join('，'),
    };
  }

  async retryRuleNotFoundTracks(
    ruleId: string,
    options: { triggerLibraryScan?: boolean } = {},
  ): Promise<RuleRetryNotFoundResultDto> {
    const rule = this.ctx.db.select().from(syncRules).where(eq(syncRules.id, ruleId)).get();
    if (!rule) {
      throw new Error(`同步规则不存在: ${ruleId}`);
    }

    if (this.isRuleRunning(rule.id)) {
      const err = new Error('该规则正在同步中，请等待当前任务结束后再重试缺曲') as Error & {
        statusCode?: number;
      };
      err.statusCode = 409;
      throw err;
    }

    const targetAccount = this.loadAccountContext(rule.targetAccountId);
    const targetAdapter = this.adapters.get(targetAccount.platform);
    const shouldScan = options.triggerLibraryScan ?? isLocalMediaPlatform(targetAccount.platform);

    let scannedLibrary = false;
    let scanMessage: string | undefined;

    if (shouldScan && typeof targetAdapter.triggerLibraryScan === 'function') {
      try {
        const scanRes = await targetAdapter.triggerLibraryScan(targetAccount);
        scannedLibrary = scanRes.triggered;
        scanMessage = scanRes.message;
      } catch (err) {
        scannedLibrary = false;
        scanMessage = `媒体库扫描触发失败：${err instanceof Error ? err.message : String(err)}`;
      }
    }

    const notFoundRows = this.ctx.db
      .select({ id: syncTrackMappings.id })
      .from(syncTrackMappings)
      .where(and(eq(syncTrackMappings.ruleId, rule.id), eq(syncTrackMappings.status, 'NOT_FOUND')))
      .all();

    const clearedCooldownCount = notFoundRows.length;
    if (clearedCooldownCount > 0) {
      this.ctx.db
        .update(syncTrackMappings)
        .set({ nextRetryAt: null })
        .where(
          and(eq(syncTrackMappings.ruleId, rule.id), eq(syncTrackMappings.status, 'NOT_FOUND')),
        )
        .run();
    }

    const run = await this.runSyncRule(rule.id, { force: true });

    const parts: string[] = [];
    if (scannedLibrary) {
      parts.push(scanMessage || '已触发媒体库扫描');
    } else if (scanMessage) {
      parts.push(scanMessage);
    }
    parts.push(`已重置 ${clearedCooldownCount} 首缺曲冷却期`);
    parts.push(`补全入库 ${run.addedCount} 首`);
    if (run.notFoundCount > 0) {
      parts.push(`仍有 ${run.notFoundCount} 首未找到`);
    }

    return {
      ruleId: rule.id,
      ruleName: rule.name,
      scannedLibrary,
      scanMessage,
      clearedCooldownCount,
      run,
      message: parts.join('，'),
    };
  }

  async retryAccountNotFoundTracks(
    accountId: string,
    options: { triggerLibraryScan?: boolean } = {},
  ): Promise<AccountRetryNotFoundResultDto> {
    const account = this.loadAccountContext(accountId);
    const adapter = this.adapters.get(account.platform);
    const shouldScan = options.triggerLibraryScan ?? isLocalMediaPlatform(account.platform);

    const targetRules = this.ctx.db
      .select()
      .from(syncRules)
      .where(and(eq(syncRules.targetAccountId, accountId), eq(syncRules.enabled, true)))
      .all();

    const rulesWithNotFound: Array<typeof syncRules.$inferSelect> = [];
    for (const r of targetRules) {
      const hasNotFound = this.ctx.db
        .select({ id: syncTrackMappings.id })
        .from(syncTrackMappings)
        .where(and(eq(syncTrackMappings.ruleId, r.id), eq(syncTrackMappings.status, 'NOT_FOUND')))
        .get();
      if (hasNotFound) {
        rulesWithNotFound.push(r);
      }
    }

    const runnableRules = rulesWithNotFound.filter((r) => !this.isRuleRunning(r.id));
    const skippedRunningRules = rulesWithNotFound.filter((r) => this.isRuleRunning(r.id));

    let scannedLibrary = false;
    let scanMessage: string | undefined;

    if (
      runnableRules.length > 0 &&
      shouldScan &&
      typeof adapter.triggerLibraryScan === 'function'
    ) {
      try {
        const scanRes = await adapter.triggerLibraryScan(account);
        scannedLibrary = scanRes.triggered;
        scanMessage = scanRes.message;
      } catch (err) {
        scannedLibrary = false;
        scanMessage = `媒体库扫描触发失败：${err instanceof Error ? err.message : String(err)}`;
      }
    }

    let totalAdded = 0;
    const results: AccountRetryNotFoundResultDto['results'] = [];

    for (const r of skippedRunningRules) {
      results.push({
        ruleId: r.id,
        ruleName: r.name,
        status: 'PARTIAL',
        addedCount: 0,
        notFoundCount: 0,
        error: '该规则正在同步中，已跳过本次缺曲重试',
      });
    }

    for (const r of runnableRules) {
      if (this.isRuleRunning(r.id)) {
        results.push({
          ruleId: r.id,
          ruleName: r.name,
          status: 'PARTIAL',
          addedCount: 0,
          notFoundCount: 0,
          error: '该规则正在同步中，已跳过本次缺曲重试',
        });
        continue;
      }

      this.ctx.db
        .update(syncTrackMappings)
        .set({ nextRetryAt: null })
        .where(and(eq(syncTrackMappings.ruleId, r.id), eq(syncTrackMappings.status, 'NOT_FOUND')))
        .run();

      try {
        const run = await this.runSyncRule(r.id, { force: true });
        totalAdded += run.addedCount;
        results.push({
          ruleId: r.id,
          ruleName: r.name,
          status: run.status,
          addedCount: run.addedCount,
          notFoundCount: run.notFoundCount,
          error: run.errorMessage ?? undefined,
        });
      } catch (err) {
        results.push({
          ruleId: r.id,
          ruleName: r.name,
          status: 'FAILED',
          addedCount: 0,
          notFoundCount: 0,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const parts: string[] = [];
    if (scannedLibrary) {
      parts.push(scanMessage || '已触发媒体库扫描');
    } else if (scanMessage) {
      parts.push(scanMessage);
    }
    if (rulesWithNotFound.length === 0) {
      parts.push('当前没有包含缺失曲目的已启用同步规则');
    } else if (runnableRules.length === 0) {
      parts.push(`所有 ${skippedRunningRules.length} 条含缺曲规则均正在同步中，已跳过本次重试`);
    } else {
      parts.push(`已重跑 ${runnableRules.length} 条含缺曲规则，共补全 ${totalAdded} 首`);
      if (skippedRunningRules.length > 0) {
        parts.push(`跳过 ${skippedRunningRules.length} 条正在同步的规则`);
      }
    }

    return {
      accountId: account.id,
      platform: account.platform,
      scannedLibrary,
      scanMessage,
      rulesTriggered: runnableRules.length,
      totalAdded,
      results,
      message: parts.join('，'),
    };
  }
}
