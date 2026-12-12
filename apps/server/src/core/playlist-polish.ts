import crypto from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import type {
  CanonicalTrack,
  Platform,
  PlaylistPolishDuplicateGroupDto,
  PlaylistPolishPreviewDto,
  PlaylistPolishSortBy,
  PlaylistPolishTrackItemDto,
  TrackVersionType,
  VersionUpgradeFindingDto,
  VersionUpgradeKind,
  VersionUpgradeScanResultDto,
} from '@tunesync/shared';
import type { AdapterRegistry } from '../adapters/index.js';
import { playlistUpgradeRuns, trackCatalogCache, type DbContext } from '../db/index.js';
import {
  classifyTrackByRules,
  cleanTrackTitle,
  normalizeComparable,
  toSimplifiedChinese,
} from './classifier/rules.js';
import {
  artistSimilarity,
  detectArtistKnockoffPair,
  findMissingDuetArtists,
} from './matcher.js';
import type { SyncService } from './sync-engine.js';
import { getCurrentUser, getCurrentUserId, runWithUserContext } from './user-context.js';

export class PlaylistPolishError extends Error {
  constructor(
    message: string,
    public readonly statusCode = 400,
  ) {
    super(message);
    this.name = 'PlaylistPolishError';
  }
}

const COMPILATION_ALBUM_RE =
  /(精选|精選|合辑|合輯|新歌\s*\+\s*精选|新歌\s*\+\s*精選|金曲|珍藏|全记录|全記錄|大集合|畅销|暢銷|典藏|greatest\s+hits|best\s+of|the\s+very\s+best|anthology|the\s+essential|essential\s+collection|compilation|ultimate\s+collection|various\s+artists|now\s+that'?s\s+what\s+i\s+call|hits\s+collection|top\s+hits|singles\s+collection)/i;

const REMASTER_OR_HIRES_RE =
  /(remaster(?:ed)?|hi-?res|lossless|dolby\s+atmos|spatial\s+audio|24-?bit|deluxe\s+edition|anniversary\s+edition|重制版|重製版|母带|母帶|典藏版|纪念版|紀念版)/i;

export function isCompilationAlbumName(album: string | undefined | null): boolean {
  const raw = (album ?? '').trim();
  if (!raw) return false;
  return COMPILATION_ALBUM_RE.test(raw);
}

export function isRemasterOrHiResTrack(track: CanonicalTrack): boolean {
  const hay = `${track.title} ${track.album ?? ''}`;
  return REMASTER_OR_HIRES_RE.test(hay);
}

function normalizeTrackDedupeKey(track: CanonicalTrack, versionType: TrackVersionType): string {
  const cleanTitle = normalizeComparable(toSimplifiedChinese(cleanTrackTitle(track.title)));
  const artists = (track.artists ?? [])
    .map((a) => normalizeComparable(toSimplifiedChinese(a)))
    .filter(Boolean)
    .sort()
    .join('|');
  // Treat LIVE and STUDIO as distinct versions so a user intentionally keeping both is not falsely flagged
  const versionBucket =
    versionType === 'LIVE' || versionType === 'REMIX' || versionType === 'INSTRUMENTAL' || versionType === 'ACOUSTIC'
      ? versionType
      : 'MAIN';
  return `${cleanTitle}::${artists}::${versionBucket}`;
}

function extractReleaseDateFromTrack(track: CanonicalTrack, cachedAlbumDate?: string | null): string | null {
  if (cachedAlbumDate && /^\d{4}/.test(cachedAlbumDate)) return cachedAlbumDate;
  const extra = track as Record<string, unknown>;
  if (typeof extra.releaseYear === 'number' && extra.releaseYear >= 1900 && extra.releaseYear <= 2100) {
    return `${extra.releaseYear}-01-01`;
  }
  const candidates = [extra.releaseDate, extra.release_date, extra.publishTime];
  for (const c of candidates) {
    if (typeof c === 'string' && /^\d{4}-\d{2}-\d{2}/.test(c)) {
      return c.slice(0, 10);
    }
    if (typeof c === 'string' && /^\d{4}$/.test(c)) {
      return `${c}-01-01`;
    }
    if (typeof c === 'number' && c > 946_684_800_000) {
      return new Date(c).toISOString().slice(0, 10);
    }
  }
  return null;
}

function comparePolishItems(
  a: PlaylistPolishTrackItemDto,
  b: PlaylistPolishTrackItemDto,
  sortBy: PlaylistPolishSortBy,
): number {
  if (sortBy === 'release_date_desc' || sortBy === 'release_date_asc') {
    const da = a.releaseDate ?? '';
    const db = b.releaseDate ?? '';
    if (da && db && da !== db) {
      return sortBy === 'release_date_desc' ? db.localeCompare(da) : da.localeCompare(db);
    }
    if (da && !db) return -1;
    if (!da && db) return 1;
    return a.index - b.index;
  }
  if (sortBy === 'artist_asc') {
    const aa = (a.artists[0] ?? '').toLowerCase();
    const ab = (b.artists[0] ?? '').toLowerCase();
    const cmp = aa.localeCompare(ab, 'zh-Hans-CN');
    if (cmp !== 0) return cmp;
    return a.title.localeCompare(b.title, 'zh-Hans-CN');
  }
  if (sortBy === 'title_asc') {
    const cmp = a.title.localeCompare(b.title, 'zh-Hans-CN');
    if (cmp !== 0) return cmp;
    return (a.artists[0] ?? '').localeCompare(b.artists[0] ?? '', 'zh-Hans-CN');
  }
  if (sortBy === 'duration_asc') {
    const da = a.durationMs ?? Number.MAX_SAFE_INTEGER;
    const db = b.durationMs ?? Number.MAX_SAFE_INTEGER;
    if (da !== db) return da - db;
    return a.index - b.index;
  }
  return a.index - b.index;
}

function isReadOnlyAccount(platform: Platform, authMode: string): boolean {
  if (platform === 'bilibili' || platform === 'youtube') return true;
  if (authMode === 'public_only') return true;
  return false;
}

export class PlaylistPolishService {
  constructor(
    private readonly ctx: DbContext,
    private readonly adapters: AdapterRegistry,
    private readonly syncService: SyncService,
  ) {
    // Mark any leftover RUNNING upgrade scans from a previous server instance as FAILED
    try {
      this.ctx.db
        .update(playlistUpgradeRuns)
        .set({
          status: 'FAILED',
          errorMessage: '服务已重启，后台巡检已中断',
          progressMessage: null,
          finishedAt: Date.now(),
        })
        .where(eq(playlistUpgradeRuns.status, 'RUNNING'))
        .run();
    } catch {
      // ignore if table not ready
    }
  }

  private mapUpgradeRunRow(
    row: typeof playlistUpgradeRuns.$inferSelect,
  ): VersionUpgradeScanResultDto {
    let findings: VersionUpgradeFindingDto[] = [];
    try {
      const parsed = JSON.parse(row.findingsJson) as VersionUpgradeFindingDto[];
      if (Array.isArray(parsed)) findings = parsed;
    } catch {
      findings = [];
    }
    return {
      id: row.id,
      trigger: row.trigger === 'SCHEDULED' ? 'SCHEDULED' : 'MANUAL',
      status:
        row.status === 'RUNNING' || row.status === 'FAILED' ? row.status : 'COMPLETED',
      progressMessage: row.progressMessage ?? null,
      errorMessage: row.errorMessage ?? null,
      accountId: row.accountId,
      platform: row.platform as Platform,
      accountName: row.accountName,
      playlistId: row.playlistId,
      playlistName: row.playlistName,
      scannedCount: row.scannedCount,
      totalTracks: row.totalTracks,
      findings,
      scannedAt: row.scannedAt,
      finishedAt: row.finishedAt ?? null,
    };
  }

  listUpgradeRuns(limit = 20): VersionUpgradeScanResultDto[] {
    const safeLimit = Math.max(1, Math.min(50, limit));
    const rows = this.ctx.db
      .select()
      .from(playlistUpgradeRuns)
      .where(eq(playlistUpgradeRuns.userId, getCurrentUserId()))
      .orderBy(desc(playlistUpgradeRuns.scannedAt))
      .limit(safeLimit)
      .all();
    return rows.map((r) => this.mapUpgradeRunRow(r));
  }

  deleteUpgradeRun(id: string): boolean {
    const res = this.ctx.db
      .delete(playlistUpgradeRuns)
      .where(and(eq(playlistUpgradeRuns.id, id), eq(playlistUpgradeRuns.userId, getCurrentUserId())))
      .run();
    return res.changes > 0;
  }

  countDuplicatesInTracks(rawTracks: CanonicalTrack[]): number {
    const buckets = new Map<string, number>();
    let dupes = 0;
    for (const t of rawTracks) {
      const vt = classifyTrackByRules(t).versionType;
      const key = normalizeTrackDedupeKey(t, vt);
      const count = buckets.get(key) ?? 0;
      if (count >= 1) dupes++;
      buckets.set(key, count + 1);
    }
    return dupes;
  }

  async previewPlaylistPolish(params: {
    accountId: string;
    playlistId: string;
    playlistName?: string;
    sortBy?: PlaylistPolishSortBy;
  }): Promise<PlaylistPolishPreviewDto> {
    const account = this.syncService.loadAccountContext(params.accountId);
    const adapter = this.adapters.get(account.platform);
    const sortBy: PlaylistPolishSortBy = params.sortBy ?? 'artist_asc';
    const rawTracks = await adapter.getPlaylistTracks(account, params.playlistId);

    const cacheKeys = rawTracks.map((t) => `${account.platform}:${t.trackId}`);
    const cachedMap = new Map<string, typeof trackCatalogCache.$inferSelect>();
    if (cacheKeys.length > 0) {
      for (let i = 0; i < cacheKeys.length; i += 200) {
        const chunk = cacheKeys.slice(i, i + 200);
        const rows = this.ctx.db
          .select()
          .from(trackCatalogCache)
          .where(inArray(trackCatalogCache.cacheKey, chunk))
          .all();
        for (const r of rows) cachedMap.set(r.cacheKey, r);
      }
    }

    const items: PlaylistPolishTrackItemDto[] = rawTracks.map((t, index) => {
      const cached = cachedMap.get(`${account.platform}:${t.trackId}`);
      const versionType = (cached?.versionType as TrackVersionType | undefined) ?? classifyTrackByRules(t).versionType;
      const releaseDate = extractReleaseDateFromTrack(t, null);
      return {
        index,
        trackId: t.trackId,
        title: t.title,
        artists: t.artists,
        album: t.album ?? '',
        durationMs: t.durationMs,
        releaseDate,
        versionType,
        isCompilationAlbum: isCompilationAlbumName(t.album),
        duplicateGroupKey: null,
        isDuplicateOccurrence: false,
      };
    });

    // Group duplicates by normalized (title, artists, versionBucket)
    const buckets = new Map<string, PlaylistPolishTrackItemDto[]>();
    for (let i = 0; i < items.length; i++) {
      const key = normalizeTrackDedupeKey(rawTracks[i]!, items[i]!.versionType);
      const list = buckets.get(key) ?? [];
      list.push(items[i]!);
      buckets.set(key, list);
    }

    const duplicateGroups: PlaylistPolishDuplicateGroupDto[] = [];
    let duplicateCount = 0;

    for (const [key, group] of buckets.entries()) {
      if (group.length < 2) continue;
      // Pick the best occurrence to keep: prefer STUDIO, non-compilation, earliest index
      const ranked = [...group].sort((a, b) => {
        const scoreA =
          (a.versionType === 'STUDIO' ? 4 : 0) +
          (!a.isCompilationAlbum ? 2 : 0) +
          (a.album ? 1 : 0);
        const scoreB =
          (b.versionType === 'STUDIO' ? 4 : 0) +
          (!b.isCompilationAlbum ? 2 : 0) +
          (b.album ? 1 : 0);
        if (scoreB !== scoreA) return scoreB - scoreA;
        return a.index - b.index;
      });
      const keeper = ranked[0]!;
      const dupes = ranked.slice(1);
      keeper.duplicateGroupKey = key;
      for (const d of dupes) {
        d.duplicateGroupKey = key;
        d.isDuplicateOccurrence = true;
      }
      duplicateCount += dupes.length;
      duplicateGroups.push({
        key,
        title: keeper.title,
        artists: keeper.artists,
        keepTrackId: keeper.trackId,
        duplicateTrackIds: dupes.map((d) => d.trackId),
        occurrences: group,
      });
    }

    const proposedOrder = [...items].sort((a, b) => comparePolishItems(a, b, sortBy));
    const orderChanged = proposedOrder.some((item, idx) => item.trackId !== items[idx]?.trackId);
    const canModify = !isReadOnlyAccount(account.platform, account.authMode);

    return {
      accountId: account.id,
      platform: account.platform,
      accountName: account.displayName,
      playlistId: params.playlistId,
      playlistName: params.playlistName?.trim() || params.playlistId,
      sortBy,
      totalTracks: items.length,
      duplicateCount,
      duplicateGroups,
      tracks: items,
      proposedOrder,
      orderChanged,
      canModify,
    };
  }

  async applyDeduplicate(params: {
    accountId: string;
    playlistId: string;
    removals: Array<{ keepTrackId: string; duplicateTrackIds: string[] }>;
  }): Promise<{ removedCount: number; restoredCount: number }> {
    const account = this.syncService.loadAccountContext(params.accountId);
    if (isReadOnlyAccount(account.platform, account.authMode)) {
      throw new PlaylistPolishError(`账号「${account.displayName}」为只读模式，无法修改歌单`, 403);
    }
    const adapter = this.adapters.get(account.platform);
    if (!adapter.removeTracks) {
      throw new PlaylistPolishError(`平台 ${account.platform} 暂不支持移除歌单曲目`, 400);
    }

    const distinctRemoveIds = new Set<string>();
    const exactSameIdToReadd = new Set<string>();

    for (const item of params.removals) {
      for (const dupId of item.duplicateTrackIds) {
        if (!dupId) continue;
        distinctRemoveIds.add(dupId);
        if (dupId === item.keepTrackId) {
          // Removing an identical trackId often removes all occurrences on streaming APIs; re-add 1 copy after removal
          exactSameIdToReadd.add(item.keepTrackId);
        }
      }
    }

    if (distinctRemoveIds.size === 0) {
      return { removedCount: 0, restoredCount: 0 };
    }

    const idsToRemove = Array.from(distinctRemoveIds);
    await adapter.removeTracks(account, params.playlistId, idsToRemove);

    let restoredCount = 0;
    if (exactSameIdToReadd.size > 0) {
      const readdIds = Array.from(exactSameIdToReadd);
      await adapter.addTracks(account, params.playlistId, readdIds);
      restoredCount = readdIds.length;
    }

    return {
      removedCount: params.removals.reduce((sum, r) => sum + r.duplicateTrackIds.length, 0),
      restoredCount,
    };
  }

  async applySort(params: {
    accountId: string;
    playlistId: string;
    orderedTrackIds: string[];
  }): Promise<{ reorderedCount: number }> {
    const account = this.syncService.loadAccountContext(params.accountId);
    if (isReadOnlyAccount(account.platform, account.authMode)) {
      throw new PlaylistPolishError(`账号「${account.displayName}」为只读模式，无法重排歌单`, 403);
    }
    const adapter = this.adapters.get(account.platform);
    if (!adapter.removeTracks) {
      throw new PlaylistPolishError(`平台 ${account.platform} 暂不支持重排歌单`, 400);
    }
    const currentTracks = await adapter.getPlaylistTracks(account, params.playlistId);

    if (params.orderedTrackIds.length !== currentTracks.length) {
      throw new PlaylistPolishError(
        `歌单曲目数已变化（当前 ${currentTracks.length} 首，提交 ${params.orderedTrackIds.length} 首），请刷新预览后重试`,
        409,
      );
    }

    const currentFreq = new Map<string, number>();
    for (const t of currentTracks) {
      currentFreq.set(t.trackId, (currentFreq.get(t.trackId) ?? 0) + 1);
    }
    const targetFreq = new Map<string, number>();
    for (const id of params.orderedTrackIds) {
      targetFreq.set(id, (targetFreq.get(id) ?? 0) + 1);
    }
    if (currentFreq.size !== targetFreq.size) {
      throw new PlaylistPolishError('歌单曲目集合与预览不一致，请刷新预览后重试', 409);
    }
    for (const [id, count] of currentFreq.entries()) {
      if (targetFreq.get(id) !== count) {
        throw new PlaylistPolishError('歌单曲目集合与预览不一致，请刷新预览后重试', 409);
      }
    }

    const alreadyOrdered = currentTracks.every((t, idx) => t.trackId === params.orderedTrackIds[idx]);
    if (alreadyOrdered) {
      return { reorderedCount: 0 };
    }

    const uniqueCurrentIds = Array.from(currentFreq.keys());
    await adapter.removeTracks(account, params.playlistId, uniqueCurrentIds);
    try {
      await adapter.addTracks(account, params.playlistId, params.orderedTrackIds);
    } catch (err) {
      // Attempt best-effort rollback to original order if add fails
      try {
        await adapter.addTracks(
          account,
          params.playlistId,
          currentTracks.map((t) => t.trackId),
        );
      } catch {
        // ignore rollback error
      }
      throw new PlaylistPolishError(
        `写入排序失败：${err instanceof Error ? err.message : String(err)}`,
        502,
      );
    }

    return { reorderedCount: params.orderedTrackIds.length };
  }

  startBackgroundUpgradeScan(params: {
    accountId: string;
    playlistId: string;
    playlistName?: string;
    kinds?: VersionUpgradeKind[];
    maxTracks?: number;
    trigger?: 'MANUAL' | 'SCHEDULED';
  }): VersionUpgradeScanResultDto {
    const account = this.syncService.loadAccountContext(params.accountId);
    const runId = `upgrun_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const user = getCurrentUser();
    const playlistName = params.playlistName?.trim() || params.playlistId;

    this.ctx.db
      .insert(playlistUpgradeRuns)
      .values({
        id: runId,
        userId: user.id,
        trigger: params.trigger ?? 'MANUAL',
        status: 'RUNNING',
        progressMessage: '正在读取歌单曲目...',
        errorMessage: null,
        accountId: account.id,
        platform: account.platform,
        accountName: account.displayName,
        playlistId: params.playlistId,
        playlistName,
        scannedCount: 0,
        totalTracks: 0,
        findingCount: 0,
        findingsJson: '[]',
        scannedAt: now,
        finishedAt: null,
      })
      .run();

    void Promise.resolve().then(() =>
      runWithUserContext(user, async () => {
        try {
          await this.executeUpgradeScanIntoRun(runId, { ...params, playlistName });
        } catch (err) {
          this.ctx.db
            .update(playlistUpgradeRuns)
            .set({
              status: 'FAILED',
              errorMessage: err instanceof Error ? err.message : String(err),
              progressMessage: null,
              finishedAt: Date.now(),
            })
            .where(eq(playlistUpgradeRuns.id, runId))
            .run();
        }
      }),
    );

    const row = this.ctx.db
      .select()
      .from(playlistUpgradeRuns)
      .where(eq(playlistUpgradeRuns.id, runId))
      .get()!;
    return this.mapUpgradeRunRow(row);
  }

  async scanVersionUpgrades(params: {
    accountId: string;
    playlistId: string;
    playlistName?: string;
    kinds?: VersionUpgradeKind[];
    maxTracks?: number;
    trigger?: 'MANUAL' | 'SCHEDULED';
  }): Promise<VersionUpgradeScanResultDto> {
    const account = this.syncService.loadAccountContext(params.accountId);
    const runId = `upgrun_${crypto.randomBytes(6).toString('hex')}`;
    const now = Date.now();
    const playlistName = params.playlistName?.trim() || params.playlistId;

    this.ctx.db
      .insert(playlistUpgradeRuns)
      .values({
        id: runId,
        userId: getCurrentUserId(),
        trigger: params.trigger ?? 'MANUAL',
        status: 'RUNNING',
        progressMessage: '正在读取歌单曲目...',
        errorMessage: null,
        accountId: account.id,
        platform: account.platform,
        accountName: account.displayName,
        playlistId: params.playlistId,
        playlistName,
        scannedCount: 0,
        totalTracks: 0,
        findingCount: 0,
        findingsJson: '[]',
        scannedAt: now,
        finishedAt: null,
      })
      .run();

    try {
      return await this.executeUpgradeScanIntoRun(runId, { ...params, playlistName });
    } catch (err) {
      this.ctx.db
        .update(playlistUpgradeRuns)
        .set({
          status: 'FAILED',
          errorMessage: err instanceof Error ? err.message : String(err),
          progressMessage: null,
          finishedAt: Date.now(),
        })
        .where(eq(playlistUpgradeRuns.id, runId))
        .run();
      throw err;
    }
  }

  private async executeUpgradeScanIntoRun(
    runId: string,
    params: {
      accountId: string;
      playlistId: string;
      playlistName: string;
      kinds?: VersionUpgradeKind[];
      maxTracks?: number;
    },
  ): Promise<VersionUpgradeScanResultDto> {
    const account = this.syncService.loadAccountContext(params.accountId);
    const adapter = this.adapters.get(account.platform);
    const allTracks = await adapter.getPlaylistTracks(account, params.playlistId);
    // maxTracks === 0 scans the entire playlist
    const rawMax = params.maxTracks ?? 100;
    const subset = rawMax <= 0 ? allTracks : allTracks.slice(0, Math.min(2000, Math.max(10, rawMax)));
    const enabledKinds = new Set<VersionUpgradeKind>(
      params.kinds && params.kinds.length > 0
        ? params.kinds
        : ['COMPILATION_TO_ALBUM', 'LIVE_TO_STUDIO', 'REMASTER_OR_HIRES'],
    );

    this.ctx.db
      .update(playlistUpgradeRuns)
      .set({
        totalTracks: allTracks.length,
        progressMessage: `已加载 ${allTracks.length} 首，开始巡检前 ${subset.length} 首...`,
      })
      .where(eq(playlistUpgradeRuns.id, runId))
      .run();

    const findings: VersionUpgradeFindingDto[] = [];

    for (let idx = 0; idx < subset.length; idx++) {
      const track = subset[idx]!;
      if (idx > 0 && idx % 5 === 0) {
        this.ctx.db
          .update(playlistUpgradeRuns)
          .set({
            scannedCount: idx,
            findingCount: findings.length,
            progressMessage: `正在巡检 ${idx} / ${subset.length} 首（已发现 ${findings.length} 首可升级）`,
          })
          .where(eq(playlistUpgradeRuns.id, runId))
          .run();
      }

      const cls = classifyTrackByRules(track);
      const isCompilation = isCompilationAlbumName(track.album);
      const isLive = cls.versionType === 'LIVE';
      const isAlreadyRemaster = isRemasterOrHiResTrack(track);

      const wantsCompilationUpgrade = enabledKinds.has('COMPILATION_TO_ALBUM') && isCompilation && cls.versionType === 'STUDIO';
      const wantsLiveUpgrade = enabledKinds.has('LIVE_TO_STUDIO') && isLive;
      const wantsRemasterUpgrade =
        enabledKinds.has('REMASTER_OR_HIRES') && cls.versionType === 'STUDIO' && !isAlreadyRemaster;

      if (!wantsCompilationUpgrade && !wantsLiveUpgrade && !wantsRemasterUpgrade) {
        continue;
      }

      const cleanTitle = cleanTrackTitle(track.title);
      if (!cleanTitle) continue;

      let candidates: CanonicalTrack[] = [];
      try {
        candidates = await adapter.searchTracks(account, {
          title: cleanTitle,
          artists: track.artists,
          limit: 10,
        });
      } catch {
        continue;
      }

      const normSourceTitle = normalizeComparable(toSimplifiedChinese(cleanTitle));
      let bestFinding: VersionUpgradeFindingDto | null = null;

      for (const cand of candidates) {
        if (cand.trackId === track.trackId) continue;
        const candCls = classifyTrackByRules(cand);
        if (candCls.versionType !== 'STUDIO') continue;

        const normCandTitle = normalizeComparable(toSimplifiedChinese(cleanTrackTitle(cand.title)));
        if (!normCandTitle || normCandTitle !== normSourceTitle) continue;

        if (detectArtistKnockoffPair(track.artists, cand.artists).isKnockoff) continue;
        if (findMissingDuetArtists(track, cand).length > 0) continue;
        if (findMissingDuetArtists(cand, track).length > 0) continue;
        if (artistSimilarity(track.artists, cand.artists) < 0.85) continue;

        if (track.durationMs && cand.durationMs) {
          const diffMs = Math.abs(track.durationMs - cand.durationMs);
          // Live versions can vary slightly more in length; studio->studio/remaster must be tight
          const maxDiffMs = isLive ? 45_000 : 12_000;
          if (diffMs > maxDiffMs) continue;
        }

        const candIsCompilation = isCompilationAlbumName(cand.album);
        const candIsRemaster = isRemasterOrHiResTrack(cand);

        let kind: VersionUpgradeKind | null = null;
        let score = 0;
        let reason = '';

        if (wantsLiveUpgrade && !candIsCompilation) {
          kind = 'LIVE_TO_STUDIO';
          score = 0.93;
          reason = `当前为现场版，找到同歌手录音室原版（${cand.album || cand.title}）`;
        } else if (wantsCompilationUpgrade && !candIsCompilation && cand.album) {
          kind = 'COMPILATION_TO_ALBUM';
          score = 0.92;
          reason = `当前来自合辑「${track.album}」，找到原版专辑「${cand.album}」`;
        } else if (wantsRemasterUpgrade && candIsRemaster && !candIsCompilation) {
          kind = 'REMASTER_OR_HIRES';
          score = 0.9;
          reason = `发现官方重制 / 高解析版本「${cand.title}」（${cand.album || ''}）`;
        }

        if (kind && (!bestFinding || score > bestFinding.score)) {
          bestFinding = {
            id: `upg_${crypto.randomBytes(6).toString('hex')}`,
            currentTrack: track,
            currentVersionType: cls.versionType,
            kind,
            candidateTrack: cand,
            candidateVersionType: candCls.versionType,
            score,
            reason,
          };
        }
      }

      if (bestFinding) {
        findings.push(bestFinding);
      }
    }

    const finishedAt = Date.now();
    this.ctx.db
      .update(playlistUpgradeRuns)
      .set({
        status: 'COMPLETED',
        progressMessage: null,
        errorMessage: null,
        scannedCount: subset.length,
        totalTracks: allTracks.length,
        findingCount: findings.length,
        findingsJson: JSON.stringify(findings),
        finishedAt,
      })
      .where(eq(playlistUpgradeRuns.id, runId))
      .run();

    const updatedRow = this.ctx.db
      .select()
      .from(playlistUpgradeRuns)
      .where(eq(playlistUpgradeRuns.id, runId))
      .get()!;
    return this.mapUpgradeRunRow(updatedRow);
  }

  async applyVersionUpgrades(params: {
    accountId: string;
    playlistId: string;
    runId?: string;
    replacements: Array<{ oldTrackId: string; newTrackId: string }>;
  }): Promise<{ replacedCount: number; skippedCount: number }> {
    const account = this.syncService.loadAccountContext(params.accountId);
    if (isReadOnlyAccount(account.platform, account.authMode)) {
      throw new PlaylistPolishError(`账号「${account.displayName}」为只读模式，无法替换歌单曲目`, 403);
    }
    const valid = params.replacements.filter(
      (r) => r.oldTrackId && r.newTrackId && r.oldTrackId !== r.newTrackId,
    );
    if (valid.length === 0) {
      return { replacedCount: 0, skippedCount: params.replacements.length };
    }

    const adapter = this.adapters.get(account.platform);
    if (!adapter.removeTracks) {
      throw new PlaylistPolishError(`平台 ${account.platform} 暂不支持替换歌单曲目`, 400);
    }
    // Add upgraded tracks FIRST so a transient API error never removes the user's track
    const newIds = Array.from(new Set(valid.map((r) => r.newTrackId)));
    const oldIds = Array.from(new Set(valid.map((r) => r.oldTrackId)));
    await adapter.addTracks(account, params.playlistId, newIds);
    await adapter.removeTracks(account, params.playlistId, oldIds);

    // Prune applied items from persisted upgrade run if runId was supplied
    if (params.runId) {
      const row = this.ctx.db
        .select()
        .from(playlistUpgradeRuns)
        .where(
          and(
            eq(playlistUpgradeRuns.id, params.runId),
            eq(playlistUpgradeRuns.userId, getCurrentUserId()),
          ),
        )
        .get();
      if (row) {
        const oldSet = new Set(oldIds);
        const currentFindings = this.mapUpgradeRunRow(row).findings;
        const remaining = currentFindings.filter((f) => !oldSet.has(f.currentTrack.trackId));
        this.ctx.db
          .update(playlistUpgradeRuns)
          .set({
            findingCount: remaining.length,
            findingsJson: JSON.stringify(remaining),
          })
          .where(eq(playlistUpgradeRuns.id, row.id))
          .run();
      }
    }

    return {
      replacedCount: valid.length,
      skippedCount: params.replacements.length - valid.length,
    };
  }
}
