import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { and, desc, eq, inArray, or } from 'drizzle-orm';
import {
  isVideoPlatform,
  MusicPurifyExtractRequestSchema,
  MusicPurifyOverrideRequestSchema,
  MusicPurifyScanRequestSchema,
  VideoChaptersParseSchema,
  VideoCreatorResolveSchema,
  VideoCreatorSubscriptionCreateSchema,
  VideoCreatorUploadsQuerySchema,
  VideoLibraryItemsQuerySchema,
  VideoLibraryReplaceSchema,
  VideoLibrarySearchCandidatesSchema,
  VideoMatchOptionsSchema,
  type CanonicalTrack,
  type MappingStatus,
  type Platform,
  type PreferredCreator,
  type SyncRunStatus,
  type TrackVersionType,
  type VersionPolicy,
  type VideoLibraryItemDto,
  type VideoLibraryLinkedTrackDto,
  type VideoLibraryListResponseDto,
  type VideoLibraryReplaceResultDto,
  type VideoMatchOptions,
} from '@tunesync/shared';
import {
  deadTrackFindings,
  platformAccounts,
  syncRules,
  syncRuns,
  syncTrackMappings,
  trackCatalogCache,
  videoPlaylistCache,
  type DbContext,
} from '../db/index.js';
import type { AdapterRegistry } from '../adapters/index.js';
import { chunkArray, type AccountContext, type BilibiliCredentials, type YouTubeCredentials } from '../adapters/base.js';
import type { SyncService } from '../core/sync-engine.js';
import type { SyncScheduler } from '../core/scheduler.js';
import {
  cleanVideoTrackForMusicSync,
  evaluateVideoCandidate,
} from '../core/video-matcher.js';
import {
  formatCreatorFeedPlaylistId,
  mapUploadsToPreviewDto,
  parseCreatorFeedPlaylistId,
  resolveVideoCreator,
  ruleToCreatorSubscriptionDto,
  scheduleCronToPollMinutes,
} from '../core/video-creator-feed.js';
import { parseVideoChapters } from '../core/video-chapters.js';
import { runMaybeAsync } from '../core/async-jobs.js';
import type { PlaylistTransferService } from '../core/playlist-transfer.js';
import {
  extractPureMusicToPlaylist,
  MusicPurifierError,
  saveManualMusicOverrides,
  scanPlaylistForMusicPurification,
} from '../core/music-purifier.js';

function makeTrackKey(platform: Platform, trackId: string): string {
  return `${platform}:${trackId}`;
}

function parseArtistsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const arr = JSON.parse(raw) as unknown;
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function upsertVideoTrackCache(ctx: DbContext, track: CanonicalTrack): void {
  const cacheKey = makeTrackKey(track.platform, track.trackId);
  const now = Date.now();
  ctx.db
    .insert(trackCatalogCache)
    .values({
      cacheKey,
      platform: track.platform,
      trackId: track.trackId,
      title: track.title,
      localizedTitlesJson: track.localizedTitles ? JSON.stringify(track.localizedTitles) : null,
      subtitle: track.subtitle ?? null,
      artistsJson: JSON.stringify(track.artists ?? []),
      album: track.album ?? null,
      releaseDate: track.releaseDate ?? null,
      durationMs: track.durationMs ?? null,
      isrc: track.isrc ?? null,
      previewUrl: track.previewUrl ?? null,
      coverUrl: track.coverUrl ?? null,
      externalUrl: track.externalUrl ?? null,
      versionType: track.versionType ?? 'UNKNOWN',
      classifierSource: track.classifierSource ?? 'RULE',
      versionConfidence: track.versionConfidence ?? 0.5,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: trackCatalogCache.cacheKey,
      set: {
        title: track.title,
        artistsJson: JSON.stringify(track.artists ?? []),
        durationMs: track.durationMs ?? null,
        coverUrl: track.coverUrl ?? null,
        externalUrl: track.externalUrl ?? null,
        updatedAt: now,
      },
    })
    .run();
}

const VIDEO_PLAYLIST_CACHE_TTL_MS = 5 * 60 * 1000;

interface CachedPlaylistVideos {
  videos: CanonicalTrack[];
  fetchedAt: number;
}

