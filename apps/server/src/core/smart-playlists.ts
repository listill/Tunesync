import crypto from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import {
  SmartPlaylistFilterSchema,
  VideoMatchOptionsSchema,
  type CanonicalTrack,
  type CreateSmartPlaylistRuleInput,
  type LibraryTrackDto,
  type ParsedTransferTrack,
  type Platform,
  type SmartPlaylistFilter,
  type SmartPlaylistPreviewDto,
  type SmartPlaylistRuleDto,
  type SmartPlaylistRunResultDto,
  type SmartPlaylistRunTrackItemDto,
  type UpdateSmartPlaylistRuleInput,
  type VersionPolicy,
  type VideoMatchOptions,
} from '@tunesync/shared';
import {
  platformAccounts,
  smartPlaylistRules,
  type DbContext,
} from '../db/index.js';
import type { AdapterRegistry } from '../adapters/index.js';
import {
  buildLibraryIndex,
  classifyDurationBucket,
  type EnrichedLibraryEntry,
} from './library.js';
import type { PlaylistTransferService } from './playlist-transfer.js';
import type { SyncService } from './sync-engine.js';

export class SmartPlaylistError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 403 | 404 | 422 | 502 = 400,
  ) {
    super(message);
    this.name = 'SmartPlaylistError';
  }
}

function safeParseFilters(raw: string): SmartPlaylistFilter {
  try {
    const parsed = SmartPlaylistFilterSchema.safeParse(JSON.parse(raw));
    if (parsed.success) return parsed.data;
  } catch {
    // fall through
  }
  return {};
}

