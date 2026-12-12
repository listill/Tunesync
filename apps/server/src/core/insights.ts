import { eq, inArray } from 'drizzle-orm';
import { DEFAULT_USER_ID, getCurrentUserId } from './user-context.js';
import {
  PlatformSchema,
  TrackVersionTypeSchema,
  type InsightsOverviewDto,
  type InsightsRange,
  type Platform,
  type TrackVersionType,
} from '@tunesync/shared';
import {
  deadTrackFindings,
  platformAccounts,
  syncRules,
  syncRuns,
  syncTrackMappings,
  trackCatalogCache,
  type DbContext,
} from '../db/index.js';

const CANONICAL_VERSION_ORDER: TrackVersionType[] = [
  'STUDIO',
  'LIVE',
  'ACOUSTIC',
  'REMIX',
  'INSTRUMENTAL',
  'UNKNOWN',
];

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function parsePlatform(value: string | null | undefined): Platform | null {
  if (!value) return null;
  const parsed = PlatformSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function normalizeVersionType(value: string | null | undefined): TrackVersionType {
  const parsed = TrackVersionTypeSchema.safeParse(value);
  return parsed.success ? parsed.data : 'UNKNOWN';
}

function parseArtistsJson(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((item): item is string => typeof item === 'string')
      .map((name) => name.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

function normalizeKeyPart(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function formatLocalDateKey(ts: number): string {
  const d = new Date(ts);
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function buildRecentDateKeys(now: number, days: number): {
  dateKeys: string[];
  cutoffMs: number;
} {
  const anchor = new Date(now);
  const baseYear = anchor.getFullYear();
  const baseMonth = anchor.getMonth();
  const baseDate = anchor.getDate();

  const dateKeys: string[] = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const d = new Date(baseYear, baseMonth, baseDate - offset);
    dateKeys.push(formatLocalDateKey(d.getTime()));
  }

  const cutoffMs = new Date(baseYear, baseMonth, baseDate - (days - 1)).getTime();
  return { dateKeys, cutoffMs };
}

function parseExtraSourceAccountIds(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const ids: string[] = [];
    for (const item of parsed) {
      if (item && typeof item === 'object' && 'accountId' in item) {
        const accountId = (item as { accountId?: unknown }).accountId;
        if (typeof accountId === 'string' && accountId.trim()) {
          ids.push(accountId.trim());
        }
      }
    }
    return ids;
  } catch {
    return [];
  }
}

interface PlatformAccumulator {
  platform: Platform;
  cachedTracks: number;
  totalMappings: number;
  synced: number;
  degraded: number;
  needsReview: number;
  notFound: number;
  openDeadTracks: number;
}

interface ArtistAccumulator {
  displayCounts: Map<string, number>;
  trackKeys: Set<string>;
  platforms: Set<Platform>;
}

interface DailyRunAccumulator {
  date: string;
  runs: number;
  successRuns: number;
  failedRuns: number;
  addedTracks: number;
  completedDurationTotalMs: number;
  completedRuns: number;
}

export function computeInsightsOverview(
  ctx: DbContext,
  range: InsightsRange = '30d',
): InsightsOverviewDto {
  const now = Date.now();

  const uid = getCurrentUserId();
  const accounts = ctx.db
    .select()
    .from(platformAccounts)
    .where(eq(platformAccounts.userId, uid))
    .all();
  const rules = ctx.db
    .select()
    .from(syncRules)
    .where(eq(syncRules.userId, uid))
    .all();
  const ownedRuleIds = rules.map((r) => r.id);
  const ownedAccountIds = accounts.map((a) => a.id);
  const mappings =
    ownedRuleIds.length > 0
      ? ctx.db
          .select()
          .from(syncTrackMappings)
          .where(inArray(syncTrackMappings.ruleId, ownedRuleIds))
          .all()
      : [];
  const deadFindings =
    ownedAccountIds.length > 0
      ? ctx.db
          .select()
          .from(deadTrackFindings)
          .where(inArray(deadTrackFindings.accountId, ownedAccountIds))
          .all()
      : [];
  const allRuns =
    ownedRuleIds.length > 0
      ? ctx.db
          .select()
          .from(syncRuns)
          .where(inArray(syncRuns.ruleId, ownedRuleIds))
          .all()
      : [];
  const allCacheRows = ctx.db.select().from(trackCatalogCache).all();
  let cacheRows = allCacheRows;
  if (uid !== DEFAULT_USER_ID) {
    const ownedTrackKeys = new Set<string>();
    for (const m of mappings) {
      ownedTrackKeys.add(m.sourceTrackKey);
      if (m.targetTrackKey) ownedTrackKeys.add(m.targetTrackKey);
    }
    cacheRows = allCacheRows.filter((c) => ownedTrackKeys.has(c.cacheKey));
  }

  const accountPlatformMap = new Map<string, Platform>();
  const platformStats = new Map<Platform, PlatformAccumulator>();

  const ensurePlatform = (platform: Platform): PlatformAccumulator => {
    let acc = platformStats.get(platform);
    if (!acc) {
      acc = {
        platform,
        cachedTracks: 0,
        totalMappings: 0,
        synced: 0,
        degraded: 0,
        needsReview: 0,
        notFound: 0,
        openDeadTracks: 0,
      };
      platformStats.set(platform, acc);
    }
    return acc;
  };

  let activeAccounts = 0;
  for (const account of accounts) {
    if (account.healthStatus === 'ACTIVE') {
      activeAccounts += 1;
    }
    const platform = parsePlatform(account.platform);
    if (platform) {
      accountPlatformMap.set(account.id, platform);
      ensurePlatform(platform);
    }
  }

  let enabledRules = 0;
  const ruleEndpoints = new Map<
    string,
    { sourcePlatform: Platform | null; targetPlatform: Platform | null }
  >();
  for (const rule of rules) {
    if (rule.enabled) {
      enabledRules += 1;
    }
    const sourcePlatform = accountPlatformMap.get(rule.sourceAccountId) ?? null;
    const targetPlatform = accountPlatformMap.get(rule.targetAccountId) ?? null;
    if (sourcePlatform) ensurePlatform(sourcePlatform);
    if (targetPlatform) ensurePlatform(targetPlatform);

    for (const extraAccountId of parseExtraSourceAccountIds(rule.extraSourcesJson)) {
      const extraPlatform = accountPlatformMap.get(extraAccountId);
      if (extraPlatform) ensurePlatform(extraPlatform);
    }

    ruleEndpoints.set(rule.id, { sourcePlatform, targetPlatform });
  }

  // Catalog cache aggregation: per-platform count, version distribution, top artists
  const versionCounts = new Map<TrackVersionType, number>();
  for (const versionType of CANONICAL_VERSION_ORDER) {
    versionCounts.set(versionType, 0);
  }

  const artistMap = new Map<string, ArtistAccumulator>();

  for (const row of cacheRows) {
    const platform = parsePlatform(row.platform);
    if (platform) {
      ensurePlatform(platform).cachedTracks += 1;
    }

    const versionType = normalizeVersionType(row.versionType);
    versionCounts.set(versionType, (versionCounts.get(versionType) ?? 0) + 1);

    const artists = parseArtistsJson(row.artistsJson);
    if (artists.length > 0) {
      const normTitle = normalizeKeyPart(row.title);
      const normPrimaryArtist = normalizeKeyPart(artists[0] ?? '');
      const dedupTrackKey = normTitle ? `${normTitle}|${normPrimaryArtist}` : row.cacheKey;

      const seenArtistsInTrack = new Set<string>();
      for (const displayName of artists) {
        const normArtist = normalizeKeyPart(displayName);
        if (!normArtist || seenArtistsInTrack.has(normArtist)) continue;
        seenArtistsInTrack.add(normArtist);

        let artistAcc = artistMap.get(normArtist);
        if (!artistAcc) {
          artistAcc = {
            displayCounts: new Map<string, number>(),
            trackKeys: new Set<string>(),
            platforms: new Set<Platform>(),
          };
          artistMap.set(normArtist, artistAcc);
        }

        artistAcc.displayCounts.set(
          displayName,
          (artistAcc.displayCounts.get(displayName) ?? 0) + 1,
        );
        artistAcc.trackKeys.add(dedupTrackKey);
        if (platform) {
          artistAcc.platforms.add(platform);
        }
      }
    }
  }

  // Mapping aggregation
  let syncedMappings = 0;
  let degradedMappings = 0;
  let reviewMappings = 0;
  let notFoundMappings = 0;

  for (const mapping of mappings) {
    if (mapping.status === 'SYNCED') syncedMappings += 1;
    else if (mapping.status === 'DEGRADED') degradedMappings += 1;
    else if (mapping.status === 'NEEDS_REVIEW') reviewMappings += 1;
    else if (mapping.status === 'NOT_FOUND') notFoundMappings += 1;

    const endpoints = ruleEndpoints.get(mapping.ruleId);
    let targetPlatform: Platform | null = null;
    if (endpoints) {
      targetPlatform =
        mapping.direction === 'REVERSE'
          ? (endpoints.sourcePlatform ?? endpoints.targetPlatform)
          : endpoints.targetPlatform;
    }
    if (!targetPlatform && mapping.targetTrackKey) {
      const prefix = mapping.targetTrackKey.split(':')[0];
      targetPlatform = parsePlatform(prefix);
    }

    if (targetPlatform) {
      const stat = ensurePlatform(targetPlatform);
      stat.totalMappings += 1;
      if (mapping.status === 'SYNCED') stat.synced += 1;
      else if (mapping.status === 'DEGRADED') stat.degraded += 1;
      else if (mapping.status === 'NEEDS_REVIEW') stat.needsReview += 1;
      else if (mapping.status === 'NOT_FOUND') stat.notFound += 1;
    }
  }

  // Open dead tracks aggregation
  let openDeadTracks = 0;
  for (const finding of deadFindings) {
    if (finding.status !== 'OPEN') continue;
    openDeadTracks += 1;
    const platform = parsePlatform(finding.platform);
    if (platform) {
      ensurePlatform(platform).openDeadTracks += 1;
    }
  }

  const effectiveMappings =
    syncedMappings + degradedMappings + reviewMappings + notFoundMappings;
  const overallMatchRate =
    effectiveMappings > 0
      ? round1(((syncedMappings + degradedMappings) / effectiveMappings) * 100)
      : 0;

  // Sync runs range filtering & daily trend buckets
  let cutoffMs = 0;
  let fixedDateKeys: string[] | null = null;
  if (range === '7d') {
    const window = buildRecentDateKeys(now, 7);
    fixedDateKeys = window.dateKeys;
    cutoffMs = window.cutoffMs;
  } else if (range === '30d') {
    const window = buildRecentDateKeys(now, 30);
    fixedDateKeys = window.dateKeys;
    cutoffMs = window.cutoffMs;
  }

  const runsInRange = allRuns.filter((run) => run.startedAt >= cutoffMs);

  let totalAddedInRange = 0;
  let totalCompletedDurationMs = 0;
  let completedRunsInRange = 0;

  const bucketMap = new Map<string, DailyRunAccumulator>();
  const ensureBucket = (date: string): DailyRunAccumulator => {
    let bucket = bucketMap.get(date);
    if (!bucket) {
      bucket = {
        date,
        runs: 0,
        successRuns: 0,
        failedRuns: 0,
        addedTracks: 0,
        completedDurationTotalMs: 0,
        completedRuns: 0,
      };
      bucketMap.set(date, bucket);
    }
    return bucket;
  };

  if (fixedDateKeys) {
    for (const dateKey of fixedDateKeys) {
      ensureBucket(dateKey);
    }
  }

  for (const run of runsInRange) {
    totalAddedInRange += run.addedCount;
    const durationMs =
      run.finishedAt != null && run.finishedAt >= run.startedAt
        ? run.finishedAt - run.startedAt
        : null;
    if (durationMs !== null) {
      totalCompletedDurationMs += durationMs;
      completedRunsInRange += 1;
    }

    const dateKey = formatLocalDateKey(run.startedAt);
    const bucket = fixedDateKeys ? bucketMap.get(dateKey) : ensureBucket(dateKey);
    if (bucket) {
      bucket.runs += 1;
      if (run.status === 'SUCCESS') {
        bucket.successRuns += 1;
      } else if (run.status === 'FAILED') {
        bucket.failedRuns += 1;
      }
      bucket.addedTracks += run.addedCount;
      if (durationMs !== null) {
        bucket.completedDurationTotalMs += durationMs;
        bucket.completedRuns += 1;
      }
    }
  }

  const avgRunDurationMs =
    completedRunsInRange > 0 ? Math.round(totalCompletedDurationMs / completedRunsInRange) : 0;

  const orderedBucketKeys = fixedDateKeys
    ? fixedDateKeys
    : Array.from(bucketMap.keys())
        .sort((a, b) => a.localeCompare(b))
        .slice(-30);

  const activityTrend = orderedBucketKeys.map((dateKey) => {
    const bucket = bucketMap.get(dateKey);
    if (!bucket) {
      return {
        date: dateKey,
        runs: 0,
        successRuns: 0,
        failedRuns: 0,
        addedTracks: 0,
        avgDurationMs: 0,
      };
    }
    return {
      date: bucket.date,
      runs: bucket.runs,
      successRuns: bucket.successRuns,
      failedRuns: bucket.failedRuns,
      addedTracks: bucket.addedTracks,
      avgDurationMs:
        bucket.completedRuns > 0
          ? Math.round(bucket.completedDurationTotalMs / bucket.completedRuns)
          : 0,
    };
  });

  // Finalize platform coverage sorted by (cachedTracks + totalMappings) desc
  const platformCoverage = Array.from(platformStats.values())
    .map((stat) => {
      const effective = stat.synced + stat.degraded + stat.needsReview + stat.notFound;
      const matchRate =
        effective > 0 ? round1(((stat.synced + stat.degraded) / effective) * 100) : 0;
      return {
        platform: stat.platform,
        cachedTracks: stat.cachedTracks,
        totalMappings: stat.totalMappings,
        synced: stat.synced,
        degraded: stat.degraded,
        needsReview: stat.needsReview,
        notFound: stat.notFound,
        matchRate,
        openDeadTracks: stat.openDeadTracks,
      };
    })
    .sort((a, b) => {
      const diff = b.cachedTracks + b.totalMappings - (a.cachedTracks + a.totalMappings);
      if (diff !== 0) return diff;
      return a.platform.localeCompare(b.platform);
    });

  // Finalize Top 10 artists
  const topArtists = Array.from(artistMap.values())
    .map((acc) => {
      let bestDisplay = '';
      let bestCount = -1;
      for (const [displayName, count] of acc.displayCounts.entries()) {
        if (count > bestCount || (count === bestCount && displayName < bestDisplay)) {
          bestDisplay = displayName;
          bestCount = count;
        }
      }
      return {
        artist: bestDisplay,
        trackCount: acc.trackKeys.size,
        platforms: Array.from(acc.platforms).sort((a, b) => a.localeCompare(b)),
      };
    })
    .sort((a, b) => {
      if (b.trackCount !== a.trackCount) return b.trackCount - a.trackCount;
      if (b.platforms.length !== a.platforms.length) {
        return b.platforms.length - a.platforms.length;
      }
      return a.artist.localeCompare(b.artist);
    })
    .slice(0, 10);

  // Finalize version distribution
  const totalCachedTracks = cacheRows.length;
  const versionDistribution = CANONICAL_VERSION_ORDER.map((versionType) => {
    const count = versionCounts.get(versionType) ?? 0;
    const percentage =
      totalCachedTracks > 0 ? round1((count / totalCachedTracks) * 100) : 0;
    return {
      versionType,
      count,
      percentage,
    };
  });

  // Finalize copyright gaps sorted by totalGap desc
  const copyrightGaps = platformCoverage
    .map((stat) => {
      const notFoundCount = stat.notFound;
      const openDeadCount = stat.openDeadTracks;
      const degradedCount = stat.degraded;
      const totalGap = notFoundCount + openDeadCount + degradedCount;
      return {
        platform: stat.platform,
        notFoundCount,
        openDeadCount,
        degradedCount,
        totalGap,
      };
    })
    .filter((item) => item.totalGap > 0)
    .sort((a, b) => {
      if (b.totalGap !== a.totalGap) return b.totalGap - a.totalGap;
      const aSevere = a.notFoundCount + a.openDeadCount;
      const bSevere = b.notFoundCount + b.openDeadCount;
      if (bSevere !== aSevere) return bSevere - aSevere;
      return a.platform.localeCompare(b.platform);
    });

  return {
    range,
    generatedAt: now,
    summary: {
      totalCachedTracks,
      totalAccounts: accounts.length,
      activeAccounts,
      totalRules: rules.length,
      enabledRules,
      totalMappings: mappings.length,
      syncedMappings,
      degradedMappings,
      reviewMappings,
      notFoundMappings,
      overallMatchRate,
      openDeadTracks,
      totalRunsInRange: runsInRange.length,
      totalAddedInRange,
      avgRunDurationMs,
    },
    platformCoverage,
    topArtists,
    versionDistribution,
    copyrightGaps,
    activityTrend,
  };
}
