import type { FastifyInstance } from 'fastify';
import { desc, eq, inArray } from 'drizzle-orm';
import {
  BatchResolveReviewsSchema,
  ResolveReviewSchema,
  ReviewAiTriageRequestSchema,
  ReviewBucketSchema,
  type CanonicalTrack,
  type MatchCandidate,
  type Platform,
  type ReviewBucket,
  type ReviewItemDto,
  type ReviewListResponseDto,
  type ReviewReason,
  type TrackVersionType,
} from '@tunesync/shared';
import {
  reviewQueue,
  syncRules,
  syncTrackMappings,
  trackCatalogCache,
  type DbContext,
} from '../db/index.js';
import { chunkArray } from '../adapters/base.js';
import { runMaybeAsync } from '../core/async-jobs.js';
import { getCurrentUserId } from '../core/user-context.js';
import { classifyReviewBucket, runReviewAiTriage } from '../core/review-triage.js';
import type { SyncService } from '../core/sync-engine.js';

function rowToCanonical(row: typeof trackCatalogCache.$inferSelect | undefined): CanonicalTrack | null {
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
    versionType: row.versionType as TrackVersionType,
    versionConfidence: row.versionConfidence,
  };
}

function safeParseCandidates(raw: string): MatchCandidate[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as MatchCandidate[]) : [];
  } catch {
    return [];
  }
}

function loadMappingsByIds(
  ctx: DbContext,
  ids: string[],
): Map<string, typeof syncTrackMappings.$inferSelect> {
  const map = new Map<string, typeof syncTrackMappings.$inferSelect>();
  const unique = [...new Set(ids)];
  for (const chunk of chunkArray(unique, 400)) {
    if (chunk.length === 0) continue;
    const rows = ctx.db
      .select()
      .from(syncTrackMappings)
      .where(inArray(syncTrackMappings.id, chunk))
      .all();
    for (const r of rows) map.set(r.id, r);
  }
  return map;
}

function loadTrackCacheByKeys(
  ctx: DbContext,
  keys: string[],
): Map<string, typeof trackCatalogCache.$inferSelect> {
  const map = new Map<string, typeof trackCatalogCache.$inferSelect>();
  const unique = [...new Set(keys.filter(Boolean))];
  for (const chunk of chunkArray(unique, 400)) {
    if (chunk.length === 0) continue;
    const rows = ctx.db
      .select()
      .from(trackCatalogCache)
      .where(inArray(trackCatalogCache.cacheKey, chunk))
      .all();
    for (const r of rows) map.set(r.cacheKey, r);
  }
  return map;
}