function safeParseVideoOptions(raw: string | null | undefined): VideoMatchOptions | null {
  if (!raw) return null;
  try {
    const parsed = VideoMatchOptionsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function isPublicOnlyAccountRow(platform: string, authMode: string): boolean {
  const supported =
    platform === 'qqmusic' ||
    platform === 'netease' ||
    platform === 'youtube_music' ||
    platform === 'deezer' ||
    platform === 'bilibili' ||
    platform === 'youtube';
  return supported && authMode === 'public_only';
}

export function filterEnrichedEntries(
  entries: EnrichedLibraryEntry[],
  filters: SmartPlaylistFilter,
): EnrichedLibraryEntry[] {
  const excludeArchived = filters.excludeArchived !== false;
  const excludeDead = filters.excludeDead !== false;
  const platforms = filters.platforms && filters.platforms.length > 0 ? new Set(filters.platforms) : null;
  const versionTypes =
    filters.versionTypes && filters.versionTypes.length > 0 ? new Set(filters.versionTypes) : null;
  const tags =
    filters.tags && filters.tags.length > 0
      ? filters.tags.map((t) => t.trim().toLowerCase()).filter(Boolean)
      : null;
  const tagMatchMode = filters.tagMatchMode ?? 'any';
  const languages =
    filters.languages && filters.languages.length > 0 ? new Set(filters.languages) : null;
  const decades = filters.decades && filters.decades.length > 0 ? new Set(filters.decades) : null;
  const durationBuckets =
    filters.durationBuckets && filters.durationBuckets.length > 0
      ? new Set(filters.durationBuckets)
      : null;
  const artists =
    filters.artists && filters.artists.length > 0
      ? filters.artists.map((a) => a.trim().toLowerCase()).filter(Boolean)
      : null;
  const ruleIds = filters.ruleIds && filters.ruleIds.length > 0 ? new Set(filters.ruleIds) : null;
  const qLower = filters.q?.trim().toLowerCase() || '';

  const matched = entries.filter((entry) => {
    const dto = entry.dto;
    if (excludeArchived && dto.archived) return false;
    if (excludeDead && dto.isDead) return false;
    if (filters.onlyStarred && !dto.starred) return false;

    if (platforms) {
      let ok = false;
      for (const p of platforms) {
        if (entry.platforms.has(p)) {
          ok = true;
          break;
        }
      }
      if (!ok) return false;
    }

    if (versionTypes) {
      let ok = false;
      for (const vt of versionTypes) {
        if (entry.versionTypes.has(vt) || dto.versionType === vt) {
          ok = true;
          break;
        }
      }
      if (!ok) return false;
    }

    if (tags) {
      const entryTagsLower = new Set(dto.tags.map((t) => t.toLowerCase()));
      if (tagMatchMode === 'all') {
        if (!tags.every((t) => entryTagsLower.has(t))) return false;
      } else {
        if (!tags.some((t) => entryTagsLower.has(t))) return false;
      }
    }

    if (languages && !languages.has(dto.language)) return false;
    if (decades && !decades.has(dto.decade)) return false;

    if (durationBuckets) {
      const bucket = classifyDurationBucket(dto.durationMs);
      if (!bucket || !durationBuckets.has(bucket)) return false;
    }

    if (artists) {
      const entryArtistsLower = dto.artists.map((a) => a.toLowerCase());
      const ok = artists.some((needle) =>
        entryArtistsLower.some((ea) => ea.includes(needle) || needle.includes(ea)),
      );
      if (!ok) return false;
    }

    if (ruleIds) {
      let ok = false;
      for (const rid of ruleIds) {
        if (entry.ruleIds.has(rid)) {
          ok = true;
          break;
        }
      }
      if (!ok) return false;
    }

    if (qLower && !entry.searchHaystack.includes(qLower)) return false;

    return true;
  });

  const sort = filters.sort ?? 'recent';
  matched.sort((a, b) => {
    switch (sort) {
      case 'title':
        return a.dto.title.localeCompare(b.dto.title);
      case 'artist':
        return (a.dto.artists[0] ?? '').localeCompare(b.dto.artists[0] ?? '');
      case 'duration':
        return (b.dto.durationMs ?? 0) - (a.dto.durationMs ?? 0);
      case 'starred': {
        const starDiff = Number(b.dto.starred) - Number(a.dto.starred);
        if (starDiff !== 0) return starDiff;
        return b.dto.updatedAt - a.dto.updatedAt;
      }
      case 'platforms': {
        const pDiff = b.dto.mappedPlatforms.length - a.dto.mappedPlatforms.length;
        if (pDiff !== 0) return pDiff;
        return b.dto.updatedAt - a.dto.updatedAt;
      }
      case 'recent':
      default:
        return b.dto.updatedAt - a.dto.updatedAt;
    }
  });

  return matched;
}

export function previewSmartPlaylistTracks(
  ctx: DbContext,
  filters: SmartPlaylistFilter,
  limitOverride?: number,
): SmartPlaylistPreviewDto {
  const index = buildLibraryIndex(ctx);
  const matched = filterEnrichedEntries(index.entries, filters);
  const cap = Math.max(1, Math.min(500, limitOverride ?? filters.maxTracks ?? 200));
  const sliced = matched.slice(0, cap).map((e) => e.dto);
  return {
    totalMatched: matched.length,
    cappedCount: sliced.length,
    tracks: sliced,
  };
}

function findDirectTargetVariant(
  track: LibraryTrackDto,
  targetPlatform: Platform,
  desiredVersions?: Set<string> | null,
): { trackId: string; canonical: CanonicalTrack } | null {
  const candidates: Array<{
    platform: Platform;
    trackId: string;
    title: string;
    artists: string[];
    album?: string;
    durationMs?: number;
    isrc?: string;
    coverUrl?: string;
    externalUrl?: string;
    versionType: string;
  }> = [
    {
      platform: track.platform,
      trackId: track.trackId,
      title: track.title,
      artists: track.artists,
      album: track.album,
      durationMs: track.durationMs,
      isrc: track.isrc,
      coverUrl: track.coverUrl,
      externalUrl: track.externalUrl,
      versionType: track.versionType,
    },
    ...(track.otherVersions ?? []).map((v) => ({
      platform: v.platform,
      trackId: v.trackId,
      title: v.title,
      artists: v.artists,
      album: v.album,
      durationMs: v.durationMs,
      isrc: v.isrc,
      coverUrl: v.coverUrl,
      externalUrl: v.externalUrl,
      versionType: v.versionType,
    })),
  ];

  const onTarget = candidates.filter((c) => c.platform === targetPlatform);
  if (onTarget.length === 0) return null;

  const picked =
    (desiredVersions && desiredVersions.size > 0
      ? onTarget.find((c) => desiredVersions.has(c.versionType))
      : null) ?? onTarget[0]!;

  return {
    trackId: picked.trackId,
    canonical: {
      platform: picked.platform,
      trackId: picked.trackId,
      title: picked.title,
      artists: picked.artists,
      album: picked.album,
      durationMs: picked.durationMs,
      isrc: picked.isrc,
      coverUrl: picked.coverUrl,
      externalUrl: picked.externalUrl,
    },
  };
}

export class SmartPlaylistService {
  private readonly runningRules = new Set<string>();

  constructor(
    private readonly ctx: DbContext,
    private readonly adapters: AdapterRegistry,
    private readonly syncService: SyncService,
    private readonly transferService: PlaylistTransferService,
  ) {}

  private toDto(
    row: typeof smartPlaylistRules.$inferSelect,
    accountMap: Map<string, { id: string; displayName: string; platform: Platform }>,
    libraryEntries?: EnrichedLibraryEntry[],
  ): SmartPlaylistRuleDto {
    const acc = accountMap.get(row.targetAccountId);
    const filters = safeParseFilters(row.filtersJson);
    const matchedCountPreview = libraryEntries
      ? Math.min(filterEnrichedEntries(libraryEntries, filters).length, filters.maxTracks ?? 200)
      : undefined;

    return {
      id: row.id,
      name: row.name,
      description: row.description ?? null,
      filters,
      targetAccountId: row.targetAccountId,
      targetAccountName: acc?.displayName ?? row.targetAccountId,
      targetPlatform: acc?.platform ?? 'spotify',
      targetPlaylistId: row.targetPlaylistId,
      targetPlaylistName: row.targetPlaylistName ?? null,
      syncMode: row.syncMode === 'MIRROR' ? 'MIRROR' : 'APPEND_ONLY',
      versionPolicy: (row.versionPolicy as VersionPolicy) || 'PREFER_STUDIO',
      videoOptions: safeParseVideoOptions(row.videoOptionsJson),
      pollIntervalMinutes: row.pollIntervalMinutes,
      enabled: Boolean(row.enabled),
      ...(matchedCountPreview !== undefined ? { matchedCountPreview } : {}),
      lastRunAt: row.lastRunAt ?? null,
      lastMatchedCount: row.lastMatchedCount,
      lastAddedCount: row.lastAddedCount,
      lastRemovedCount: row.lastRemovedCount,
      lastStatus: (row.lastStatus as 'SUCCESS' | 'PARTIAL' | 'FAILED' | null) ?? null,
      lastError: row.lastError ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  private loadAccountMap(): Map<string, { id: string; displayName: string; platform: Platform }> {
    const rows = this.ctx.db.select().from(platformAccounts).all();
    const map = new Map<string, { id: string; displayName: string; platform: Platform }>();
    for (const r of rows) {
      map.set(r.id, {
        id: r.id,
        displayName: r.displayName,
        platform: r.platform as Platform,
      });
    }
    return map;
  }

  listRules(includePreviewCounts = true): SmartPlaylistRuleDto[] {
    const rows = this.ctx.db
      .select()
      .from(smartPlaylistRules)
      .orderBy(desc(smartPlaylistRules.createdAt))
      .all();
    const accountMap = this.loadAccountMap();
    const libraryEntries = includePreviewCounts && rows.length > 0
      ? buildLibraryIndex(this.ctx).entries
      : undefined;
    return rows.map((row) => this.toDto(row, accountMap, libraryEntries));
  }

  getRule(id: string): SmartPlaylistRuleDto | null {
    const row = this.ctx.db
      .select()
      .from(smartPlaylistRules)
      .where(eq(smartPlaylistRules.id, id))
      .get();
    if (!row) return null;
    const accountMap = this.loadAccountMap();
    const libraryEntries = buildLibraryIndex(this.ctx).entries;
    return this.toDto(row, accountMap, libraryEntries);
  }

  async createRule(input: CreateSmartPlaylistRuleInput): Promise<SmartPlaylistRuleDto> {
    const accountRow = this.ctx.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.id, input.targetAccountId))
      .get();
    if (!accountRow) {
      throw new SmartPlaylistError('目标平台账号不存在', 404);
    }
    if (isPublicOnlyAccountRow(accountRow.platform, accountRow.authMode)) {
      throw new SmartPlaylistError('公开只读模式账号无法作为智能动态歌单的写入目标', 403);
    }

    let targetPlaylistId = input.targetPlaylistId?.trim() || '';
    let targetPlaylistName = input.targetPlaylistName?.trim() || null;

    if (!targetPlaylistId && input.createPlaylistName?.trim()) {
      const targetCtx = this.syncService.loadAccountContext(accountRow.id);
      const adapter = this.adapters.get(targetCtx.platform);
      if (!adapter.createPlaylist) {
        throw new SmartPlaylistError(`目标平台 ${targetCtx.platform} 不支持自动创建歌单`, 400);
      }
      const created = await adapter.createPlaylist(targetCtx, {
        name: input.createPlaylistName.trim(),
        description: input.description?.trim() || 'Auto-managed by Tunesync Smart Playlist',
      });
      targetPlaylistId = created.id;
      targetPlaylistName = created.name || input.createPlaylistName.trim();
    }

    if (!targetPlaylistId) {
      throw new SmartPlaylistError('请选择目标歌单或输入新建歌单名称', 400);
    }

    const now = Date.now();
    const id = `smart_${crypto.randomBytes(8).toString('hex')}`;
    const normalizedFilters = SmartPlaylistFilterSchema.parse(input.filters ?? {});
    const syncMode = input.syncMode ?? 'APPEND_ONLY';
    const versionPolicy =
      input.versionPolicy ??
      (normalizedFilters.versionTypes?.length === 1 && normalizedFilters.versionTypes[0] === 'LIVE'
        ? 'PREFER_LIVE'
        : 'PREFER_STUDIO');

    this.ctx.db
      .insert(smartPlaylistRules)
      .values({
        id,
        name: input.name.trim(),
        description: input.description?.trim() || null,
        filtersJson: JSON.stringify(normalizedFilters),
        targetAccountId: accountRow.id,
        targetPlaylistId,
        targetPlaylistName,
        syncMode,
        versionPolicy,
        videoOptionsJson: input.videoOptions ? JSON.stringify(input.videoOptions) : null,
        pollIntervalMinutes: input.pollIntervalMinutes ?? 360,
        enabled: input.enabled !== false,
        lastRunAt: null,
        lastMatchedCount: 0,
        lastAddedCount: 0,
        lastRemovedCount: 0,
        lastStatus: null,
        lastError: null,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const createdDto = this.getRule(id);
    if (!createdDto) {
      throw new SmartPlaylistError('创建智能歌单规则失败', 502);
    }
    return createdDto;
  }

  updateRule(id: string, input: UpdateSmartPlaylistRuleInput): SmartPlaylistRuleDto {
    const existing = this.ctx.db
      .select()
      .from(smartPlaylistRules)
      .where(eq(smartPlaylistRules.id, id))
      .get();
    if (!existing) {
      throw new SmartPlaylistError('智能动态歌单规则不存在', 404);
    }

    if (input.targetAccountId) {
      const accountRow = this.ctx.db
        .select()
        .from(platformAccounts)
        .where(eq(platformAccounts.id, input.targetAccountId))
        .get();
      if (!accountRow) {
        throw new SmartPlaylistError('目标平台账号不存在', 404);
      }
      if (isPublicOnlyAccountRow(accountRow.platform, accountRow.authMode)) {
        throw new SmartPlaylistError('公开只读模式账号无法作为智能动态歌单的写入目标', 403);
      }
    }

    const patch: Partial<typeof smartPlaylistRules.$inferInsert> = {
      updatedAt: Date.now(),
    };
    if (input.name !== undefined) patch.name = input.name.trim();
    if (input.description !== undefined) patch.description = input.description?.trim() || null;
    if (input.filters !== undefined) {
      patch.filtersJson = JSON.stringify(SmartPlaylistFilterSchema.parse(input.filters));
    }
    if (input.targetAccountId !== undefined) patch.targetAccountId = input.targetAccountId;
    if (input.targetPlaylistId !== undefined) patch.targetPlaylistId = input.targetPlaylistId;
    if (input.targetPlaylistName !== undefined) {
      patch.targetPlaylistName = input.targetPlaylistName?.trim() || null;
    }
    if (input.syncMode !== undefined) patch.syncMode = input.syncMode;
    if (input.versionPolicy !== undefined) patch.versionPolicy = input.versionPolicy;
    if (input.videoOptions !== undefined) {
      patch.videoOptionsJson = input.videoOptions ? JSON.stringify(input.videoOptions) : null;
    }
    if (input.pollIntervalMinutes !== undefined) {
      patch.pollIntervalMinutes = input.pollIntervalMinutes;
    }
    if (input.enabled !== undefined) patch.enabled = input.enabled;

    this.ctx.db
      .update(smartPlaylistRules)
      .set(patch)
      .where(eq(smartPlaylistRules.id, id))
      .run();

    const updated = this.getRule(id);
    if (!updated) {
      throw new SmartPlaylistError('更新智能歌单规则失败', 502);
    }
    return updated;
  }

  deleteRule(id: string): boolean {
    const existing = this.ctx.db
      .select({ id: smartPlaylistRules.id })
      .from(smartPlaylistRules)
      .where(eq(smartPlaylistRules.id, id))
      .get();
    if (!existing) return false;
    this.ctx.db.delete(smartPlaylistRules).where(eq(smartPlaylistRules.id, id)).run();
    return true;
  }

  async runRule(
    id: string,
    options: { dryRun?: boolean } = {},
  ): Promise<SmartPlaylistRunResultDto> {
    const dryRun = Boolean(options.dryRun);
    const row = this.ctx.db
      .select()
      .from(smartPlaylistRules)
      .where(eq(smartPlaylistRules.id, id))
      .get();
    if (!row) {
      throw new SmartPlaylistError('智能动态歌单规则不存在', 404);
    }
    if (!dryRun && this.runningRules.has(id)) {
      throw new SmartPlaylistError('该智能动态歌单正在同步中，请稍后再试', 400);
    }

    if (!dryRun) {
      this.runningRules.add(id);
    }

    const filters = safeParseFilters(row.filtersJson);
    const videoOptions = safeParseVideoOptions(row.videoOptionsJson);
    const versionPolicy = (row.versionPolicy as VersionPolicy) || 'PREFER_STUDIO';
    const syncMode = row.syncMode === 'MIRROR' ? 'MIRROR' : 'APPEND_ONLY';

    try {
      const targetAccount = this.syncService.loadAccountContext(row.targetAccountId);
      const adapter = this.adapters.get(targetAccount.platform);

      const preview = previewSmartPlaylistTracks(this.ctx, filters);
      const existingTargetTracks = await adapter.getPlaylistTracks(
        targetAccount,
        row.targetPlaylistId,
      );
      const existingTargetIdSet = new Set(existingTargetTracks.map((t) => t.trackId));
      const desiredVersionSet =
        filters.versionTypes && filters.versionTypes.length > 0
          ? new Set<string>(filters.versionTypes)
          : null;

      const items: SmartPlaylistRunTrackItemDto[] = [];
      const desiredTargetIds = new Set<string>();
      const toAddIds: string[] = [];
      const toAddSeen = new Set<string>();
      const needCrossMatch: Array<{ libraryTrack: LibraryTrackDto; transferTrack: ParsedTransferTrack }> =
        [];

      for (const libTrack of preview.tracks) {
        const direct = findDirectTargetVariant(libTrack, targetAccount.platform, desiredVersionSet);
        if (direct) {
          desiredTargetIds.add(direct.trackId);
          if (existingTargetIdSet.has(direct.trackId)) {
            items.push({
              sourceCacheKey: libTrack.cacheKey,
              title: libTrack.title,
              artists: libTrack.artists,
              action: 'ALREADY_EXISTS',
              targetTrack: direct.canonical,
              matchScore: 1,
              reason: 'Same-platform track already in target playlist',
            });
          } else {
            if (!toAddSeen.has(direct.trackId)) {
              toAddSeen.add(direct.trackId);
              toAddIds.push(direct.trackId);
            }
            items.push({
              sourceCacheKey: libTrack.cacheKey,
              title: libTrack.title,
              artists: libTrack.artists,
              action: 'ADD',
              targetTrack: direct.canonical,
              matchScore: 1,
              reason: 'Direct same-platform variant from library',
            });
          }
        } else {
          needCrossMatch.push({
            libraryTrack: libTrack,
            transferTrack: {
              index: needCrossMatch.length,
              title: libTrack.title,
              artists: libTrack.artists,
              album: libTrack.album,
              durationMs: libTrack.durationMs,
              isrc: libTrack.isrc,
              sourcePlatform: libTrack.platform,
              sourceTrackId: libTrack.trackId,
            },
          });
        }
      }

      if (needCrossMatch.length > 0) {
        const matchRes = await this.transferService.matchTransferTracks({
          targetAccountId: row.targetAccountId,
          targetPlaylistId: row.targetPlaylistId,
          tracks: needCrossMatch.map((entry) => entry.transferTrack),
          versionPolicy,
          ...(videoOptions ? { videoOptions } : {}),
        });

        for (let i = 0; i < needCrossMatch.length; i += 1) {
          const libTrack = needCrossMatch[i]!.libraryTrack;
          const matchedItem = matchRes.items[i];
          const chosen = matchedItem?.selectedCandidate ?? null;

          if (matchedItem?.status === 'ALREADY_EXISTS' && chosen) {
            desiredTargetIds.add(chosen.track.trackId);
            items.push({
              sourceCacheKey: libTrack.cacheKey,
              title: libTrack.title,
              artists: libTrack.artists,
              action: 'ALREADY_EXISTS',
              targetTrack: chosen.track,
              matchScore: chosen.score,
              reason: matchedItem.reason,
            });
          } else if (
            matchedItem &&
            (matchedItem.status === 'MATCHED' ||
              (matchedItem.status === 'NEEDS_REVIEW' && chosen && chosen.score >= 0.72)) &&
            chosen
          ) {
            desiredTargetIds.add(chosen.track.trackId);
            if (existingTargetIdSet.has(chosen.track.trackId)) {
              items.push({
                sourceCacheKey: libTrack.cacheKey,
                title: libTrack.title,
                artists: libTrack.artists,
                action: 'ALREADY_EXISTS',
                targetTrack: chosen.track,
                matchScore: chosen.score,
                reason: matchedItem.reason,
              });
            } else {
              if (!toAddSeen.has(chosen.track.trackId)) {
                toAddSeen.add(chosen.track.trackId);
                toAddIds.push(chosen.track.trackId);
              }
              items.push({
                sourceCacheKey: libTrack.cacheKey,
                title: libTrack.title,
                artists: libTrack.artists,
                action: 'ADD',
                targetTrack: chosen.track,
                matchScore: chosen.score,
                reason: matchedItem.reason,
              });
            }
          } else {
            items.push({
              sourceCacheKey: libTrack.cacheKey,
              title: libTrack.title,
              artists: libTrack.artists,
              action: 'NOT_FOUND',
              targetTrack: chosen?.track ?? null,
              matchScore: chosen?.score,
              reason: matchedItem?.reason ?? 'No confident match found on target platform',
            });
          }
        }
      }

      // MIRROR mode removals with 30% safety circuit breaker
      let toRemoveIds: string[] = [];
      let circuitBreakerTripped = false;
      if (syncMode === 'MIRROR') {
        const removeCandidates = existingTargetTracks.filter(
          (t) => !desiredTargetIds.has(t.trackId),
        );
        const ratio =
          existingTargetTracks.length > 0
            ? removeCandidates.length / existingTargetTracks.length
            : 0;
        if (existingTargetTracks.length >= 5 && ratio > 0.3) {
          circuitBreakerTripped = true;
        } else {
          toRemoveIds = removeCandidates.map((t) => t.trackId);
          for (const rem of removeCandidates) {
            items.push({
              sourceCacheKey: `${targetAccount.platform}:${rem.trackId}`,
              title: rem.title,
              artists: rem.artists,
              action: 'REMOVE',
              targetTrack: rem,
              reason: 'No longer satisfies smart playlist criteria',
            });
          }
        }
      }

      if (!dryRun) {
        if (toAddIds.length > 0) {
          await adapter.addTracks(targetAccount, row.targetPlaylistId, toAddIds);
        }
        if (toRemoveIds.length > 0 && adapter.removeTracks) {
          await adapter.removeTracks(targetAccount, row.targetPlaylistId, toRemoveIds);
        }
      }

      const addedCount = items.filter((it) => it.action === 'ADD').length;
      const alreadyExistsCount = items.filter((it) => it.action === 'ALREADY_EXISTS').length;
      const notFoundCount = items.filter((it) => it.action === 'NOT_FOUND').length;
      const removedCount = items.filter((it) => it.action === 'REMOVE').length;
      const status: 'SUCCESS' | 'PARTIAL' =
        notFoundCount > 0 || circuitBreakerTripped ? 'PARTIAL' : 'SUCCESS';
      const finishedAt = Date.now();

      const message = dryRun
        ? `试运行完成：命中曲库 ${preview.cappedCount} 首，预计新增 ${addedCount} 首、已存在 ${alreadyExistsCount} 首、未匹配 ${notFoundCount} 首${removedCount > 0 ? `、移除 ${removedCount} 首` : ''}${circuitBreakerTripped ? '（已触发 30% 防误删熔断）' : ''}`
        : `同步完成：命中曲库 ${preview.cappedCount} 首，新增 ${addedCount} 首、跳过已存在 ${alreadyExistsCount} 首、未匹配 ${notFoundCount} 首${removedCount > 0 ? `、移除 ${removedCount} 首` : ''}${circuitBreakerTripped ? '（已触发 30% 防误删熔断）' : ''}`;

      if (!dryRun) {
        this.ctx.db
          .update(smartPlaylistRules)
          .set({
            lastRunAt: finishedAt,
            lastMatchedCount: preview.cappedCount,
            lastAddedCount: addedCount,
            lastRemovedCount: removedCount,
            lastStatus: status,
            lastError: circuitBreakerTripped ? '30% delete circuit breaker tripped' : null,
            updatedAt: finishedAt,
          })
          .where(eq(smartPlaylistRules.id, id))
          .run();
      }

      return {
        ruleId: row.id,
        ruleName: row.name,
        dryRun,
        status,
        totalLibraryMatched: preview.totalMatched,
        addedCount,
        alreadyExistsCount,
        notFoundCount,
        removedCount,
        ...(circuitBreakerTripped ? { circuitBreakerTripped: true } : {}),
        items,
        message,
        finishedAt,
      };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (!dryRun) {
        this.ctx.db
          .update(smartPlaylistRules)
          .set({
            lastRunAt: Date.now(),
            lastStatus: 'FAILED',
            lastError: errMsg,
            updatedAt: Date.now(),
          })
          .where(eq(smartPlaylistRules.id, id))
          .run();
      }
      throw err;
    } finally {
      if (!dryRun) {
        this.runningRules.delete(id);
      }
    }
  }
}
