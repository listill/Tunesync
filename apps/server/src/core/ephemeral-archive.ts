import crypto from 'node:crypto';
import { desc, eq } from 'drizzle-orm';
import type {
  CreateEphemeralArchiveInput,
  EphemeralArchiveOverviewDto,
  EphemeralArchiveRuleDto,
  EphemeralPlaylistCandidateDto,
  EphemeralPlaylistKind,
  Platform,
  PlaylistSummary,
  SyncRunStatus,
} from '@tunesync/shared';
import {
  platformAccounts,
  syncRules,
  syncRuns,
  syncTrackMappings,
  type DbContext,
} from '../db/index.js';
import {
  extractDeezerPlaylistId,
  extractNetEasePlaylistId,
  extractQobuzPlaylistId,
  extractQQPlaylistId,
  extractTidalPlaylistId,
  extractYouTubeMusicPlaylistId,
  type AdapterRegistry,
} from '../adapters/index.js';
import { NETEASE_DAILY_RECOMMEND_PLAYLIST_ID } from '../adapters/netease.js';
import type { SyncScheduler } from './scheduler.js';
import type { SyncService } from './sync-engine.js';

export class EphemeralArchiveError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 403 | 404 | 502 = 400,
  ) {
    super(message);
    this.name = 'EphemeralArchiveError';
  }
}

const EPHEMERAL_NOTE_RE = /\[ephemeral-archive:([A-Z_]+)\]/;

export function parseEphemeralKindFromNotes(
  notes: string | null | undefined,
  sourcePlaylistId?: string,
): EphemeralPlaylistKind | null {
  if (notes) {
    const match = notes.match(EPHEMERAL_NOTE_RE);
    if (match?.[1]) {
      const k = match[1] as EphemeralPlaylistKind;
      if (
        k === 'DAILY_RECOMMEND' ||
        k === 'DISCOVER_WEEKLY' ||
        k === 'RELEASE_RADAR' ||
        k === 'MIX_ROTATING' ||
        k === 'CUSTOM'
      ) {
        return k;
      }
    }
  }
  if (sourcePlaylistId === NETEASE_DAILY_RECOMMEND_PLAYLIST_ID) {
    return 'DAILY_RECOMMEND';
  }
  return null;
}

export function classifyEphemeralPlaylist(
  platform: Platform,
  playlist: PlaylistSummary,
): {
  kind: EphemeralPlaylistKind;
  cadence: 'daily' | 'weekly';
  recommendedPollMinutes: number;
} | null {
  const name = (playlist.name ?? '').trim();
  const id = (playlist.id ?? '').trim();
  const owner = (playlist.ownerName ?? '').trim().toLowerCase();
  const lower = name.toLowerCase();

  if (id === NETEASE_DAILY_RECOMMEND_PLAYLIST_ID) {
    return { kind: 'DAILY_RECOMMEND', cadence: 'daily', recommendedPollMinutes: 720 };
  }

  if (id === 'ephemeral:flow' || /^deezer\s*flow$/i.test(name)) {
    return { kind: 'DAILY_RECOMMEND', cadence: 'daily', recommendedPollMinutes: 720 };
  }

  // Discover Weekly / 每周发现 / Weekly Discovery / YouTube 探索合辑
  if (
    /discover\s*weekly|每周发现|每周推荐|discover\s*mix|探索合辑|monday\s*discovery|weekly\s*discovery/i.test(
      name,
    )
  ) {
    return { kind: 'DISCOVER_WEEKLY', cadence: 'weekly', recommendedPollMinutes: 1440 };
  }

  // Release Radar / 新歌雷达 / 私人雷达 / New Release Mix / Apple Music 每周新歌精选
  if (
    /release\s*radar|新歌雷达|私人雷达|new\s*release\s*mix|新歌合辑|new\s*music\s*mix|每周新歌|friday\s*releases|my\s*new\s*arrivals/i.test(
      name,
    )
  ) {
    return { kind: 'RELEASE_RADAR', cadence: 'weekly', recommendedPollMinutes: 1440 };
  }

  // Daily Recommendations / Daily Mix / Daylist / 每日30首 / 猜你喜欢
  if (
    /每日推荐|每日\s*30\s*首|猜你喜欢|daily\s*mix|daylist|my\s*daily\s*discovery|daily\s*discovery|每日精选/i.test(
      name,
    )
  ) {
    return { kind: 'DAILY_RECOMMEND', cadence: 'daily', recommendedPollMinutes: 720 };
  }

  // Rotating algorithmic mixes (Apple Music Favorites/Chill/Get Up/Heavy Rotation/Friends + YTM Supermix/My Mix/Replay/Archive)
  if (
    /on\s*repeat|repeat\s*rewind|favorites?\s*mix|最爱精选|chill\s*mix|放松精选|get\s*up!\s*mix|活力精选|heavy\s*rotation|重度循环|friends\s*mix|朋友在听|my\s*supermix|超级合辑|my\s*mix\s*\d*|我的合辑|replay\s*mix|重播合辑|archive\s*mix|回顾合辑|心动模式/i.test(
      name,
    )
  ) {
    return { kind: 'MIX_ROTATING', cadence: 'weekly', recommendedPollMinutes: 1440 };
  }

  // Platform-specific official algorithmic IDs / owners
  if (
    platform === 'apple_music' &&
    id.startsWith('pl.pm-')
  ) {
    return { kind: 'MIX_ROTATING', cadence: 'weekly', recommendedPollMinutes: 1440 };
  }

  if (
    platform === 'youtube_music' &&
    (/^(?:RDTMAK|RDCLAK|RDAMPL|RDAMVM)/i.test(id) || /mix|合辑|radar|discover/i.test(lower))
  ) {
    return { kind: 'MIX_ROTATING', cadence: 'weekly', recommendedPollMinutes: 1440 };
  }

  if (
    platform === 'spotify' &&
    owner === 'spotify' &&
    /mix|radar|discover|repeat|weekly|daily/i.test(lower)
  ) {
    return { kind: 'MIX_ROTATING', cadence: 'weekly', recommendedPollMinutes: 1440 };
  }

  return null;
}