export function registerVideoLibraryRoutes(
  app: FastifyInstance,
  ctx: DbContext,
  adapters: AdapterRegistry,
  syncService: SyncService,
  scheduler?: SyncScheduler,
  playlistTransferService?: PlaylistTransferService,
): void {
  const playlistVideosCache = new Map<string, CachedPlaylistVideos>();
  const inflightPlaylistFetches = new Map<string, Promise<CanonicalTrack[]>>();

  const readCachedPlaylist = (cacheKey: string): CachedPlaylistVideos | undefined => {
    const mem = playlistVideosCache.get(cacheKey);
    if (mem) return mem;
    const row = ctx.db
      .select()
      .from(videoPlaylistCache)
      .where(eq(videoPlaylistCache.cacheKey, cacheKey))
      .get();
    if (!row) return undefined;
    try {
      const parsed = JSON.parse(row.videosJson) as CanonicalTrack[];
      if (Array.isArray(parsed)) {
        const entry = { videos: parsed, fetchedAt: row.fetchedAt };
        playlistVideosCache.set(cacheKey, entry);
        return entry;
      }
    } catch {
      // ignore corrupted cache row
    }
    return undefined;
  };

  const writeCachedPlaylist = (cacheKey: string, videos: CanonicalTrack[], fetchedAt = Date.now()): void => {
    playlistVideosCache.set(cacheKey, { videos, fetchedAt });
    ctx.db
      .insert(videoPlaylistCache)
      .values({
        cacheKey,
        videosJson: JSON.stringify(videos),
        fetchedAt,
      })
      .onConflictDoUpdate({
        target: videoPlaylistCache.cacheKey,
        set: {
          videosJson: JSON.stringify(videos),
          fetchedAt,
        },
      })
      .run();
  };

  const invalidateCachedPlaylist = (cacheKey: string): void => {
    playlistVideosCache.delete(cacheKey);
    ctx.db.delete(videoPlaylistCache).where(eq(videoPlaylistCache.cacheKey, cacheKey)).run();
  };

  const getLatestSyncFinishedAtForAccount = (accountId: string): number => {
    const ruleRows = ctx.db
      .select({ id: syncRules.id })
      .from(syncRules)
      .where(
        or(eq(syncRules.targetAccountId, accountId), eq(syncRules.sourceAccountId, accountId)),
      )
      .all();
    if (ruleRows.length === 0) return 0;
    const latestRun = ctx.db
      .select({ finishedAt: syncRuns.finishedAt })
      .from(syncRuns)
      .where(
        and(
          inArray(
            syncRuns.ruleId,
            ruleRows.map((r) => r.id),
          ),
          eq(syncRuns.dryRun, false),
        ),
      )
      .orderBy(desc(syncRuns.finishedAt))
      .limit(1)
      .get();
    return latestRun?.finishedAt ?? 0;
  };

  app.get('/api/video-library/items', async (req, reply) => {
    const parsed = VideoLibraryItemsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const { accountId, playlistId, playlistName, refresh } = parsed.data;

    let accountCtx;
    try {
      accountCtx = syncService.loadAccountContext(accountId);
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }

    if (!isVideoPlatform(accountCtx.platform)) {
      return reply.code(400).send({ error: '仅支持 Bilibili 与 YouTube 视频音乐账号' });
    }

    const platform = accountCtx.platform;
    const cacheKey = `${accountId}:${playlistId}`;

    const startUpstreamFetch = (forceNew: boolean): Promise<CanonicalTrack[]> => {
      let fetchPromise = !forceNew ? inflightPlaylistFetches.get(cacheKey) : undefined;
      if (!fetchPromise) {
        fetchPromise = adapters
          .get(platform)
          .getPlaylistTracks(accountCtx, playlistId)
          .then((fetched) => {
            writeCachedPlaylist(cacheKey, fetched, Date.now());
            return fetched;
          })
          .finally(() => {
            if (inflightPlaylistFetches.get(cacheKey) === fetchPromise) {
              inflightPlaylistFetches.delete(cacheKey);
            }
          });
        inflightPlaylistFetches.set(cacheKey, fetchPromise);
      }
      return fetchPromise;
    };

    const buildResponse = (
      videos: CanonicalTrack[],
      meta: { cachedAt?: number; refreshing?: boolean } = {},
    ): VideoLibraryListResponseDto => {
      const videoKeys = videos.map((v) => makeTrackKey(platform, v.trackId));
      const mappingsByVideoKey = new Map<
        string,
        Array<{
          mappingId: string;
          otherKey: string;
          ruleId: string;
          matchScore: number;
          matchStatus: MappingStatus;
          matchReason?: string;
        }>
      >();
      const otherTrackKeys = new Set<string>();
      const ruleIds = new Set<string>();

      if (videoKeys.length > 0) {
        const videoKeySet = new Set(videoKeys);
        const seenMappingIds = new Set<string>();
        // Chunk inArray lookups to stay safely within SQLite variable limits on 1,000+ video playlists
        for (const chunk of chunkArray([...videoKeySet], 350)) {
          const mappingRows = ctx.db
            .select()
            .from(syncTrackMappings)
            .where(
              or(
                inArray(syncTrackMappings.targetTrackKey, chunk),
                inArray(syncTrackMappings.sourceTrackKey, chunk),
              ),
            )
            .all();

          for (const m of mappingRows) {
            if (seenMappingIds.has(m.id)) continue;
            seenMappingIds.add(m.id);
            if (m.targetTrackKey && videoKeySet.has(m.targetTrackKey) && m.sourceTrackKey) {
              const list = mappingsByVideoKey.get(m.targetTrackKey) ?? [];
              list.push({
                mappingId: m.id,
                otherKey: m.sourceTrackKey,
                ruleId: m.ruleId,
                matchScore: m.matchScore,
                matchStatus: m.status as MappingStatus,
                matchReason: m.matchReason ?? undefined,
              });
              mappingsByVideoKey.set(m.targetTrackKey, list);
              otherTrackKeys.add(m.sourceTrackKey);
              ruleIds.add(m.ruleId);
            } else if (m.sourceTrackKey && videoKeySet.has(m.sourceTrackKey) && m.targetTrackKey) {
              const list = mappingsByVideoKey.get(m.sourceTrackKey) ?? [];
              list.push({
                mappingId: m.id,
                otherKey: m.targetTrackKey,
                ruleId: m.ruleId,
                matchScore: m.matchScore,
                matchStatus: m.status as MappingStatus,
                matchReason: m.matchReason ?? undefined,
              });
              mappingsByVideoKey.set(m.sourceTrackKey, list);
              otherTrackKeys.add(m.targetTrackKey);
              ruleIds.add(m.ruleId);
            }
          }
        }
      }

      const cacheMap = new Map<string, typeof trackCatalogCache.$inferSelect>();
      if (otherTrackKeys.size > 0) {
        for (const chunk of chunkArray([...otherTrackKeys], 400)) {
          const cacheRows = ctx.db
            .select()
            .from(trackCatalogCache)
            .where(inArray(trackCatalogCache.cacheKey, chunk))
            .all();
          for (const row of cacheRows) {
            cacheMap.set(row.cacheKey, row);
          }
        }
      }

      const ruleNameMap = new Map<string, string>();
      if (ruleIds.size > 0) {
        for (const chunk of chunkArray([...ruleIds], 400)) {
          const ruleRows = ctx.db
            .select({ id: syncRules.id, name: syncRules.name })
            .from(syncRules)
            .where(inArray(syncRules.id, chunk))
            .all();
          for (const r of ruleRows) {
            ruleNameMap.set(r.id, r.name);
          }
        }
      }

      let linkedCount = 0;
      let deadCount = 0;

      const items: VideoLibraryItemDto[] = videos.map((video) => {
        if (video.availability === 'UNAVAILABLE') {
          deadCount++;
        }
        const key = makeTrackKey(platform, video.trackId);
        const rawLinks = mappingsByVideoKey.get(key) ?? [];
        const mappingIds = [...new Set(rawLinks.map((l) => l.mappingId))];
        const seenLinked = new Set<string>();
        const linkedTracks: VideoLibraryLinkedTrackDto[] = [];

        for (const link of rawLinks) {
          const cached = cacheMap.get(link.otherKey);
          if (!cached) continue;
          const dedupKey = `${cached.platform}:${cached.trackId}`;
          if (seenLinked.has(dedupKey)) continue;
          seenLinked.add(dedupKey);
          linkedTracks.push({
            platform: cached.platform as Platform,
            trackId: cached.trackId,
            title: cached.title,
            artists: parseArtistsJson(cached.artistsJson),
            album: cached.album ?? undefined,
            coverUrl: cached.coverUrl ?? undefined,
            externalUrl: cached.externalUrl ?? undefined,
            versionType: (cached.versionType as TrackVersionType) || undefined,
            ruleId: link.ruleId,
            ruleName: ruleNameMap.get(link.ruleId),
            matchScore: link.matchScore,
            matchStatus: link.matchStatus,
            matchReason: link.matchReason,
          });
        }

        if (linkedTracks.length > 0) {
          linkedCount++;
        }

        let suggestedSearchQuery = '';
        const primaryLinked = linkedTracks[0];
        if (primaryLinked) {
          suggestedSearchQuery = [primaryLinked.title, primaryLinked.artists[0]]
            .filter(Boolean)
            .join(' ')
            .trim();
        } else if (video.availability !== 'UNAVAILABLE') {
          const cleaned = cleanVideoTrackForMusicSync(video);
          suggestedSearchQuery = [cleaned.title, cleaned.artists[0]]
            .filter(Boolean)
            .join(' ')
            .trim();
        }

        return {
          video,
          suggestedSearchQuery,
          linkedTracks,
          mappingIds,
        };
      });

      return {
        accountId,
        accountName: accountCtx.displayName,
        platform,
        playlistId,
        playlistName: playlistName || playlistId,
        total: items.length,
        linkedCount,
        deadCount,
        ...(meta.cachedAt ? { cachedAt: meta.cachedAt } : {}),
        ...(meta.refreshing ? { refreshing: true } : {}),
        items,
      };
    };

    // Fast path (Stale-While-Revalidate): if a persistent SQLite or memory snapshot exists
    // and caller did not explicitly force-refresh, return immediately (<15ms, HTTP 200)
    // and silently refresh in background whenever stale!
    if (!refresh) {
      const cached = readCachedPlaylist(cacheKey);
      if (cached) {
        const latestSyncAt = getLatestSyncFinishedAtForAccount(accountId);
        const isFresh =
          Date.now() - cached.fetchedAt < VIDEO_PLAYLIST_CACHE_TTL_MS &&
          cached.fetchedAt >= latestSyncAt;
        if (!isFresh) {
          void startUpstreamFetch(false).catch(() => {
            // Background revalidation errors are non-fatal
          });
        }
        return buildResponse(cached.videos, {
          cachedAt: cached.fetchedAt,
          refreshing: !isFresh,
        });
      }
    }

    // Cold cache or explicit refresh: run via async job mode when requested so huge lists never 504
    return runMaybeAsync(req, reply, `video-library-items:${accountId}:${playlistId}`, async () => {
      const videos = await startUpstreamFetch(Boolean(refresh));
      return buildResponse(videos, { cachedAt: Date.now() });
    });
  });

  app.post('/api/video-library/search-candidates', async (req, reply) => {
    const parsed = VideoLibrarySearchCandidatesSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const {
      accountId,
      query,
      contentMode,
      preferredCreator,
      preferOfficialLabels,
      preferSinglePart,
      limit,
    } = parsed.data;

    let accountCtx;
    try {
      accountCtx = syncService.loadAccountContext(accountId);
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
    if (!isVideoPlatform(accountCtx.platform)) {
      return reply.code(400).send({ error: '仅支持 Bilibili 与 YouTube 视频音乐账号' });
    }

    // Merge any blockedCreators configured on sync rules targeting this video account
    const ruleRowsForBlock = ctx.db
      .select({ videoOptionsJson: syncRules.videoOptionsJson })
      .from(syncRules)
      .where(eq(syncRules.targetAccountId, accountId))
      .all();
    const blockedCreatorsMap = new Map<string, PreferredCreator>();
    for (const r of ruleRowsForBlock) {
      if (!r.videoOptionsJson) continue;
      try {
        const parsedOpts = JSON.parse(r.videoOptionsJson) as Partial<VideoMatchOptions>;
        for (const bc of parsedOpts.blockedCreators ?? []) {
          const key = (bc.id || bc.name).trim().toLowerCase();
          if (key && !blockedCreatorsMap.has(key)) blockedCreatorsMap.set(key, bc);
        }
      } catch {
        // ignore malformed json
      }
    }

    const videoOptions: VideoMatchOptions = {
      contentMode,
      preferOfficialLabels,
      preferredCreators: preferredCreator ? [preferredCreator] : [],
      blockedCreators: [...blockedCreatorsMap.values()],
      strictCreatorsOnly: false,
      preferSinglePart,
    };

    try {
      const results = await adapters.get(accountCtx.platform).searchTracks(accountCtx, {
        title: query,
        artists: [],
        rawQuery: query,
        limit,
        videoOptions,
      });

      const dummySource: CanonicalTrack = {
        platform: accountCtx.platform,
        trackId: '__search__',
        title: query,
        artists: [],
      };
      const ranked = results
        .map((track) => ({
          track,
          eval: evaluateVideoCandidate(dummySource, track, videoOptions),
        }))
        .filter((item) => !item.eval.rejectedByBlockedCreator)
        .sort((a, b) => b.eval.delta - a.eval.delta)
        .map((item) => item.track);

      return ranked;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/video-library/replace', async (req, reply) => {
    const parsed = VideoLibraryReplaceSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const { accountId, playlistId, oldTrackId, newTrack, removeOld } = parsed.data;

    let accountCtx;
    try {
      accountCtx = syncService.loadAccountContext(accountId);
    } catch (err) {
      return reply.code(404).send({ error: err instanceof Error ? err.message : String(err) });
    }
    if (!isVideoPlatform(accountCtx.platform)) {
      return reply.code(400).send({ error: '仅支持 Bilibili 与 YouTube 视频音乐账号' });
    }

    const platform = accountCtx.platform;
    const adapter = adapters.get(platform);
    const normalizedNewTrack: CanonicalTrack = {
      ...newTrack,
      platform,
    };

    // 1. Safe add-before-remove: add new video into the playlist/fav folder FIRST
    try {
      await adapter.addTracks(accountCtx, playlistId, [normalizedNewTrack.trackId]);
    } catch (err) {
      return reply.code(400).send({
        error: `添加新视频失败，未删除原视频：${err instanceof Error ? err.message : String(err)}`,
      });
    }

    // 2. Remove old video (best-effort if already removed/unavailable on platform)
    let removedOld = false;
    if (
      removeOld !== false &&
      oldTrackId !== normalizedNewTrack.trackId &&
      typeof adapter.removeTracks === 'function'
    ) {
      try {
        await adapter.removeTracks(accountCtx, playlistId, [oldTrackId]);
        removedOld = true;
      } catch {
        removedOld = false;
      }
    }

    // 3. Invalidate cached playlist videos so subsequent reload sees the updated video immediately
    invalidateCachedPlaylist(`${accountId}:${playlistId}`);

    // 4. Cache new video and re-link any existing sync_track_mappings & dead_track_findings
    upsertVideoTrackCache(ctx, normalizedNewTrack);
    const oldKey = makeTrackKey(platform, oldTrackId);
    const newKey = makeTrackKey(platform, normalizedNewTrack.trackId);
    const now = Date.now();

    const targetMappingRows = ctx.db
      .select({ id: syncTrackMappings.id })
      .from(syncTrackMappings)
      .where(eq(syncTrackMappings.targetTrackKey, oldKey))
      .all();
    for (const row of targetMappingRows) {
      ctx.db
        .update(syncTrackMappings)
        .set({
          targetTrackKey: newKey,
          status: 'SYNCED',
          matchScore: 1,
          matchReason: '视频音乐库手动替换为更佳版本',
          lastSyncedAt: now,
        })
        .where(eq(syncTrackMappings.id, row.id))
        .run();
    }

    const sourceMappingRows = ctx.db
      .select({ id: syncTrackMappings.id })
      .from(syncTrackMappings)
      .where(eq(syncTrackMappings.sourceTrackKey, oldKey))
      .all();
    for (const row of sourceMappingRows) {
      ctx.db
        .update(syncTrackMappings)
        .set({
          sourceTrackKey: newKey,
          lastSyncedAt: now,
        })
        .where(eq(syncTrackMappings.id, row.id))
        .run();
    }

    const deadRows = ctx.db
      .select({ id: deadTrackFindings.id })
      .from(deadTrackFindings)
      .where(
        and(
          eq(deadTrackFindings.accountId, accountId),
          eq(deadTrackFindings.trackId, oldTrackId),
          eq(deadTrackFindings.status, 'OPEN'),
        ),
      )
      .all();
    for (const d of deadRows) {
      ctx.db
        .update(deadTrackFindings)
        .set({
          status: 'REPLACED',
          resolvedAt: now,
          replacementTrackJson: JSON.stringify(normalizedNewTrack),
          replacementAccountId: accountId,
          replacementPlaylistId: playlistId,
        })
        .where(eq(deadTrackFindings.id, d.id))
        .run();
    }

    const updatedMappingsCount = targetMappingRows.length + sourceMappingRows.length;
    const result: VideoLibraryReplaceResultDto = {
      ok: true,
      oldTrackId,
      newTrack: normalizedNewTrack,
      removedOld,
      updatedMappingsCount,
      resolvedDeadTracksCount: deadRows.length,
      message: removedOld
        ? `已替换为「${normalizedNewTrack.title}」并移除原视频`
        : `已添加新视频「${normalizedNewTrack.title}」到当前列表`,
    };

    return result;
  });

  // =========================================================================
  // Phase 8.2: Creator Feed Auto-Follow (Resolve / Preview Uploads / Subscriptions)
  // =========================================================================
  const loadOrFallbackVideoAccount = (
    platform: 'bilibili' | 'youtube',
    accountId?: string,
  ): AccountContext<BilibiliCredentials | YouTubeCredentials> => {
    if (accountId) {
      const loaded = syncService.loadAccountContext(accountId);
      if (loaded.platform !== platform) {
        throw new Error(`账号平台 (${loaded.platform}) 与目标平台 (${platform}) 不一致`);
      }
      return loaded as AccountContext<BilibiliCredentials | YouTubeCredentials>;
    }
    const existing = ctx.db
      .select({ id: platformAccounts.id })
      .from(platformAccounts)
      .where(eq(platformAccounts.platform, platform))
      .limit(1)
      .get();
    if (existing) {
      return syncService.loadAccountContext(existing.id) as AccountContext<
        BilibiliCredentials | YouTubeCredentials
      >;
    }
    return {
      id: `ephemeral-${platform}`,
      platform,
      displayName: platform,
      storefront: platform === 'youtube' ? 'US' : 'CN',
      authMode: 'public_only',
      credentials:
        platform === 'bilibili'
          ? ({ mode: 'public_only' } as BilibiliCredentials)
          : ({ mode: 'public_only', region: 'US' } as YouTubeCredentials),
    };
  };

  app.post('/api/video-library/creators/resolve', async (req, reply) => {
    const parsed = VideoCreatorResolveSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '参数无效' });
    }
    const { platform, input, accountId } = parsed.data;
    try {
      const acc = loadOrFallbackVideoAccount(platform, accountId);
      return await resolveVideoCreator(platform, input, acc, adapters);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/video-library/creators/uploads', async (req, reply) => {
    const parsed = VideoCreatorUploadsQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '参数无效' });
    }
    const { platform, creatorId, accountId, musicOnly, limit } = parsed.data;
    try {
      const acc = loadOrFallbackVideoAccount(platform, accountId);
      const sourcePlaylistId = formatCreatorFeedPlaylistId(platform, creatorId, {
        musicOnly,
        limit,
      });
      const videos = await adapters.get(platform).getPlaylistTracks(acc as never, sourcePlaylistId);
      return mapUploadsToPreviewDto(platform, creatorId, sourcePlaylistId, videos);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get('/api/video-library/subscriptions', async () => {
    const allRules = ctx.db.select().from(syncRules).orderBy(desc(syncRules.createdAt)).all();
    const accountRows = ctx.db
      .select({
        id: platformAccounts.id,
        platform: platformAccounts.platform,
        displayName: platformAccounts.displayName,
      })
      .from(platformAccounts)
      .all();
    const accMap = new Map(accountRows.map((a) => [a.id, a]));

    const result = [];
    for (const r of allRules) {
      const srcAcc = accMap.get(r.sourceAccountId);
      const tgtAcc = accMap.get(r.targetAccountId);
      if (!srcAcc || !tgtAcc) continue;
      if (!parseCreatorFeedPlaylistId(r.sourcePlaylistId)) continue;

      const lastRun = ctx.db
        .select({
          startedAt: syncRuns.startedAt,
          status: syncRuns.status,
          addedCount: syncRuns.addedCount,
          reviewCount: syncRuns.reviewCount,
          notFoundCount: syncRuns.notFoundCount,
        })
        .from(syncRuns)
        .where(and(eq(syncRuns.ruleId, r.id), eq(syncRuns.dryRun, false)))
        .orderBy(desc(syncRuns.startedAt))
        .limit(1)
        .get();

      const dto = ruleToCreatorSubscriptionDto({
        id: r.id,
        name: r.name,
        enabled: r.enabled,
        isRunning: syncService.isRuleRunning(r.id),
        sourceAccountId: r.sourceAccountId,
        sourceAccountName: srcAcc.displayName,
        sourcePlatform: srcAcc.platform as Platform,
        sourcePlaylistId: r.sourcePlaylistId,
        sourcePlaylistName: r.sourcePlaylistName,
        targetAccountId: r.targetAccountId,
        targetAccountName: tgtAcc.displayName,
        targetPlatform: tgtAcc.platform as Platform,
        targetPlaylistId: r.targetPlaylistId,
        targetPlaylistName: r.targetPlaylistName,
        versionPolicy: r.versionPolicy as VersionPolicy,
        pollIntervalMinutes: r.pollIntervalMinutes,
        lastRunAt: lastRun?.startedAt ?? null,
        lastRunStatus: (lastRun?.status as SyncRunStatus | undefined) ?? null,
        lastRunSummary: lastRun
          ? `+${lastRun.addedCount} / review ${lastRun.reviewCount} / miss ${lastRun.notFoundCount}`
          : null,
        createdAt: r.createdAt,
      });
      if (dto) result.push(dto);
    }
    return result;
  });

  app.post('/api/video-library/subscriptions', async (req, reply) => {
    const parsed = VideoCreatorSubscriptionCreateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: parsed.error.issues[0]?.message || '追更规则参数无效',
        details: parsed.error.flatten(),
      });
    }
    const body = parsed.data;
    const srcAcc = ctx.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.id, body.sourceAccountId))
      .get();
    const tgtAcc = ctx.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.id, body.targetAccountId))
      .get();
    if (!srcAcc || !isVideoPlatform(srcAcc.platform as Platform)) {
      return reply.code(400).send({ error: '源账号必须是已连接的 Bilibili 或 YouTube 账号' });
    }
    if (!tgtAcc) {
      return reply.code(400).send({ error: '目标音乐账号不存在' });
    }

    const platform = srcAcc.platform as 'bilibili' | 'youtube';
    const sourcePlaylistId = formatCreatorFeedPlaylistId(platform, body.creatorId, {
      musicOnly: body.musicOnly,
      limit: body.limit,
    });
    const sourcePlaylistName = `追更: ${body.creatorName}`;
    const ruleName =
      body.name?.trim() ||
      `${body.creatorName} → ${body.targetPlaylistName || tgtAcc.displayName}`;
    const pollIntervalMinutes = scheduleCronToPollMinutes(body.scheduleCron);

    const id = crypto.randomUUID();
    const now = Date.now();
    ctx.db
      .insert(syncRules)
      .values({
        id,
        name: ruleName,
        enabled: body.enabled ?? true,
        sourceAccountId: body.sourceAccountId,
        sourcePlaylistId,
        sourcePlaylistName,
        extraSourcesJson: null,
        targetAccountId: body.targetAccountId,
        targetPlaylistId: body.targetPlaylistId,
        targetPlaylistName: body.targetPlaylistName || null,
        syncMode: 'APPEND_ONLY',
        versionPolicy: body.versionPolicy ?? 'PREFER_STUDIO',
        pollIntervalMinutes,
        deleteCircuitRatio: 30,
        notFoundRetryDays: 7,
        videoOptionsJson: null,
        createdAt: now,
      })
      .run();

    scheduler?.reloadRule(id);

    const dto = ruleToCreatorSubscriptionDto({
      id,
      name: ruleName,
      enabled: body.enabled ?? true,
      isRunning: false,
      sourceAccountId: body.sourceAccountId,
      sourceAccountName: srcAcc.displayName,
      sourcePlatform: platform,
      sourcePlaylistId,
      sourcePlaylistName,
      targetAccountId: body.targetAccountId,
      targetAccountName: tgtAcc.displayName,
      targetPlatform: tgtAcc.platform as Platform,
      targetPlaylistId: body.targetPlaylistId,
      targetPlaylistName: body.targetPlaylistName ?? null,
      versionPolicy: body.versionPolicy ?? 'PREFER_STUDIO',
      pollIntervalMinutes,
      createdAt: now,
    });

    return reply.code(201).send(dto);
  });

  // =========================================================================
  // Phase 8.4 helper: Block a creator across matching video sync rules
  // =========================================================================
  app.post('/api/video-library/creators/block', async (req, reply) => {
    const body = (req.body ?? {}) as {
      accountId?: string;
      playlistId?: string;
      creatorId?: string;
      creatorName?: string;
    };
    const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
    const playlistId = typeof body.playlistId === 'string' ? body.playlistId.trim() : '';
    const creatorId = typeof body.creatorId === 'string' ? body.creatorId.trim() : '';
    const creatorName = typeof body.creatorName === 'string' ? body.creatorName.trim() : '';
    if (!accountId || !creatorName) {
      return reply.code(400).send({ error: 'accountId 与 creatorName 不能为空' });
    }

    const acc = ctx.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.id, accountId))
      .get();
    if (!acc || !isVideoPlatform(acc.platform as Platform)) {
      return reply.code(400).send({ error: '仅支持对 Bilibili / YouTube 视频账号的规则拉黑创作者' });
    }
    const platform = acc.platform as 'bilibili' | 'youtube';

    const allTargetRules = ctx.db
      .select()
      .from(syncRules)
      .where(eq(syncRules.targetAccountId, accountId))
      .all();
    const matched = playlistId
      ? allTargetRules.filter((r) => r.targetPlaylistId === playlistId)
      : allTargetRules;
    const rulesToUpdate = matched.length > 0 ? matched : allTargetRules;

    if (rulesToUpdate.length === 0) {
      return reply.code(404).send({ error: '未找到以该视频账号为目标的同步规则' });
    }

    let updatedCount = 0;
    const normId = creatorId.toLowerCase();
    const normName = creatorName.toLowerCase();

    for (const rule of rulesToUpdate) {
      let opts: VideoMatchOptions = {
        contentMode: 'STUDIO_AUDIO',
        preferOfficialLabels: true,
        preferredCreators: [],
        blockedCreators: [],
        strictCreatorsOnly: false,
        preferSinglePart: true,
        minQuality: 'HD_720P',
      };
      if (rule.videoOptionsJson) {
        try {
          const p = VideoMatchOptionsSchema.safeParse(JSON.parse(rule.videoOptionsJson));
          if (p.success) opts = p.data;
        } catch {
          // use defaults
        }
      }

      const prevBlocked = opts.blockedCreators ?? [];
      const alreadyBlocked = prevBlocked.some(
        (b) =>
          (normId && b.id && b.id.trim().toLowerCase() === normId) ||
          b.name.trim().toLowerCase() === normName,
      );
      if (alreadyBlocked) continue;

      const nextBlocked: PreferredCreator[] = [
        ...prevBlocked,
        {
          id: creatorId || undefined,
          name: creatorName,
          platform,
        },
      ];
      const nextPreferred = (opts.preferredCreators ?? []).filter(
        (p) =>
          !(normId && p.id && p.id.trim().toLowerCase() === normId) &&
          p.name.trim().toLowerCase() !== normName,
      );

      ctx.db
        .update(syncRules)
        .set({
          videoOptionsJson: JSON.stringify({
            ...opts,
            preferredCreators: nextPreferred,
            blockedCreators: nextBlocked,
          }),
        })
        .where(eq(syncRules.id, rule.id))
        .run();
      updatedCount += 1;
    }

    return {
      ok: true,
      creatorName,
      creatorId: creatorId || undefined,
      updatedRulesCount: updatedCount,
      totalMatchedRules: rulesToUpdate.length,
    };
  });

  // =========================================================================
  // Phase 8.3: Bilibili Multi-P & YouTube Chapters Tracklist Extractor
  // =========================================================================
  app.post('/api/video-library/parse-chapters', async (req, reply) => {
    const parsed = VideoChaptersParseSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message || '视频链接参数无效' });
    }
    const { url, accountId, mode, collectionId, collectionType } = parsed.data;
    return runMaybeAsync(req, reply, 'video-parse-chapters', async () => {
      let bilibiliAccount: AccountContext<BilibiliCredentials> | undefined;
      if (accountId) {
        try {
          const loaded = syncService.loadAccountContext(accountId);
          if (loaded.platform === 'bilibili') {
            bilibiliAccount = loaded as AccountContext<BilibiliCredentials>;
          }
        } catch {
          // proceed without auth
        }
      } else {
        const existingBili = ctx.db
          .select({ id: platformAccounts.id })
          .from(platformAccounts)
          .where(eq(platformAccounts.platform, 'bilibili'))
          .limit(1)
          .get();
        if (existingBili) {
          try {
            bilibiliAccount = syncService.loadAccountContext(
              existingBili.id,
            ) as AccountContext<BilibiliCredentials>;
          } catch {
            // proceed without auth
          }
        }
      }
      return parseVideoChapters(url, { mode, collectionId, collectionType, bilibiliAccount });
    });
  });

  // =========================================================================
  // AI Music Content Classifier & Purifier (YouTube / YT Music / Bilibili)
  // =========================================================================
  app.post('/api/music-purifier/scan', async (req, reply) => {
    const parsed = MusicPurifyScanRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: parsed.error.issues[0]?.message || '音乐甄别扫描参数无效',
        details: parsed.error.flatten(),
      });
    }
    return runMaybeAsync(
      req,
      reply,
      `music-purify-scan:${parsed.data.accountId}:${parsed.data.playlistId}`,
      () => scanPlaylistForMusicPurification(ctx, adapters, syncService, parsed.data),
      {
        getErrorStatusCode: (err) => (err instanceof MusicPurifierError ? err.statusCode : 400),
      },
    );
  });

  app.post('/api/music-purifier/override', async (req, reply) => {
    const parsed = MusicPurifyOverrideRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: parsed.error.issues[0]?.message || '手动标记参数无效',
        details: parsed.error.flatten(),
      });
    }
    return saveManualMusicOverrides(ctx, parsed.data);
  });

  app.post('/api/music-purifier/extract', async (req, reply) => {
    const parsed = MusicPurifyExtractRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: parsed.error.issues[0]?.message || '提取纯音乐歌单参数无效',
        details: parsed.error.flatten(),
      });
    }
    if (!playlistTransferService) {
      return reply.code(500).send({ error: 'Transfer service not initialized' });
    }
    return runMaybeAsync(
      req,
      reply,
      `music-purify-extract:${parsed.data.targetAccountId}`,
      () =>
        extractPureMusicToPlaylist(
          ctx,
          adapters,
          syncService,
          playlistTransferService,
          parsed.data,
        ),
      {
        getErrorStatusCode: (err) => (err instanceof MusicPurifierError ? err.statusCode : 400),
      },
    );
  });
}
