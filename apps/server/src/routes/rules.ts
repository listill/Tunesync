import crypto from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import {
  CopyDiffTracksSchema,
  CreateSyncRuleSchema,
  RemoveDiffTracksSchema,
  ReorderSyncRulesSchema,
  ResetRuleStateSchema,
  ResyncMissingTracksSchema,
  RetryNotFoundRequestSchema,
  UpdateSyncRuleSchema,
  VersionPriorityTypeSchema,
  VideoMatchOptionsSchema,
  type CanonicalTrack,
  type MappingStatus,
  type Platform,
  type RuleSourceDto,
  type RuleSourceInput,
  type SyncMode,
  type SyncRuleDto,
  type SyncRunDto,
  type SyncRunStatus,
  type TrackMappingDto,
  type TrackVersionType,
  type VersionPolicy,
  type VersionPriorityType,
  type VideoMatchOptions,
} from '@tunesync/shared';
import {
  platformAccounts,
  playlistSnapshots,
  pruneDeadTrackFindingsForUnreferencedPlaylists,
  pruneOrphanedTrackCatalogCache,
  syncRules,
  syncRuns,
  syncTrackMappings,
  trackCatalogCache,
  type DbContext,
} from '../db/index.js';
import type { SyncService } from '../core/sync-engine.js';
import type { SyncScheduler } from '../core/scheduler.js';
import { runMaybeAsync } from '../core/async-jobs.js';
import { parseExtraSources } from '../core/multi-source.js';
import { getCurrentUserId } from '../core/user-context.js';
import {
  extractAppleMusicPlaylistId,
  extractBilibiliPlaylistId,
  extractDeezerPlaylistId,
  extractNetEasePlaylistId,
  extractQobuzPlaylistId,
  extractQQPlaylistId,
  extractSpotifyPlaylistId,
  extractTidalPlaylistId,
  extractYouTubeMusicPlaylistId,
  extractYouTubePlaylistId,
} from '../adapters/index.js';

const MULTI_SOURCE_BIDIRECTIONAL_ERROR =
  '多源聚合（N → 1）仅支持「单向只增」或「主从镜像」模式，不支持双向同步';