const SCAN_PLATFORMS = new Set<Platform>([
  'spotify',
  'netease',
  'qqmusic',
  'apple_music',
  'youtube_music',
  'tidal',
  'deezer',
  'qobuz',
]);

function normalizeEphemeralSourceId(platform: Platform, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('ephemeral:')) return trimmed;
  if (platform === 'spotify') {
    const m =
      trimmed.match(/spotify\.com\/playlist\/([A-Za-z0-9]+)/i) ??
      trimmed.match(/^spotify:playlist:([A-Za-z0-9]+)$/i);
    return m?.[1] ?? trimmed;
  }
  if (platform === 'apple_music') {
    const m = trimmed.match(/\/playlist\/(?:[^/]+\/)?((?:p|pl)\.[A-Za-z0-9._-]+)/i);
    return m?.[1] ?? trimmed;
  }
  if (platform === 'qqmusic') return extractQQPlaylistId(trimmed);
  if (platform === 'netease') return extractNetEasePlaylistId(trimmed);
  if (platform === 'youtube_music') return extractYouTubeMusicPlaylistId(trimmed);
  if (platform === 'deezer') return extractDeezerPlaylistId(trimmed);
  if (platform === 'tidal') return extractTidalPlaylistId(trimmed);
  if (platform === 'qobuz') return extractQobuzPlaylistId(trimmed);
  return trimmed;
}

function isPublicOnlyAccount(platform: string, authMode: string): boolean {
  const supported =
    platform === 'qqmusic' ||
    platform === 'netease' ||
    platform === 'youtube_music' ||
    platform === 'deezer' ||
    platform === 'bilibili' ||
    platform === 'youtube';
  return supported && authMode === 'public_only';
}