export function registerReviewRoutes(
  app: FastifyInstance,
  ctx: DbContext,
  syncService: SyncService,
): void {
  // Legacy endpoint (preserved for backwards compatibility, MCP callers, and lightweight unread counts)
  app.get('/api/reviews', async (req) => {
    const { resolved } = req.query as { resolved?: string };
    const showResolved = resolved === 'true';

    const items = ctx.db
      .select()
      .from(reviewQueue)
      .where(eq(reviewQueue.resolved, showResolved))
      .orderBy(desc(reviewQueue.createdAt))
      .limit(200)
      .all();

    if (items.length === 0) return [];

    const mappingMap = loadMappingsByIds(
      ctx,
      items.map((i) => i.mappingId),
    );
    const rules = ctx.db
      .select()
      .from(syncRules)
      .where(eq(syncRules.userId, getCurrentUserId()))
      .all();
    const ruleMap = new Map(rules.map((r) => [r.id, r]));

    const trackKeys: string[] = [];
    for (const m of mappingMap.values()) {
      if (!ruleMap.has(m.ruleId)) continue;
      trackKeys.push(m.sourceTrackKey);
      if (m.targetTrackKey) trackKeys.push(m.targetTrackKey);
    }
    const cacheMap = loadTrackCacheByKeys(ctx, trackKeys);

    const result: ReviewItemDto[] = [];
    for (const item of items) {
      const mapping = mappingMap.get(item.mappingId);
      if (!mapping) continue;
      const rule = ruleMap.get(mapping.ruleId);
      if (!rule) continue;
      const sourceTrack = rowToCanonical(cacheMap.get(mapping.sourceTrackKey));
      if (!sourceTrack) continue;
      const targetTrack = mapping.targetTrackKey
        ? rowToCanonical(cacheMap.get(mapping.targetTrackKey))
        : null;
      const candidates = safeParseCandidates(item.candidatesJson);
      const bucket = classifyReviewBucket({
        resolved: item.resolved,
        reason: item.reason,
        matchScore: mapping.matchScore,
        matchReason: mapping.matchReason,
        candidates,
        sourceTrack,
      });

      result.push({
        id: item.id,
        mappingId: item.mappingId,
        ruleId: mapping.ruleId,
        ruleName: rule?.name ?? mapping.ruleId,
        direction: mapping.direction === 'REVERSE' ? 'REVERSE' : 'FORWARD',
        sourceTrack,
        selectedTargetTrack: targetTrack,
        candidates,
        reason: item.reason as ReviewReason,
        matchReason: mapping.matchReason,
        matchScore: mapping.matchScore,
        bucket,
        resolved: item.resolved,
        createdAt: item.createdAt,
      });
    }

    return result;
  });

  // Paginated, bucketed review list (removes 200-item hard cap and computes exact bucket counts)
  app.get('/api/reviews/list', async (req) => {
    const q = req.query as {
      bucket?: string;
      ruleId?: string;
      reason?: string;
      search?: string;
      sort?: string;
      page?: string;
      pageSize?: string;
    };

    const bucketParsed = ReviewBucketSchema.safeParse(q.bucket);
    const activeBucket: ReviewBucket = bucketParsed.success ? bucketParsed.data : 'actionable';
    const ruleIdFilter = q.ruleId?.trim() || '';
    const reasonFilter = q.reason?.trim() || '';
    const searchLower = q.search?.trim().toLowerCase() || '';
    const sortMode =
      q.sort === 'oldest' ||
      q.sort === 'newest' ||
      q.sort === 'score_desc' ||
      q.sort === 'score_asc'
        ? q.sort
        : activeBucket === 'actionable'
          ? 'score_desc'
          : 'newest';
    const page = Math.max(1, Number.parseInt(q.page || '1', 10) || 1);
    const pageSize = Math.min(100, Math.max(10, Number.parseInt(q.pageSize || '30', 10) || 30));

    const allReviews = ctx.db
      .select()
      .from(reviewQueue)
      .orderBy(desc(reviewQueue.createdAt))
      .all();

    if (allReviews.length === 0) {
      const empty: ReviewListResponseDto = {
        items: [],
        total: 0,
        page: 1,
        pageSize,
        totalPages: 1,
        bucket: activeBucket,
        counts: { actionable: 0, unmatched: 0, resolved: 0 },
      };
      return empty;
    }

    const mappingMap = loadMappingsByIds(
      ctx,
      allReviews.map((r) => r.mappingId),
    );
    const rules = ctx.db
      .select()
      .from(syncRules)
      .where(eq(syncRules.userId, getCurrentUserId()))
      .all();
    const ruleMap = new Map(rules.map((r) => [r.id, r]));

    interface EnrichedRow {
      row: typeof reviewQueue.$inferSelect;
      mapping: typeof syncTrackMappings.$inferSelect;
      ruleName: string;
      candidates: MatchCandidate[];
      bucket: ReviewBucket;
      effectiveScore: number;
    }

    // Load source tracks for unresolved LOW_CONFIDENCE rows so classifyReviewBucket can filter out
    // same-artist/same-album wrong-song candidates directly into the unmatched archive.
    const lowConfSourceKeys: string[] = [];
    for (const row of allReviews) {
      if (row.resolved || row.reason !== 'LOW_CONFIDENCE') continue;
      const m = mappingMap.get(row.mappingId);
      if (!m || !ruleMap.has(m.ruleId)) continue;
      if (ruleIdFilter && m.ruleId !== ruleIdFilter) continue;
      lowConfSourceKeys.push(m.sourceTrackKey);
    }
    const lowConfSourceCache =
      lowConfSourceKeys.length > 0 ? loadTrackCacheByKeys(ctx, lowConfSourceKeys) : null;

    const counts = { actionable: 0, unmatched: 0, resolved: 0 };
    const bucketRows: EnrichedRow[] = [];

    for (const row of allReviews) {
      const mapping = mappingMap.get(row.mappingId);
      if (!mapping || !ruleMap.has(mapping.ruleId)) continue;
      if (ruleIdFilter && mapping.ruleId !== ruleIdFilter) continue;

      const candidates = safeParseCandidates(row.candidatesJson);
      const sourceTrackForBucket =
        !row.resolved && row.reason === 'LOW_CONFIDENCE' && lowConfSourceCache
          ? rowToCanonical(lowConfSourceCache.get(mapping.sourceTrackKey))
          : null;
      const bucket = classifyReviewBucket({
        resolved: row.resolved,
        reason: row.reason,
        matchScore: mapping.matchScore,
        matchReason: mapping.matchReason,
        candidates,
        sourceTrack: sourceTrackForBucket,
      });
      counts[bucket] += 1;

      if (bucket !== activeBucket) continue;
      if (reasonFilter && row.reason !== reasonFilter) continue;

      const ruleName = ruleMap.get(mapping.ruleId)?.name ?? mapping.ruleId;
      const effectiveScore = Math.max(mapping.matchScore || 0, candidates[0]?.score ?? 0);
      bucketRows.push({ row, mapping, ruleName, candidates, bucket, effectiveScore });
    }

    // Apply search filter (loads track cache only for bucketRows when searching, else only for current page!)
    let filtered = bucketRows;
    let preloadedCache: Map<string, typeof trackCatalogCache.$inferSelect> | null = null;
    if (searchLower) {
      const keys: string[] = [];
      for (const entry of bucketRows) {
        keys.push(entry.mapping.sourceTrackKey);
        if (entry.mapping.targetTrackKey) keys.push(entry.mapping.targetTrackKey);
      }
      preloadedCache = loadTrackCacheByKeys(ctx, keys);
      filtered = bucketRows.filter((entry) => {
        const src = preloadedCache?.get(entry.mapping.sourceTrackKey);
        const hay = [
          src?.title ?? '',
          src?.artistsJson ?? '',
          src?.album ?? '',
          entry.ruleName,
          entry.mapping.matchReason ?? '',
          entry.candidates[0]?.track.title ?? '',
          ...(entry.candidates[0]?.track.artists ?? []),
        ]
          .join(' ')
          .toLowerCase();
        return hay.includes(searchLower);
      });
    }

    // Sort
    if (sortMode === 'score_desc') {
      filtered.sort(
        (a, b) => b.effectiveScore - a.effectiveScore || b.row.createdAt - a.row.createdAt,
      );
    } else if (sortMode === 'score_asc') {
      filtered.sort(
        (a, b) => a.effectiveScore - b.effectiveScore || b.row.createdAt - a.row.createdAt,
      );
    } else if (sortMode === 'oldest') {
      filtered.sort((a, b) => a.row.createdAt - b.row.createdAt);
    } else {
      filtered.sort((a, b) => b.row.createdAt - a.row.createdAt);
    }

    // Keep sibling review items for the exact same source track (targeting different rules/platforms)
    // adjacent right after their first appearance so the UI can merge them into one card on the same page.
    if (filtered.length > 1) {
      const bySourceKey = new Map<string, EnrichedRow[]>();
      for (const entry of filtered) {
        const sk = entry.mapping.sourceTrackKey;
        const arr = bySourceKey.get(sk);
        if (arr) {
          arr.push(entry);
        } else {
          bySourceKey.set(sk, [entry]);
        }
      }
      const clustered: EnrichedRow[] = [];
      const emitted = new Set<string>();
      for (const entry of filtered) {
        const sk = entry.mapping.sourceTrackKey;
        if (emitted.has(sk)) continue;
        emitted.add(sk);
        clustered.push(...(bySourceKey.get(sk) ?? [entry]));
      }
      filtered = clustered;
    }

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const safePage = Math.min(page, totalPages);
    const startIdx = (safePage - 1) * pageSize;
    const pageSlice = filtered.slice(startIdx, startIdx + pageSize);

    const cacheMap =
      preloadedCache ??
      loadTrackCacheByKeys(
        ctx,
        pageSlice.flatMap((e) =>
          e.mapping.targetTrackKey
            ? [e.mapping.sourceTrackKey, e.mapping.targetTrackKey]
            : [e.mapping.sourceTrackKey],
        ),
      );

    const items: ReviewItemDto[] = [];
    for (const entry of pageSlice) {
      const sourceTrack = rowToCanonical(cacheMap.get(entry.mapping.sourceTrackKey));
      if (!sourceTrack) continue;
      const targetTrack = entry.mapping.targetTrackKey
        ? rowToCanonical(cacheMap.get(entry.mapping.targetTrackKey))
        : null;
      items.push({
        id: entry.row.id,
        mappingId: entry.row.mappingId,
        ruleId: entry.mapping.ruleId,
        ruleName: entry.ruleName,
        direction: entry.mapping.direction === 'REVERSE' ? 'REVERSE' : 'FORWARD',
        sourceTrack,
        selectedTargetTrack: targetTrack,
        candidates: entry.candidates,
        reason: entry.row.reason as ReviewReason,
        matchReason: entry.mapping.matchReason,
        matchScore: entry.mapping.matchScore,
        bucket: entry.bucket,
        resolved: entry.row.resolved,
        createdAt: entry.row.createdAt,
      });
    }

    const response: ReviewListResponseDto = {
      items,
      total,
      page: safePage,
      pageSize,
      totalPages,
      bucket: activeBucket,
      counts,
    };
    return response;
  });

  app.post('/api/reviews/ai-triage', async (req, reply) => {
    const parsed = ReviewAiTriageRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return runMaybeAsync(req, reply, 'reviews-ai-triage', async () =>
      runReviewAiTriage(ctx, syncService, parsed.data),
    );
  });

  app.delete('/api/reviews', async (req) => {
    const { ruleId, mode } = req.query as {
      ruleId?: string;
      mode?: 'reset_for_resync' | 'ignore_all';
    };
    const clearMode = mode === 'ignore_all' ? 'ignore_all' : 'reset_for_resync';
    return syncService.clearReviewQueue({ ruleId: ruleId?.trim() || undefined, mode: clearMode });
  });

  app.post('/api/reviews/batch-resolve', async (req, reply) => {
    const parsed = BatchResolveReviewsSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const { reviewIds, action } = parsed.data;
    const uniqueIds = [...new Set(reviewIds)];
    let succeeded = 0;
    const errors: Array<{ id: string; error: string }> = [];

    for (const id of uniqueIds) {
      try {
        if (action === 'ignore') {
          await syncService.resolveReview(id, { action: 'ignore' });
        } else {
          await syncService.resolveReview(id, { action: 'select_candidate', candidateIndex: 0 });
        }
        succeeded++;
      } catch (err) {
        errors.push({ id, error: err instanceof Error ? err.message : String(err) });
      }
    }

    return {
      succeeded,
      failed: errors.length,
      errors,
    };
  });

  app.post('/api/reviews/:id/resolve', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = ResolveReviewSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      const result = await syncService.resolveReview(id, parsed.data);
      return result;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