function parseVideoOptionsJson(raw: string | null | undefined): VideoMatchOptions | null {
  if (!raw) return null;
  try {
    const parsed = VideoMatchOptionsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseVersionPrioritiesJson(raw: string | null | undefined): VersionPriorityType[] | null {
  if (!raw) return null;
  try {
    const arr = JSON.parse(raw) as unknown;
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

function normalizePlaylistRef(platform: string | undefined, playlistId: string): string {
  const trimmed = playlistId.trim();
  if (trimmed.startsWith('ephemeral:')) {
    return trimmed;
  }
  if (platform === 'spotify') {
    return extractSpotifyPlaylistId(trimmed);
  }
  if (platform === 'apple_music') {
    return extractAppleMusicPlaylistId(trimmed);
  }
  if (platform === 'qqmusic') {
    return extractQQPlaylistId(trimmed);
  }
  if (platform === 'netease') {
    return extractNetEasePlaylistId(trimmed);
  }
  if (platform === 'youtube_music') {
    return extractYouTubeMusicPlaylistId(trimmed);
  }
  if (platform === 'youtube') {
    return extractYouTubePlaylistId(trimmed);
  }
  if (platform === 'bilibili') {
    return extractBilibiliPlaylistId(trimmed);
  }
  if (platform === 'tidal') {
    return extractTidalPlaylistId(trimmed);
  }
  if (platform === 'deezer') {
    return extractDeezerPlaylistId(trimmed);
  }
  if (platform === 'qobuz') {
    return extractQobuzPlaylistId(trimmed);
  }
  return trimmed;
}

function validateAndNormalizeRuleSources(params: {
  ctx: DbContext;
  sourceAccountId: string;
  sourcePlaylistId: string;
  targetAccountId: string;
  targetPlaylistId: string;
  syncMode: string;
  extraSources: RuleSourceInput[];
  strictMissingAccounts: boolean;
}):
  | {
      ok: true;
      sourcePlaylistId: string;
      targetPlaylistId: string;
      extraSources: RuleSourceInput[];
      extraSourcesJson: string | null;
    }
  | { ok: false; error: string } {
  const {
    ctx,
    sourceAccountId,
    sourcePlaylistId,
    targetAccountId,
    targetPlaylistId,
    syncMode,
    extraSources,
    strictMissingAccounts,
  } = params;

  const accounts = ctx.db
    .select()
    .from(platformAccounts)
    .where(eq(platformAccounts.userId, getCurrentUserId()))
    .all();
  const accMap = new Map(accounts.map((a) => [a.id, a]));

  const srcAcc = accMap.get(sourceAccountId);
  const dstAcc = accMap.get(targetAccountId);
  if (!srcAcc) {
    return { ok: false, error: `源账号不存在: ${sourceAccountId}` };
  }
  if (!dstAcc) {
    return { ok: false, error: `目标账号不存在: ${targetAccountId}` };
  }

  const normSrcPl = normalizePlaylistRef(srcAcc.platform, sourcePlaylistId);
  const normDstPl = normalizePlaylistRef(dstAcc.platform, targetPlaylistId);
  if (sourceAccountId === targetAccountId && normSrcPl === normDstPl) {
    return { ok: false, error: '源歌单与目标歌单不能完全相同' };
  }

  const seenSourceKeys = new Set<string>([`${sourceAccountId}::${normSrcPl}`]);
  const normalizedExtra: RuleSourceInput[] = [];

  for (const item of extraSources) {
    const accId = item.accountId.trim();
    const extraAcc = accMap.get(accId);
    if (!extraAcc) {
      if (strictMissingAccounts) {
        return { ok: false, error: `附加源账号不存在: ${accId}` };
      }
      continue;
    }
    const normExtraPl = normalizePlaylistRef(extraAcc.platform, item.playlistId);
    if (!normExtraPl) {
      return { ok: false, error: '附加源歌单 ID 不能为空' };
    }
    if (accId === targetAccountId && normExtraPl === normDstPl) {
      return { ok: false, error: '附加源歌单与目标歌单不能完全相同' };
    }
    const dedupKey = `${accId}::${normExtraPl}`;
    if (seenSourceKeys.has(dedupKey)) {
      continue;
    }
    seenSourceKeys.add(dedupKey);
    normalizedExtra.push({
      accountId: accId,
      playlistId: normExtraPl,
      playlistName: item.playlistName?.trim() || null,
    });
  }

  if (syncMode === 'BIDIRECTIONAL' && normalizedExtra.length > 0) {
    return { ok: false, error: MULTI_SOURCE_BIDIRECTIONAL_ERROR };
  }

  return {
    ok: true,
    sourcePlaylistId: normSrcPl,
    targetPlaylistId: normDstPl,
    extraSources: normalizedExtra,
    extraSourcesJson: normalizedExtra.length > 0 ? JSON.stringify(normalizedExtra) : null,
  };
}

function buildRuleSourcesDto(
  rule: typeof syncRules.$inferSelect,
  accMap: Map<string, typeof platformAccounts.$inferSelect>,
  latestCountByPlaylist?: Map<string, { count: number; updatedAt: number }>,
): { extraSources: RuleSourceDto[]; sources: RuleSourceDto[] } {
  const src = accMap.get(rule.sourceAccountId);
  const primaryCount = latestCountByPlaylist?.get(
    `${rule.sourceAccountId}:${rule.sourcePlaylistId}`,
  )?.count;
  const primarySource: RuleSourceDto = {
    accountId: rule.sourceAccountId,
    platform: (src?.platform ?? 'qqmusic') as Platform,
    accountName: src?.displayName,
    playlistId: rule.sourcePlaylistId,
    playlistName: rule.sourcePlaylistName ?? null,
    trackCount: primaryCount ?? null,
  };

  const extraSources: RuleSourceDto[] = [];
  for (const es of parseExtraSources(rule.extraSourcesJson)) {
    const extraAcc = accMap.get(es.accountId);
    if (!extraAcc) continue;
    const extraCount = latestCountByPlaylist?.get(`${es.accountId}:${es.playlistId}`)?.count;
    extraSources.push({
      accountId: es.accountId,
      platform: extraAcc.platform as Platform,
      accountName: extraAcc.displayName,
      playlistId: es.playlistId,
      playlistName: es.playlistName ?? null,
      trackCount: extraCount ?? null,
    });
  }

  return {
    extraSources,
    sources: [primarySource, ...extraSources],
  };
}

export function registerRuleRoutes(
  app: FastifyInstance,
  ctx: DbContext,
  syncService: SyncService,
  scheduler: SyncScheduler,
): void {
  const findOwnedRule = (id: string) =>
    ctx.db
      .select()
      .from(syncRules)
      .where(and(eq(syncRules.id, id), eq(syncRules.userId, getCurrentUserId())))
      .get();

  app.get('/api/rules', async () => {
    const uid = getCurrentUserId();
    const rules = ctx.db
      .select()
      .from(syncRules)
      .where(eq(syncRules.userId, uid))
      .orderBy(asc(syncRules.sortOrder), desc(syncRules.createdAt))
      .all();
    const accounts = ctx.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.userId, uid))
      .all();
    const accMap = new Map(accounts.map((a) => [a.id, a]));
    const ruleIds = rules.map((r) => r.id);
    const lastRunByRule = new Map<string, { startedAt: number; status: string }>();
    const snapRows: Array<{
      ruleId: string;
      side: string;
      capturedAt: number;
      trackCount: number;
    }> = [];
    const syncedCountByRule = new Map<string, number>();

    if (ruleIds.length > 0) {
      const placeholders = ruleIds.map(() => '?').join(',');
      const latestRuns = ctx.sqlite
        .prepare(
          `SELECT rule_id AS ruleId, started_at AS startedAt, status
           FROM (
             SELECT rule_id, started_at, status,
                    ROW_NUMBER() OVER (PARTITION BY rule_id ORDER BY started_at DESC) AS rn
             FROM sync_runs
             WHERE rule_id IN (${placeholders})
           )
           WHERE rn = 1`,
        )
        .all(...ruleIds) as Array<{ ruleId: string; startedAt: number; status: string }>;
      for (const run of latestRuns) {
        lastRunByRule.set(run.ruleId, { startedAt: run.startedAt, status: run.status });
      }

      const rawSnaps = ctx.sqlite
        .prepare(
          `SELECT rule_id AS ruleId, side, captured_at AS capturedAt,
                  CASE
                    WHEN json_valid(track_ids_json) AND json_type(track_ids_json) = 'array'
                    THEN json_array_length(track_ids_json)
                    ELSE 0
                  END AS trackCount
           FROM playlist_snapshots
           WHERE rule_id IN (${placeholders})`,
        )
        .all(...ruleIds) as Array<{
        ruleId: string;
        side: string;
        capturedAt: number;
        trackCount: number;
      }>;
      snapRows.push(...rawSnaps);

      const mappingCounts = ctx.sqlite
        .prepare(
          `SELECT rule_id AS ruleId, COUNT(*) AS cnt
           FROM sync_track_mappings
           WHERE rule_id IN (${placeholders}) AND status IN ('SYNCED', 'DEGRADED')
           GROUP BY rule_id`,
        )
        .all(...ruleIds) as Array<{ ruleId: string; cnt: number }>;
      for (const row of mappingCounts) {
        syncedCountByRule.set(row.ruleId, row.cnt);
      }
    }

    const ruleById = new Map(rules.map((r) => [r.id, r]));
    const latestCountByPlaylist = new Map<string, { count: number; updatedAt: number }>();
    const recordPlaylistCount = (
      accountId: string | undefined,
      playlistId: string | undefined,
      count: number | undefined,
      updatedAt: number | undefined,
    ) => {
      if (!accountId || !playlistId || typeof count !== 'number') return;
      const key = `${accountId}:${playlistId}`;
      const ts = updatedAt ?? 0;
      const prev = latestCountByPlaylist.get(key);
      if (!prev || ts >= prev.updatedAt) {
        latestCountByPlaylist.set(key, { count, updatedAt: ts });
      }
    };

    const snapCountByRule = new Map<
      string,
      { source?: number; target?: number; updatedAt?: number }
    >();
    for (const snap of snapRows) {
      const count = Number(snap.trackCount) || 0;
      const entry = snapCountByRule.get(snap.ruleId) ?? {};
      if (snap.side === 'SOURCE') entry.source = count;
      else if (snap.side === 'TARGET') entry.target = count;
      entry.updatedAt = Math.max(entry.updatedAt ?? 0, snap.capturedAt);
      snapCountByRule.set(snap.ruleId, entry);

      const ruleRow = ruleById.get(snap.ruleId);
      if (ruleRow) {
        const isSingleSource = parseExtraSources(ruleRow.extraSourcesJson).length === 0;
        if (snap.side === 'SOURCE' && isSingleSource) {
          recordPlaylistCount(ruleRow.sourceAccountId, ruleRow.sourcePlaylistId, count, snap.capturedAt);
        } else if (snap.side === 'TARGET') {
          recordPlaylistCount(ruleRow.targetAccountId, ruleRow.targetPlaylistId, count, snap.capturedAt);
        }
      }
    }

    for (const r of rules) {
      const live = syncService.getLiveRuleCounts(r.id);
      if (live) {
        if (parseExtraSources(r.extraSourcesJson).length === 0) {
          recordPlaylistCount(r.sourceAccountId, r.sourcePlaylistId, live.sourceCount, live.updatedAt);
        }
        recordPlaylistCount(r.targetAccountId, r.targetPlaylistId, live.targetCount, live.updatedAt);
      }
    }

    return rules.map((r): SyncRuleDto => {
      const src = accMap.get(r.sourceAccountId);
      const dst = accMap.get(r.targetAccountId);
      const lastRun = lastRunByRule.get(r.id);
      const live = syncService.getLiveRuleCounts(r.id);
      const snap = snapCountByRule.get(r.id);
      const { extraSources, sources } = buildRuleSourcesDto(r, accMap, latestCountByPlaylist);
      const isSingleSource = extraSources.length === 0;
      const sharedSrc = isSingleSource
        ? latestCountByPlaylist.get(`${r.sourceAccountId}:${r.sourcePlaylistId}`)
        : undefined;
      const sharedDst = latestCountByPlaylist.get(`${r.targetAccountId}:${r.targetPlaylistId}`);
      return {
        id: r.id,
        name: r.name,
        sourceAccountId: r.sourceAccountId,
        sourcePlatform: (src?.platform ?? 'qqmusic') as Platform,
        sourcePlaylistId: r.sourcePlaylistId,
        sourcePlaylistName: r.sourcePlaylistName,
        extraSources,
        sources,
        targetAccountId: r.targetAccountId,
        targetPlatform: (dst?.platform ?? 'spotify') as Platform,
        targetPlaylistId: r.targetPlaylistId,
        targetPlaylistName: r.targetPlaylistName,
        syncMode: (r.syncMode === 'BIDIRECTIONAL'
          ? 'BIDIRECTIONAL'
          : r.syncMode === 'MIRROR'
            ? 'MIRROR'
            : 'APPEND_ONLY') as SyncMode,
        versionPolicy: r.versionPolicy as VersionPolicy,
        versionPriorities: parseVersionPrioritiesJson(r.versionPrioritiesJson),
        strictVersionOnly: Boolean(r.strictVersionOnly),
        reviewOnVersionFallback: Boolean(r.reviewOnVersionFallback),
        pollIntervalMinutes: r.pollIntervalMinutes,
        idleSyncOnly: Boolean(r.idleSyncOnly),
        idleStartTime: r.idleStartTime || '00:00',
        idleEndTime: r.idleEndTime || '07:00',
        enabled: r.enabled,
        notes: r.notes ?? null,
        skipInstrumental: Boolean(r.skipInstrumental),
        skipRemix: Boolean(r.skipRemix),
        skipNonMusic: Boolean(r.skipNonMusic),
        includeUnavailable: Boolean(r.includeUnavailable),
        excludeKeywords: r.excludeKeywords ?? null,
        deleteCircuitRatio: r.deleteCircuitRatio ?? 30,
        notFoundRetryDays: r.notFoundRetryDays ?? 7,
        videoOptions: parseVideoOptionsJson(r.videoOptionsJson),
        sortOrder: r.sortOrder ?? 0,
        lastRunAt: lastRun?.startedAt ?? null,
        lastRunStatus: (lastRun?.status as SyncRunStatus) ?? null,
        isRunning: syncService.isRuleRunning(r.id),
        sourceTrackCount: live?.sourceCount ?? snap?.source ?? sharedSrc?.count ?? null,
        targetTrackCount: live?.targetCount ?? snap?.target ?? sharedDst?.count ?? null,
        syncedCount: syncedCountByRule.get(r.id) ?? 0,
        diffUpdatedAt:
          live?.updatedAt ?? snap?.updatedAt ?? sharedSrc?.updatedAt ?? sharedDst?.updatedAt ?? null,
        createdAt: r.createdAt,
      };
    });
  });

  app.post('/api/rules', async (req, reply) => {
    const parsed = CreateSyncRuleSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const data = parsed.data;
    const validated = validateAndNormalizeRuleSources({
      ctx,
      sourceAccountId: data.sourceAccountId,
      sourcePlaylistId: data.sourcePlaylistId,
      targetAccountId: data.targetAccountId,
      targetPlaylistId: data.targetPlaylistId,
      syncMode: data.syncMode,
      extraSources: data.extraSources ?? [],
      strictMissingAccounts: true,
    });
    if (!validated.ok) {
      return reply.code(400).send({ error: validated.error });
    }

    const id = crypto.randomUUID();
    const now = Date.now();
    const existingSortOrders = ctx.db
      .select({ sortOrder: syncRules.sortOrder })
      .from(syncRules)
      .all();
    const nextSortOrder =
      existingSortOrders.length > 0
        ? Math.min(...existingSortOrders.map((r) => r.sortOrder ?? 0)) - 1
        : 0;

    ctx.db
      .insert(syncRules)
      .values({
        id,
        userId: getCurrentUserId(),
        name: data.name,
        sourceAccountId: data.sourceAccountId,
        sourcePlaylistId: validated.sourcePlaylistId,
        sourcePlaylistName: data.sourcePlaylistName ?? null,
        extraSourcesJson: validated.extraSourcesJson,
        targetAccountId: data.targetAccountId,
        targetPlaylistId: validated.targetPlaylistId,
        targetPlaylistName: data.targetPlaylistName ?? null,
        syncMode: data.syncMode,
        versionPolicy: data.versionPolicy,
        versionPrioritiesJson:
          data.versionPriorities && data.versionPriorities.length > 0
            ? JSON.stringify(data.versionPriorities)
            : null,
        strictVersionOnly: Boolean(data.strictVersionOnly),
        reviewOnVersionFallback: Boolean(data.reviewOnVersionFallback),
        pollIntervalMinutes: data.pollIntervalMinutes,
        idleSyncOnly: Boolean(data.idleSyncOnly),
        idleStartTime: data.idleStartTime || '00:00',
        idleEndTime: data.idleEndTime || '07:00',
        enabled: data.enabled,
        notes: data.notes?.trim() || null,
        skipInstrumental: Boolean(data.skipInstrumental),
        skipRemix: Boolean(data.skipRemix),
        skipNonMusic: Boolean(data.skipNonMusic),
        includeUnavailable: Boolean(data.includeUnavailable),
        excludeKeywords: data.excludeKeywords?.trim() || null,
        deleteCircuitRatio: data.deleteCircuitRatio ?? 30,
        notFoundRetryDays: data.notFoundRetryDays ?? 7,
        videoOptionsJson: data.videoOptions ? JSON.stringify(data.videoOptions) : null,
        sortOrder: nextSortOrder,
        createdAt: now,
      })
      .run();

    scheduler.reloadRule(id);
    const created = ctx.db.select().from(syncRules).where(eq(syncRules.id, id)).get()!;
    const accMap = new Map(
      ctx.db
        .select()
        .from(platformAccounts)
        .all()
        .map((a) => [a.id, a]),
    );
    const { extraSources, sources } = buildRuleSourcesDto(created, accMap);
    return reply.code(201).send({
      ...created,
      extraSources,
      sources,
      versionPriorities: parseVersionPrioritiesJson(created.versionPrioritiesJson),
      strictVersionOnly: Boolean(created.strictVersionOnly),
      reviewOnVersionFallback: Boolean(created.reviewOnVersionFallback),
      idleSyncOnly: Boolean(created.idleSyncOnly),
      idleStartTime: created.idleStartTime || '00:00',
      idleEndTime: created.idleEndTime || '07:00',
      videoOptions: parseVideoOptionsJson(created.videoOptionsJson),
    });
  });

  app.put('/api/rules/reorder', async (req, reply) => {
    const parsed = ReorderSyncRulesSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const existing = ctx.db
      .select({ id: syncRules.id })
      .from(syncRules)
      .where(eq(syncRules.userId, getCurrentUserId()))
      .orderBy(asc(syncRules.sortOrder), desc(syncRules.createdAt))
      .all();
    const existingSet = new Set(existing.map((r) => r.id));
    const orderedIds: string[] = [];
    const seen = new Set<string>();
    for (const id of parsed.data.ruleIds) {
      if (existingSet.has(id) && !seen.has(id)) {
        seen.add(id);
        orderedIds.push(id);
      }
    }
    for (const r of existing) {
      if (!seen.has(r.id)) {
        seen.add(r.id);
        orderedIds.push(r.id);
      }
    }
    const stmt = ctx.sqlite.prepare('UPDATE sync_rules SET sort_order = ? WHERE id = ?');
    const tx = ctx.sqlite.transaction((ids: string[]) => {
      ids.forEach((ruleId, idx) => {
        stmt.run(idx, ruleId);
      });
    });
    tx(orderedIds);
    return { ok: true, ruleIds: orderedIds };
  });

  app.patch('/api/rules/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = UpdateSyncRuleSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const existing = findOwnedRule(id);
    if (!existing) return reply.code(404).send({ error: '规则不存在' });

    const nextSourceAccId = parsed.data.sourceAccountId ?? existing.sourceAccountId;
    const nextTargetAccId = parsed.data.targetAccountId ?? existing.targetAccountId;
    const nextSourcePlId = parsed.data.sourcePlaylistId ?? existing.sourcePlaylistId;
    const nextTargetPlId = parsed.data.targetPlaylistId ?? existing.targetPlaylistId;
    const nextSyncMode = parsed.data.syncMode ?? existing.syncMode;
    const hasExtraSourcesPatch = parsed.data.extraSources !== undefined;
    const rawExtraSources = hasExtraSourcesPatch
      ? (parsed.data.extraSources ?? [])
      : parseExtraSources(existing.extraSourcesJson);

    const validated = validateAndNormalizeRuleSources({
      ctx,
      sourceAccountId: nextSourceAccId,
      sourcePlaylistId: nextSourcePlId,
      targetAccountId: nextTargetAccId,
      targetPlaylistId: nextTargetPlId,
      syncMode: nextSyncMode,
      extraSources: rawExtraSources,
      strictMissingAccounts: hasExtraSourcesPatch,
    });
    if (!validated.ok) {
      return reply.code(400).send({ error: validated.error });
    }

    const {
      resetMappingsOnEndpointChange,
      extraSources: _extraSources,
      videoOptions: patchVideoOptions,
      versionPriorities: patchVersionPriorities,
      ...patchFields
    } = parsed.data;
    if (patchFields.notes !== undefined) {
      patchFields.notes = patchFields.notes?.trim() || null;
    }
    if (patchFields.excludeKeywords !== undefined) {
      patchFields.excludeKeywords = patchFields.excludeKeywords?.trim() || null;
    }
    if (patchFields.sourcePlaylistName !== undefined) {
      patchFields.sourcePlaylistName = patchFields.sourcePlaylistName?.trim() || null;
    }
    if (patchFields.targetPlaylistName !== undefined) {
      patchFields.targetPlaylistName = patchFields.targetPlaylistName?.trim() || null;
    }

    const nextExtraSourcesJson = hasExtraSourcesPatch
      ? validated.extraSourcesJson
      : existing.extraSourcesJson ?? null;
    const extraSourcesChanged = nextExtraSourcesJson !== (existing.extraSourcesJson ?? null);

    const endpointsChanged =
      nextSourceAccId !== existing.sourceAccountId ||
      nextTargetAccId !== existing.targetAccountId ||
      validated.sourcePlaylistId !== existing.sourcePlaylistId.trim() ||
      validated.targetPlaylistId !== existing.targetPlaylistId.trim() ||
      extraSourcesChanged;

    const updateValues: Partial<typeof syncRules.$inferInsert> = {
      ...patchFields,
      ...(parsed.data.sourcePlaylistId !== undefined || parsed.data.sourceAccountId !== undefined
        ? { sourcePlaylistId: validated.sourcePlaylistId }
        : {}),
      ...(parsed.data.targetPlaylistId !== undefined || parsed.data.targetAccountId !== undefined
        ? { targetPlaylistId: validated.targetPlaylistId }
        : {}),
      ...(hasExtraSourcesPatch ? { extraSourcesJson: validated.extraSourcesJson } : {}),
      ...(patchVideoOptions !== undefined
        ? { videoOptionsJson: patchVideoOptions ? JSON.stringify(patchVideoOptions) : null }
        : {}),
      ...(patchVersionPriorities !== undefined
        ? {
            versionPrioritiesJson:
              patchVersionPriorities && patchVersionPriorities.length > 0
                ? JSON.stringify(patchVersionPriorities)
                : null,
          }
        : {}),
    };
    ctx.db.update(syncRules).set(updateValues).where(eq(syncRules.id, id)).run();

    if (endpointsChanged) {
      // Clear stale 3-way/mirror snapshots & live counts whenever source or target playlist changes
      ctx.db.delete(playlistSnapshots).where(eq(playlistSnapshots.ruleId, id)).run();
      syncService.clearLiveRuleCounts(id);
      if (resetMappingsOnEndpointChange) {
        ctx.db.delete(syncTrackMappings).where(eq(syncTrackMappings.ruleId, id)).run();
      }
    }

    scheduler.reloadRule(id);
    const updated = ctx.db.select().from(syncRules).where(eq(syncRules.id, id)).get()!;
    const accMap = new Map(
      ctx.db
        .select()
        .from(platformAccounts)
        .all()
        .map((a) => [a.id, a]),
    );
    const { extraSources, sources } = buildRuleSourcesDto(updated, accMap);
    return {
      ...updated,
      extraSources,
      sources,
      versionPriorities: parseVersionPrioritiesJson(updated.versionPrioritiesJson),
      strictVersionOnly: Boolean(updated.strictVersionOnly),
      reviewOnVersionFallback: Boolean(updated.reviewOnVersionFallback),
      idleSyncOnly: Boolean(updated.idleSyncOnly),
      idleStartTime: updated.idleStartTime || '00:00',
      idleEndTime: updated.idleEndTime || '07:00',
      videoOptions: parseVideoOptionsJson(updated.videoOptionsJson),
    };
  });

  app.post('/api/rules/:id/reset-state', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = ResetRuleStateSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const existing = findOwnedRule(id);
    if (!existing) return reply.code(404).send({ error: '规则不存在' });

    if (syncService.isRuleRunning(id)) {
      return reply.code(409).send({ error: '该规则正在同步中，请先停止同步后再重置状态' });
    }

    let deletedMappings = 0;
    let deletedSnapshots = 0;
    let prunedCacheTracks = 0;

    if (parsed.data.mode === 'unmatched') {
      const res = ctx.db
        .delete(syncTrackMappings)
        .where(
          and(
            eq(syncTrackMappings.ruleId, id),
            inArray(syncTrackMappings.status, ['NOT_FOUND', 'NEEDS_REVIEW', 'IGNORED']),
          ),
        )
        .run();
      deletedMappings = res.changes;
      prunedCacheTracks = pruneOrphanedTrackCatalogCache(ctx);
    } else if (parsed.data.mode === 'snapshots') {
      const res = ctx.db.delete(playlistSnapshots).where(eq(playlistSnapshots.ruleId, id)).run();
      deletedSnapshots = res.changes;
      syncService.clearLiveRuleCounts(id);
    } else if (parsed.data.mode === 'all') {
      const mRes = ctx.db.delete(syncTrackMappings).where(eq(syncTrackMappings.ruleId, id)).run();
      const sRes = ctx.db.delete(playlistSnapshots).where(eq(playlistSnapshots.ruleId, id)).run();
      deletedMappings = mRes.changes;
      deletedSnapshots = sRes.changes;
      syncService.clearLiveRuleCounts(id);
      prunedCacheTracks = pruneOrphanedTrackCatalogCache(ctx);
    }

    return { mode: parsed.data.mode, deletedMappings, deletedSnapshots, prunedCacheTracks };
  });

  app.delete('/api/rules/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const existing = findOwnedRule(id);
    if (!existing) return reply.code(404).send({ error: '规则不存在' });
    scheduler.unscheduleRule(id);
    syncService.clearLiveRuleCounts(id);
    ctx.db.delete(syncRules).where(eq(syncRules.id, id)).run();
    if (existing) {
      const pairs = [
        { accountId: existing.sourceAccountId, playlistId: existing.sourcePlaylistId },
        { accountId: existing.targetAccountId, playlistId: existing.targetPlaylistId },
      ];
      if (existing.extraSourcesJson) {
        try {
          const extras = JSON.parse(existing.extraSourcesJson) as Array<{
            accountId?: string;
            playlistId?: string;
          }>;
          for (const ex of extras) {
            if (ex.accountId && ex.playlistId) {
              pairs.push({ accountId: ex.accountId, playlistId: ex.playlistId });
            }
          }
        } catch {
          // ignore malformed extraSourcesJson
        }
      }
      pruneDeadTrackFindingsForUnreferencedPlaylists(ctx, pairs);
    }
    pruneOrphanedTrackCatalogCache(ctx);
    return reply.code(204).send();
  });

  app.post('/api/rules/:id/dry-run', async (req, reply) => {
    const { id } = req.params as { id: string };
    const { maxTracks } = (req.body as { maxTracks?: number } | undefined) ?? {};
    return runMaybeAsync(req, reply, `dry-run:${id}`, () => {
      if (!findOwnedRule(id)) throw new Error(`同步规则不存在: ${id}`);
      return syncService.runDryPreview(id, maxTracks ?? 50);
    });
  });

  app.get('/api/rules/:id/diff', async (req, reply) => {
    const { id } = req.params as { id: string };
    return runMaybeAsync(req, reply, `diff:${id}`, () => {
      if (!findOwnedRule(id)) throw new Error(`同步规则不存在: ${id}`);
      return syncService.getRuleDiff(id);
    });
  });

  app.post('/api/rules/:id/diff/resync-missing', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = ResyncMissingTracksSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return runMaybeAsync(req, reply, `resync-missing:${id}`, () => {
      if (!findOwnedRule(id)) throw new Error(`同步规则不存在: ${id}`);
      return syncService.resyncMissingTracks(id, parsed.data);
    });
  });

  app.post('/api/rules/:id/diff/remove-tracks', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!findOwnedRule(id)) return reply.code(404).send({ error: '规则不存在' });
    const parsed = RemoveDiffTracksSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      const result = await syncService.removeTracksFromRuleSide(id, parsed.data);
      return result;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/rules/:id/diff/copy-to-playlist', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!findOwnedRule(id)) return reply.code(404).send({ error: '规则不存在' });
    const parsed = CopyDiffTracksSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      const result = await syncService.copyTracksToPlaylist(id, parsed.data);
      return result;
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/rules/:id/sync', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!findOwnedRule(id)) return reply.code(404).send({ error: '规则不存在' });
    const { force } = (req.body as { force?: boolean } | undefined) ?? {};
    return runMaybeAsync(req, reply, `sync:${id}`, () =>
      syncService.runSyncRule(id, { force: Boolean(force) }),
    );
  });

  app.post('/api/rules/:id/retry-not-found', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!findOwnedRule(id)) return reply.code(404).send({ error: '规则不存在' });
    const parsed = RetryNotFoundRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return runMaybeAsync(
      req,
      reply,
      `retry-not-found:${id}`,
      () => syncService.retryRuleNotFoundTracks(id, parsed.data),
      {
        getErrorStatusCode: (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          const errStatus = (err as { statusCode?: number } | null)?.statusCode;
          return errStatus === 409 || msg.includes('正在同步中')
            ? 409
            : msg.includes('不存在')
              ? 404
              : 400;
        },
      },
    );
  });

  app.post('/api/rules/:id/cancel', async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!findOwnedRule(id)) return reply.code(404).send({ error: '规则不存在' });
    const cancelled = syncService.cancelSyncRule(id);
    if (!cancelled) {
      return reply.code(404).send({ error: '该规则当前未在同步中' });
    }
    return { cancelled: true, message: '已发送停止指令，将在当前曲目结束后安全保存进度并停止' };
  });

  app.post('/api/rules/sync-all', async (req, reply) => {
    const { ruleIds } = (req.body as { ruleIds?: string[] } | undefined) ?? {};
    const ownedIds = ctx.db
      .select({ id: syncRules.id })
      .from(syncRules)
      .where(eq(syncRules.userId, getCurrentUserId()))
      .all()
      .map((r) => r.id);
    const ownedSet = new Set(ownedIds);
    const scopedRuleIds =
      Array.isArray(ruleIds) && ruleIds.length > 0
        ? ruleIds.filter((rid) => ownedSet.has(rid))
        : ownedIds;
    return runMaybeAsync(req, reply, 'sync-all', () =>
      syncService.runBatchRules(scopedRuleIds),
    );
  });

  app.get('/api/runs', async () => {
    const rules = ctx.db
      .select()
      .from(syncRules)
      .where(eq(syncRules.userId, getCurrentUserId()))
      .all();
    const ruleIds = rules.map((r) => r.id);
    if (ruleIds.length === 0) return [];
    const runs = ctx.db
      .select()
      .from(syncRuns)
      .where(inArray(syncRuns.ruleId, ruleIds))
      .orderBy(desc(syncRuns.startedAt))
      .limit(50)
      .all();
    const ruleMap = new Map(rules.map((r) => [r.id, r.name]));

    return runs.map((r): SyncRunDto => ({
      id: r.id,
      ruleId: r.ruleId,
      ruleName: ruleMap.get(r.ruleId) ?? r.ruleId,
      dryRun: r.dryRun,
      status: r.status as SyncRunStatus,
      addedCount: r.addedCount,
      removedCount: r.removedCount ?? 0,
      degradedCount: r.degradedCount,
      reviewCount: r.reviewCount,
      notFoundCount: r.notFoundCount,
      skippedCount: r.skippedCount,
      errorMessage: r.errorMessage,
      startedAt: r.startedAt,
      finishedAt: r.finishedAt,
    }));
  });

  app.get('/api/mappings', async (req) => {
    const { ruleId, status, q, limit, page, pageSize } = req.query as {
      ruleId?: string;
      status?: string;
      q?: string;
      limit?: string;
      page?: string;
      pageSize?: string;
    };
    const isPaginated = page !== undefined || pageSize !== undefined;
    const maxItems = Math.min(Math.max(Number(limit ?? '200') || 200, 1), 5000);
    const parsedPageSize = Math.min(Math.max(Number(pageSize ?? '20') || 20, 1), 200);
    const requestedPage = Math.max(Number(page ?? '1') || 1, 1);
    const search = q?.trim().toLowerCase() ?? '';

    const rules = ctx.db
      .select({ id: syncRules.id, name: syncRules.name })
      .from(syncRules)
      .where(eq(syncRules.userId, getCurrentUserId()))
      .all();
    const ruleMap = new Map(rules.map((r) => [r.id, r.name]));
    const ownedRuleIds = rules.map((r) => r.id);

    const emptyResult = () =>
      isPaginated
        ? {
            items: [] as TrackMappingDto[],
            total: 0,
            page: 1,
            pageSize: parsedPageSize,
            totalPages: 1,
          }
        : ([] as TrackMappingDto[]);

    if (ownedRuleIds.length === 0) {
      return emptyResult();
    }
    if (ruleId && !ruleMap.has(ruleId)) {
      return emptyResult();
    }

    const targetRuleIds = ruleId ? [ruleId] : ownedRuleIds;

    const hydrateCatalogKeys = (keys: Set<string>) => {
      const cacheMap = new Map<string, typeof trackCatalogCache.$inferSelect>();
      const keyList = Array.from(keys);
      for (let i = 0; i < keyList.length; i += 400) {
        const chunk = keyList.slice(i, i + 400);
        const rows = ctx.db
          .select()
          .from(trackCatalogCache)
          .where(inArray(trackCatalogCache.cacheKey, chunk))
          .all();
        for (const c of rows) {
          cacheMap.set(c.cacheKey, c);
        }
      }
      return cacheMap;
    };

    const toTrack = (row: typeof trackCatalogCache.$inferSelect | undefined): CanonicalTrack | null => {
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
    };

    if (!search) {
      const rulePlaceholders = targetRuleIds.map(() => '?').join(',');
      const whereParts = [
        `m.rule_id IN (${rulePlaceholders})`,
        `EXISTS (SELECT 1 FROM track_catalog_cache c WHERE c.cache_key = m.source_track_key)`,
      ];
      const baseParams: unknown[] = [...targetRuleIds];
      if (status) {
        whereParts.push('m.status = ?');
        baseParams.push(status);
      }
      const whereSql = whereParts.join(' AND ');

      interface MappingRawRow {
        id: string;
        rule_id: string;
        source_track_key: string;
        target_track_key: string | null;
        status: string;
        match_score: number;
        match_reason: string | null;
        last_synced_at: number;
      }

      let total = 0;
      let safePage = requestedPage;
      let totalPages = 1;
      let sqlLimit = maxItems;
      let sqlOffset = 0;

      if (isPaginated) {
        const countRow = ctx.sqlite
          .prepare(`SELECT COUNT(*) AS total FROM sync_track_mappings m WHERE ${whereSql}`)
          .get(...baseParams) as { total: number } | undefined;
        total = countRow?.total ?? 0;
        totalPages = Math.max(1, Math.ceil(total / parsedPageSize));
        safePage = Math.min(requestedPage, totalPages);
        sqlLimit = parsedPageSize;
        sqlOffset = (safePage - 1) * parsedPageSize;
      }

      const pageRows = ctx.sqlite
        .prepare(
          `SELECT m.id, m.rule_id, m.source_track_key, m.target_track_key, m.status, m.match_score, m.match_reason, m.last_synced_at
           FROM sync_track_mappings m
           WHERE ${whereSql}
           ORDER BY m.last_synced_at DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...baseParams, sqlLimit, sqlOffset) as MappingRawRow[];

      const neededKeys = new Set<string>();
      for (const m of pageRows) {
        neededKeys.add(m.source_track_key);
        if (m.target_track_key) neededKeys.add(m.target_track_key);
      }
      const cacheMap = hydrateCatalogKeys(neededKeys);

      const items: TrackMappingDto[] = [];
      for (const m of pageRows) {
        const sourceTrack = toTrack(cacheMap.get(m.source_track_key));
        if (!sourceTrack) continue;
        const targetTrack = m.target_track_key ? toTrack(cacheMap.get(m.target_track_key)) : null;
        items.push({
          id: m.id,
          ruleId: m.rule_id,
          ruleName: ruleMap.get(m.rule_id) ?? m.rule_id,
          sourceTrack,
          targetTrack,
          status: m.status as MappingStatus,
          matchScore: m.match_score,
          matchReason: m.match_reason,
          lastSyncedAt: m.last_synced_at,
        });
      }

      if (!isPaginated) {
        return items;
      }
      return {
        items,
        total,
        page: safePage,
        pageSize: parsedPageSize,
        totalPages,
      };
    }

    // Search path: still push ruleId & status into SQL, and hydrate ONLY referenced catalog keys
    const conditions = [inArray(syncTrackMappings.ruleId, targetRuleIds)];
    if (status) {
      conditions.push(eq(syncTrackMappings.status, status));
    }
    const rows = ctx.db
      .select()
      .from(syncTrackMappings)
      .where(and(...conditions))
      .orderBy(desc(syncTrackMappings.lastSyncedAt))
      .all();

    const neededKeys = new Set<string>();
    for (const m of rows) {
      neededKeys.add(m.sourceTrackKey);
      if (m.targetTrackKey) neededKeys.add(m.targetTrackKey);
    }
    const cacheMap = hydrateCatalogKeys(neededKeys);

    const filtered: TrackMappingDto[] = [];
    for (const m of rows) {
      const sourceTrack = toTrack(cacheMap.get(m.sourceTrackKey));
      if (!sourceTrack) continue;
      const targetTrack = m.targetTrackKey ? toTrack(cacheMap.get(m.targetTrackKey)) : null;

      const hay = [
        sourceTrack.title,
        ...sourceTrack.artists,
        targetTrack?.title ?? '',
        ...(targetTrack?.artists ?? []),
        m.matchReason ?? '',
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(search)) continue;

      filtered.push({
        id: m.id,
        ruleId: m.ruleId,
        ruleName: ruleMap.get(m.ruleId) ?? m.ruleId,
        sourceTrack,
        targetTrack,
        status: m.status as MappingStatus,
        matchScore: m.matchScore,
        matchReason: m.matchReason,
        lastSyncedAt: m.lastSyncedAt,
      });

      if (!isPaginated && filtered.length >= maxItems) break;
    }

    if (!isPaginated) {
      return filtered;
    }

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / parsedPageSize));
    const safePage = Math.min(requestedPage, totalPages);
    const start = (safePage - 1) * parsedPageSize;
    return {
      items: filtered.slice(start, start + parsedPageSize),
      total,
      page: safePage,
      pageSize: parsedPageSize,
      totalPages,
    };
  });
}