export function listEphemeralArchiveRules(ctx: DbContext): EphemeralArchiveRuleDto[] {
  const allRules = ctx.db
    .select()
    .from(syncRules)
    .orderBy(desc(syncRules.createdAt))
    .all();

  const archiveRules = allRules
    .map((rule) => ({
      rule,
      kind: parseEphemeralKindFromNotes(rule.notes, rule.sourcePlaylistId),
    }))
    .filter((entry): entry is { rule: typeof syncRules.$inferSelect; kind: EphemeralPlaylistKind } =>
      entry.kind !== null,
    );

  if (archiveRules.length === 0) return [];

  const accountRows = ctx.db.select().from(platformAccounts).all();
  const accountMap = new Map<string, { displayName: string; platform: Platform }>();
  for (const acc of accountRows) {
    accountMap.set(acc.id, {
      displayName: acc.displayName,
      platform: acc.platform as Platform,
    });
  }

  const ruleIdSet = new Set(archiveRules.map((e) => e.rule.id));
  const mappingRows = ctx.db.select().from(syncTrackMappings).all();
  const syncedCountByRule = new Map<string, number>();
  for (const m of mappingRows) {
    if (!ruleIdSet.has(m.ruleId)) continue;
    if (m.status === 'SYNCED' || m.status === 'DEGRADED') {
      syncedCountByRule.set(m.ruleId, (syncedCountByRule.get(m.ruleId) ?? 0) + 1);
    }
  }

  const runRows = ctx.db
    .select()
    .from(syncRuns)
    .orderBy(desc(syncRuns.startedAt))
    .all();
  const latestRunByRule = new Map<string, typeof syncRuns.$inferSelect>();
  for (const run of runRows) {
    if (!ruleIdSet.has(run.ruleId) || run.dryRun) continue;
    if (!latestRunByRule.has(run.ruleId)) {
      latestRunByRule.set(run.ruleId, run);
    }
  }

  return archiveRules.map(({ rule, kind }) => {
    const srcAcc = accountMap.get(rule.sourceAccountId);
    const tgtAcc = accountMap.get(rule.targetAccountId);
    const latestRun = latestRunByRule.get(rule.id);

    return {
      ruleId: rule.id,
      name: rule.name,
      ephemeralKind: kind,
      enabled: Boolean(rule.enabled),
      sourceAccountId: rule.sourceAccountId,
      sourceAccountName: srcAcc?.displayName ?? rule.sourceAccountId,
      sourcePlatform: srcAcc?.platform ?? 'spotify',
      sourcePlaylistId: rule.sourcePlaylistId,
      sourcePlaylistName: rule.sourcePlaylistName ?? null,
      targetAccountId: rule.targetAccountId,
      targetAccountName: tgtAcc?.displayName ?? rule.targetAccountId,
      targetPlatform: tgtAcc?.platform ?? 'spotify',
      targetPlaylistId: rule.targetPlaylistId,
      targetPlaylistName: rule.targetPlaylistName ?? null,
      pollIntervalMinutes: rule.pollIntervalMinutes,
      archivedTracksCount: syncedCountByRule.get(rule.id) ?? 0,
      lastRunAt: latestRun?.finishedAt ?? latestRun?.startedAt ?? null,
      lastRunStatus: (latestRun?.status as SyncRunStatus | undefined) ?? null,
      lastAddedCount: latestRun?.addedCount ?? 0,
      createdAt: rule.createdAt,
    };
  });
}

export async function discoverEphemeralOverview(
  ctx: DbContext,
  adapters: AdapterRegistry,
  syncService: SyncService,
  options: { accountId?: string; scanAccounts?: boolean } = {},
): Promise<EphemeralArchiveOverviewDto> {
  const archives = listEphemeralArchiveRules(ctx);
  const allRules = ctx.db.select().from(syncRules).all();
  const existingBySourceKey = new Map<string, { id: string; name: string }>();
  for (const r of allRules) {
    if (r.syncMode === 'APPEND_ONLY') {
      existingBySourceKey.set(`${r.sourceAccountId}:${r.sourcePlaylistId}`, {
        id: r.id,
        name: r.name,
      });
    }
  }

  const candidates: EphemeralPlaylistCandidateDto[] = [];
  const warnings: string[] = [];

  if (options.scanAccounts !== false) {
    const accountRows = ctx.db.select().from(platformAccounts).all();
    const targetAccounts = accountRows.filter((row) => {
      if (options.accountId && row.id !== options.accountId) return false;
      if (!SCAN_PLATFORMS.has(row.platform as Platform)) return false;
      if (isPublicOnlyAccount(row.platform, row.authMode)) return false;
      return true;
    });

    await Promise.all(
      targetAccounts.map(async (accRow) => {
        const platform = accRow.platform as Platform;
        // Built-in NetEase Daily Recommendations virtual playlist (always available for Cookie accounts)
        if (platform === 'netease') {
          const existing = existingBySourceKey.get(
            `${accRow.id}:${NETEASE_DAILY_RECOMMEND_PLAYLIST_ID}`,
          );
          candidates.push({
            accountId: accRow.id,
            accountName: accRow.displayName,
            platform: 'netease',
            playlistId: NETEASE_DAILY_RECOMMEND_PLAYLIST_ID,
            playlistName: '每日推荐歌曲',
            description: '网易云音乐每日 06:00 刷新的个性日推歌单，定时增量归档防止错过好歌',
            ephemeralKind: 'DAILY_RECOMMEND',
            refreshCadence: 'daily',
            recommendedPollMinutes: 720,
            isVirtual: true,
            alreadyArchivedRuleId: existing?.id ?? null,
            alreadyArchivedRuleName: existing?.name ?? null,
          });
        }

        try {
          const accountCtx = syncService.loadAccountContext(accRow.id);
          const adapter = adapters.get(platform);
          const seenPlaylistIds = new Set<string>();

          // 1. Dedicated platform recommendation / ephemeral endpoints (Apple /me/recommendations, YTM FEmusic_home, QQ fav, Deezer Flow)
          if (adapter.listEphemeralPlaylists) {
            try {
              const dedicated = await adapter.listEphemeralPlaylists(accountCtx);
              for (const pl of dedicated) {
                if (!pl.id || seenPlaylistIds.has(pl.id)) continue;
                seenPlaylistIds.add(pl.id);
                const classified = classifyEphemeralPlaylist(platform, pl) ?? {
                  kind: 'MIX_ROTATING' as const,
                  cadence: 'weekly' as const,
                  recommendedPollMinutes: 1440,
                };
                const existing = existingBySourceKey.get(`${accRow.id}:${pl.id}`);
                candidates.push({
                  accountId: accRow.id,
                  accountName: accRow.displayName,
                  platform,
                  playlistId: pl.id,
                  playlistName: pl.name,
                  description: pl.description,
                  coverUrl: pl.coverUrl,
                  trackCount: pl.trackCount,
                  ephemeralKind: classified.kind,
                  refreshCadence: classified.cadence,
                  recommendedPollMinutes: classified.recommendedPollMinutes,
                  isVirtual: pl.id.startsWith('ephemeral:'),
                  alreadyArchivedRuleId: existing?.id ?? null,
                  alreadyArchivedRuleName: existing?.name ?? null,
                });
              }
            } catch {
              // Non-fatal: still scan user playlists below
            }
          }

          // 2. Scan user's saved / followed playlists (catches Spotify Discover Weekly / Release Radar, NetEase Radar, etc.)
          const playlists = await adapter.listUserPlaylists(accountCtx);
          for (const pl of playlists) {
            if (!pl.id || seenPlaylistIds.has(pl.id)) continue;
            const classified = classifyEphemeralPlaylist(platform, pl);
            if (!classified) continue;
            seenPlaylistIds.add(pl.id);
            const existing = existingBySourceKey.get(`${accRow.id}:${pl.id}`);
            candidates.push({
              accountId: accRow.id,
              accountName: accRow.displayName,
              platform,
              playlistId: pl.id,
              playlistName: pl.name,
              description: pl.description,
              coverUrl: pl.coverUrl,
              trackCount: pl.trackCount,
              ephemeralKind: classified.kind,
              refreshCadence: classified.cadence,
              recommendedPollMinutes: classified.recommendedPollMinutes,
              alreadyArchivedRuleId: existing?.id ?? null,
              alreadyArchivedRuleName: existing?.name ?? null,
            });
          }
        } catch (err) {
          warnings.push(
            `${accRow.displayName} (${platform}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }),
    );
  }

  // Sort: unarchived first, then daily -> discover weekly -> release radar -> mix
  const kindOrder: Record<EphemeralPlaylistKind, number> = {
    DAILY_RECOMMEND: 0,
    DISCOVER_WEEKLY: 1,
    RELEASE_RADAR: 2,
    MIX_ROTATING: 3,
    CUSTOM: 4,
  };
  candidates.sort((a, b) => {
    const aDone = a.alreadyArchivedRuleId ? 1 : 0;
    const bDone = b.alreadyArchivedRuleId ? 1 : 0;
    if (aDone !== bDone) return aDone - bDone;
    const ko = kindOrder[a.ephemeralKind] - kindOrder[b.ephemeralKind];
    if (ko !== 0) return ko;
    return a.playlistName.localeCompare(b.playlistName);
  });

  return {
    candidates,
    archives,
    warnings,
    scannedAt: Date.now(),
  };
}

export async function createEphemeralArchive(
  ctx: DbContext,
  adapters: AdapterRegistry,
  syncService: SyncService,
  scheduler: SyncScheduler,
  input: CreateEphemeralArchiveInput,
): Promise<EphemeralArchiveRuleDto> {
  const srcAccount = ctx.db
    .select()
    .from(platformAccounts)
    .where(eq(platformAccounts.id, input.sourceAccountId))
    .get();
  if (!srcAccount) {
    throw new EphemeralArchiveError('源平台账号不存在', 404);
  }

  const tgtAccount = ctx.db
    .select()
    .from(platformAccounts)
    .where(eq(platformAccounts.id, input.targetAccountId))
    .get();
  if (!tgtAccount) {
    throw new EphemeralArchiveError('目标平台账号不存在', 404);
  }
  if (isPublicOnlyAccount(tgtAccount.platform, tgtAccount.authMode)) {
    throw new EphemeralArchiveError('公开只读模式账号无法作为归档写入目标', 403);
  }

  let targetPlaylistId = input.targetPlaylistId?.trim() || '';
  let targetPlaylistName = input.targetPlaylistName?.trim() || null;

  if (!targetPlaylistId && input.createTargetPlaylistName?.trim()) {
    const targetCtx = syncService.loadAccountContext(tgtAccount.id);
    const adapter = adapters.get(targetCtx.platform);
    if (!adapter.createPlaylist) {
      throw new EphemeralArchiveError(`目标平台 ${targetCtx.platform} 不支持自动创建歌单`, 400);
    }
    const created = await adapter.createPlaylist(targetCtx, {
      name: input.createTargetPlaylistName.trim(),
      description: 'Auto-archived ephemeral playlist via Tunesync',
    });
    targetPlaylistId = created.id;
    targetPlaylistName = created.name || input.createTargetPlaylistName.trim();
  }

  if (!targetPlaylistId) {
    throw new EphemeralArchiveError('请选择目标永久歌单或输入要新建的归档歌单名称', 400);
  }

  const normalizedSourcePlaylistId = normalizeEphemeralSourceId(
    srcAccount.platform as Platform,
    input.sourcePlaylistId,
  );
  const kind: EphemeralPlaylistKind =
    input.ephemeralKind ??
    (normalizedSourcePlaylistId === NETEASE_DAILY_RECOMMEND_PLAYLIST_ID
      ? 'DAILY_RECOMMEND'
      : 'CUSTOM');
  const sourcePlaylistName =
    input.sourcePlaylistName?.trim() ||
    (normalizedSourcePlaylistId === NETEASE_DAILY_RECOMMEND_PLAYLIST_ID
      ? '每日推荐歌曲'
      : normalizedSourcePlaylistId);

  const ruleName =
    input.name?.trim() ||
    `${sourcePlaylistName} -> ${targetPlaylistName || targetPlaylistId}`;
  const defaultPoll = kind === 'DAILY_RECOMMEND' ? 720 : 1440;
  const pollIntervalMinutes = input.pollIntervalMinutes ?? defaultPoll;
  const ruleId = `eph_${crypto.randomBytes(8).toString('hex')}`;
  const now = Date.now();

  ctx.db
    .insert(syncRules)
    .values({
      id: ruleId,
      name: ruleName,
      sourceAccountId: srcAccount.id,
      sourcePlaylistId: normalizedSourcePlaylistId,
      sourcePlaylistName,
      extraSourcesJson: null,
      targetAccountId: tgtAccount.id,
      targetPlaylistId,
      targetPlaylistName,
      syncMode: 'APPEND_ONLY',
      versionPolicy: input.versionPolicy ?? 'PREFER_STUDIO',
      pollIntervalMinutes,
      enabled: input.enabled !== false,
      notes: `[ephemeral-archive:${kind}] Permanent incremental archive`,
      skipInstrumental: false,
      skipRemix: false,
      excludeKeywords: null,
      deleteCircuitRatio: 30,
      notFoundRetryDays: 7,
      videoOptionsJson: input.videoOptions ? JSON.stringify(input.videoOptions) : null,
      createdAt: now,
    })
    .run();

  if (input.enabled !== false) {
    scheduler.reloadRule(ruleId);
  }

  const created = listEphemeralArchiveRules(ctx).find((r) => r.ruleId === ruleId);
  if (!created) {
    throw new EphemeralArchiveError('创建时效歌单归档规则失败', 502);
  }
  return created;
}
