import { eq } from 'drizzle-orm';
import {
  VideoMatchOptionsSchema,
  type BackupImportResultDto,
  type Platform,
  type TunesyncBackupPayload,
  type VideoMatchOptions,
} from '@tunesync/shared';
import {
  decryptJson,
  encryptJson,
  libraryTrackAnnotations,
  platformAccounts,
  playlistSnapshots,
  reviewQueue,
  smartPlaylistRules,
  syncRules,
  syncRuns,
  syncTrackMappings,
  trackCatalogCache,
  type DbContext,
} from '../db/index.js';
import type { SyncService } from './sync-engine.js';
import type { SyncScheduler } from './scheduler.js';
import { parseExtraSources } from './multi-source.js';
import { getScrobbleSettingsRaw, updateScrobbleSettings } from './scrobble.js';

const SECRET_CREDENTIAL_KEYS = new Set([
  'cookie',
  'arl',
  'accessToken',
  'refreshToken',
  'developerToken',
  'mediaUserToken',
  'webSearchConfig',
  'webSearchToken',
  'password',
  'apiKey',
  'token',
  'userAuthToken',
  'appSecret',
  'clientSecret',
]);

function stripCredentialSecrets(
  platform: Platform,
  raw: Record<string, unknown>,
): Record<string, unknown> {
  const safe: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (SECRET_CREDENTIAL_KEYS.has(k)) continue;
    safe[k] = v;
  }
  if (
    (platform === 'qqmusic' ||
      platform === 'netease' ||
      platform === 'youtube_music' ||
      platform === 'deezer' ||
      platform === 'bilibili' ||
      platform === 'youtube') &&
    !safe.mode
  ) {
    safe.mode = 'public_only';
  }
  return safe;
}

function isPublicOnlyAccount(platform: Platform, authMode: string, creds?: Record<string, unknown>): boolean {
  const isSupported =
    platform === 'qqmusic' ||
    platform === 'netease' ||
    platform === 'youtube_music' ||
    platform === 'deezer' ||
    platform === 'bilibili' ||
    platform === 'youtube';
  if (!isSupported) return false;
  return authMode === 'public_only' || creds?.mode === 'public_only';
}

function parseBackupVideoOptions(raw: string | null | undefined): VideoMatchOptions | null {
  if (!raw) return null;
  try {
    const parsed = VideoMatchOptionsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function exportBackupData(
  ctx: DbContext,
  syncService: SyncService,
  options: { includeCredentials?: boolean; includeHistory?: boolean } = {},
): TunesyncBackupPayload {
  const includeCredentials = Boolean(options.includeCredentials);
  const includeHistory = Boolean(options.includeHistory);

  const accountRows = ctx.db.select().from(platformAccounts).all();
  const accounts = accountRows.map((row) => {
    const platform = row.platform as Platform;
    let decrypted: Record<string, unknown> = {};
    try {
      decrypted = decryptJson<Record<string, unknown>>(row.credentialsEncrypted, ctx.dataDir);
    } catch {
      decrypted = {};
    }

    const publicOnly = isPublicOnlyAccount(platform, row.authMode, decrypted);
    const exportCreds = includeCredentials
      ? decrypted
      : stripCredentialSecrets(platform, decrypted);

    return {
      id: row.id,
      platform,
      displayName: row.displayName,
      storefront: row.storefront,
      authMode: row.authMode,
      credentials: exportCreds,
      hasCredentials: includeCredentials || publicOnly,
      sortOrder: row.sortOrder ?? 0,
      createdAt: row.createdAt,
    };
  });

  const rules = ctx.db
    .select()
    .from(syncRules)
    .all()
    .map((r) => ({
      id: r.id,
      name: r.name,
      sourceAccountId: r.sourceAccountId,
      sourcePlaylistId: r.sourcePlaylistId,
      sourcePlaylistName: r.sourcePlaylistName,
      extraSources: parseExtraSources(r.extraSourcesJson),
      targetAccountId: r.targetAccountId,
      targetPlaylistId: r.targetPlaylistId,
      targetPlaylistName: r.targetPlaylistName,
      syncMode: r.syncMode as TunesyncBackupPayload['rules'][number]['syncMode'],
      versionPolicy: r.versionPolicy as TunesyncBackupPayload['rules'][number]['versionPolicy'],
      versionPriorities: (() => {
        if (!r.versionPrioritiesJson) return null;
        try {
          const arr = JSON.parse(r.versionPrioritiesJson) as unknown;
          return Array.isArray(arr) ? arr : null;
        } catch {
          return null;
        }
      })() as TunesyncBackupPayload['rules'][number]['versionPriorities'],
      strictVersionOnly: Boolean(r.strictVersionOnly),
      reviewOnVersionFallback: Boolean(r.reviewOnVersionFallback),
      pollIntervalMinutes: r.pollIntervalMinutes,
      idleSyncOnly: Boolean(r.idleSyncOnly),
      idleStartTime: r.idleStartTime || '00:00',
      idleEndTime: r.idleEndTime || '07:00',
      enabled: Boolean(r.enabled),
      notes: r.notes,
      skipInstrumental: Boolean(r.skipInstrumental),
      skipRemix: Boolean(r.skipRemix),
      skipNonMusic: Boolean(r.skipNonMusic),
      includeUnavailable: Boolean(r.includeUnavailable),
      excludeKeywords: r.excludeKeywords,
      deleteCircuitRatio: r.deleteCircuitRatio,
      notFoundRetryDays: r.notFoundRetryDays,
      videoOptions: parseBackupVideoOptions(r.videoOptionsJson),
      sortOrder: r.sortOrder ?? 0,
      createdAt: r.createdAt,
    }));

  const cacheRows = ctx.db
    .select()
    .from(trackCatalogCache)
    .all()
    .map((c) => ({
      cacheKey: c.cacheKey,
      platform: c.platform as Platform,
      trackId: c.trackId,
      title: c.title,
      localizedTitlesJson: c.localizedTitlesJson,
      subtitle: c.subtitle,
      artistsJson: c.artistsJson,
      album: c.album,
      releaseDate: c.releaseDate,
      durationMs: c.durationMs,
      isrc: c.isrc,
      previewUrl: c.previewUrl,
      coverUrl: c.coverUrl,
      externalUrl: c.externalUrl,
      versionType: c.versionType as TunesyncBackupPayload['trackCatalogCache'][number]['versionType'],
      classifierSource:
        c.classifierSource as TunesyncBackupPayload['trackCatalogCache'][number]['classifierSource'],
      versionConfidence: c.versionConfidence,
      updatedAt: c.updatedAt,
    }));

  const mappings = ctx.db
    .select()
    .from(syncTrackMappings)
    .all()
    .map((m) => ({
      id: m.id,
      ruleId: m.ruleId,
      sourceTrackKey: m.sourceTrackKey,
      targetTrackKey: m.targetTrackKey,
      direction: (m.direction === 'REVERSE' ? 'REVERSE' : 'FORWARD') as 'FORWARD' | 'REVERSE',
      status: m.status as TunesyncBackupPayload['mappings'][number]['status'],
      matchScore: m.matchScore,
      matchReason: m.matchReason,
      retryCount: m.retryCount,
      nextRetryAt: m.nextRetryAt,
      lastSyncedAt: m.lastSyncedAt,
    }));

  const snapshots = ctx.db
    .select()
    .from(playlistSnapshots)
    .all()
    .map((s) => ({
      id: s.id,
      ruleId: s.ruleId,
      side: (s.side === 'TARGET' ? 'TARGET' : 'SOURCE') as 'SOURCE' | 'TARGET',
      fingerprint: s.fingerprint,
      trackIdsJson: s.trackIdsJson,
      capturedAt: s.capturedAt,
    }));

  const reviews = ctx.db
    .select()
    .from(reviewQueue)
    .all()
    .map((rv) => ({
      id: rv.id,
      mappingId: rv.mappingId,
      candidatesJson: rv.candidatesJson,
      reason: rv.reason as TunesyncBackupPayload['reviews'][number]['reason'],
      resolved: Boolean(rv.resolved),
      createdAt: rv.createdAt,
    }));

  const runs = includeHistory
    ? ctx.db
        .select()
        .from(syncRuns)
        .all()
        .map((run) => ({
          id: run.id,
          ruleId: run.ruleId,
          dryRun: Boolean(run.dryRun),
          status: run.status as TunesyncBackupPayload['runs'][number]['status'],
          addedCount: run.addedCount,
          removedCount: run.removedCount,
          degradedCount: run.degradedCount,
          reviewCount: run.reviewCount,
          notFoundCount: run.notFoundCount,
          skippedCount: run.skippedCount,
          errorMessage: run.errorMessage,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt,
        }))
    : [];

  const ai = syncService.getAiSettings();
  const notifications = syncService.getNotificationSettings();
  const artistAliases = syncService.getArtistAliases();
  const musicBrainz = syncService.getMusicBrainzSettings();
  const discogs = syncService.getDiscogsSettings();
  const scrobble = getScrobbleSettingsRaw(ctx);

  const smartRulesExport = ctx.db
    .select()
    .from(smartPlaylistRules)
    .all()
    .map((row) => {
      let parsedFilters: Record<string, unknown> = {};
      try {
        parsedFilters = JSON.parse(row.filtersJson) as Record<string, unknown>;
      } catch {
        parsedFilters = {};
      }
      return {
        id: row.id,
        name: row.name,
        description: row.description,
        filters: parsedFilters,
        targetAccountId: row.targetAccountId,
        targetPlaylistId: row.targetPlaylistId,
        targetPlaylistName: row.targetPlaylistName,
        syncMode: (row.syncMode === 'MIRROR' ? 'MIRROR' : 'APPEND_ONLY') as 'APPEND_ONLY' | 'MIRROR',
        versionPolicy: row.versionPolicy as TunesyncBackupPayload['rules'][number]['versionPolicy'],
        videoOptions: parseBackupVideoOptions(row.videoOptionsJson),
        pollIntervalMinutes: row.pollIntervalMinutes,
        enabled: Boolean(row.enabled),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      };
    });

  const annotationRows = ctx.db
    .select()
    .from(libraryTrackAnnotations)
    .all()
    .map((row) => ({
      cacheKey: row.cacheKey,
      tagsJson: row.tagsJson,
      starred: Boolean(row.starred),
      archived: Boolean(row.archived),
      updatedAt: row.updatedAt,
    }));

  return {
    format: 'tunesync-backup',
    version: 1,
    exportedAt: Date.now(),
    includeCredentials,
    accounts,
    rules,
    trackCatalogCache: cacheRows,
    libraryTrackAnnotations: annotationRows,
    mappings,
    snapshots,
    reviews,
    runs,
    smartPlaylistRules: smartRulesExport,
    settings: {
      ai: {
        mode: ai.mode,
        baseUrl: ai.baseUrl,
        model: ai.model,
        ...(includeCredentials && ai.apiKey ? { apiKey: ai.apiKey } : {}),
        ...(ai.ollama ? { ollama: ai.ollama } : {}),
        ...(ai.cloud
          ? {
              cloud: {
                enabled: ai.cloud.enabled,
                baseUrl: ai.cloud.baseUrl,
                model: ai.cloud.model,
                ...(includeCredentials && ai.cloud.apiKey ? { apiKey: ai.cloud.apiKey } : {}),
              },
            }
          : {}),
        ...(ai.routing ? { routing: ai.routing } : {}),
      },
      notifications: {
        ...notifications,
        webhookUrl: includeCredentials ? notifications.webhookUrl : undefined,
        barkUrl: includeCredentials ? notifications.barkUrl : undefined,
        missingTrackWebhookUrl: includeCredentials
          ? notifications.missingTrackWebhookUrl
          : undefined,
        telegramBotToken: includeCredentials ? notifications.telegramBotToken : undefined,
        hasTelegramBotToken: undefined,
      },
      artistAliases,
      musicBrainz,
      discogs: {
        username: discogs.username,
        ...(includeCredentials && discogs.token ? { token: discogs.token } : {}),
      },
      scrobble: {
        provider: scrobble.provider,
        lastfmUsername: scrobble.lastfmUsername,
        ...(includeCredentials && scrobble.lastfmApiKey
          ? { lastfmApiKey: scrobble.lastfmApiKey }
          : {}),
        listenbrainzUsername: scrobble.listenbrainzUsername,
        ...(includeCredentials && scrobble.listenbrainzToken
          ? { listenbrainzToken: scrobble.listenbrainzToken }
          : {}),
      },
    },
  };
}

export function importBackupData(
  ctx: DbContext,
  syncService: SyncService,
  scheduler: SyncScheduler,
  options: { mode: 'merge' | 'replace'; backup: TunesyncBackupPayload },
): BackupImportResultDto {
  const { mode, backup } = options;

  if (syncService.getRunningRuleIds().length > 0) {
    throw new Error('当前有正在执行的同步任务，请先等待完成或手动停止后再导入备份');
  }

  const now = Date.now();
  let accountsImported = 0;
  let rulesImported = 0;
  let mappingsImported = 0;
  let snapshotsImported = 0;
  let reviewsImported = 0;
  let trackCacheImported = 0;
  let runsImported = 0;
  let credentialsRestored = 0;
  let accountsNeedingReauth = 0;
  let settingsRestored = false;

  const runTx = ctx.sqlite.transaction(() => {
    if (mode === 'replace') {
      ctx.db.delete(reviewQueue).run();
      ctx.db.delete(playlistSnapshots).run();
      ctx.db.delete(syncTrackMappings).run();
      ctx.db.delete(syncRuns).run();
      ctx.db.delete(syncRules).run();
      ctx.db.delete(smartPlaylistRules).run();
      ctx.db.delete(platformAccounts).run();
      ctx.db.delete(trackCatalogCache).run();
      ctx.db.delete(libraryTrackAnnotations).run();
    }

    // 1. Accounts
    for (const acc of backup.accounts) {
      const existing =
        mode === 'merge'
          ? ctx.db
              .select()
              .from(platformAccounts)
              .where(eq(platformAccounts.id, acc.id))
              .get()
          : undefined;

      const publicOnly = isPublicOnlyAccount(acc.platform, acc.authMode, acc.credentials);
      const incomingHasCreds = Boolean(acc.hasCredentials) || publicOnly;

      if (existing && !incomingHasCreds) {
        // Merge mode with redacted backup: preserve existing local credentials & health!
        ctx.db
          .update(platformAccounts)
          .set({
            displayName: acc.displayName,
            storefront: acc.storefront ?? existing.storefront,
          })
          .where(eq(platformAccounts.id, acc.id))
          .run();
        accountsImported++;
        continue;
      }

      const credsToStore = acc.credentials ?? {};
      const encrypted = encryptJson(credsToStore, ctx.dataDir);
      const healthStatus = publicOnly
        ? 'ACTIVE'
        : incomingHasCreds
          ? 'UNVERIFIED'
          : 'EXPIRED';
      const healthMessage = publicOnly
        ? '已从备份恢复（公开歌单模式）'
        : incomingHasCreds
          ? '已从完整备份恢复凭证，可点击「校验连接」确认状态'
          : '已从脱敏备份恢复配置，请重新授权或粘贴登录凭证';

      if (incomingHasCreds && !publicOnly) {
        credentialsRestored++;
      } else if (!incomingHasCreds && !publicOnly) {
        accountsNeedingReauth++;
      }

      ctx.db
        .insert(platformAccounts)
        .values({
          id: acc.id,
          platform: acc.platform,
          displayName: acc.displayName,
          storefront: acc.storefront ?? null,
          authMode: acc.authMode,
          credentialsEncrypted: encrypted,
          healthStatus,
          healthMessage,
          lastCheckedAt: null,
          sortOrder: acc.sortOrder ?? 0,
          createdAt: acc.createdAt ?? now,
        })
        .onConflictDoUpdate({
          target: platformAccounts.id,
          set: {
            platform: acc.platform,
            displayName: acc.displayName,
            storefront: acc.storefront ?? null,
            authMode: acc.authMode,
            credentialsEncrypted: encrypted,
            healthStatus,
            healthMessage,
            sortOrder: acc.sortOrder ?? 0,
          },
        })
        .run();
      accountsImported++;
    }

    const validAccountIds = new Set(
      ctx.db
        .select({ id: platformAccounts.id })
        .from(platformAccounts)
        .all()
        .map((r) => r.id),
    );

    // 2. Sync Rules
    for (const rule of backup.rules) {
      if (!validAccountIds.has(rule.sourceAccountId) || !validAccountIds.has(rule.targetAccountId)) {
        continue;
      }
      const seenExtraKeys = new Set<string>([
        `${rule.sourceAccountId.trim()}::${rule.sourcePlaylistId.trim()}`,
      ]);
      const validExtraSources = (rule.extraSources ?? [])
        .map((src) => ({
          accountId: src.accountId.trim(),
          playlistId: src.playlistId.trim(),
          playlistName: src.playlistName?.trim() || null,
        }))
        .filter((src) => {
          if (!src.accountId || !src.playlistId || !validAccountIds.has(src.accountId)) {
            return false;
          }
          const key = `${src.accountId}::${src.playlistId}`;
          if (seenExtraKeys.has(key)) return false;
          seenExtraKeys.add(key);
          return true;
        });
      const extraSourcesJson =
        validExtraSources.length > 0 ? JSON.stringify(validExtraSources) : null;

      ctx.db
        .insert(syncRules)
        .values({
          id: rule.id,
          name: rule.name,
          sourceAccountId: rule.sourceAccountId,
          sourcePlaylistId: rule.sourcePlaylistId,
          sourcePlaylistName: rule.sourcePlaylistName ?? null,
          extraSourcesJson,
          targetAccountId: rule.targetAccountId,
          targetPlaylistId: rule.targetPlaylistId,
          targetPlaylistName: rule.targetPlaylistName ?? null,
          syncMode: rule.syncMode,
          versionPolicy: rule.versionPolicy,
          versionPrioritiesJson:
            rule.versionPriorities && rule.versionPriorities.length > 0
              ? JSON.stringify(rule.versionPriorities)
              : null,
          strictVersionOnly: rule.strictVersionOnly ?? false,
          reviewOnVersionFallback: rule.reviewOnVersionFallback ?? false,
          pollIntervalMinutes: rule.pollIntervalMinutes,
          idleSyncOnly: rule.idleSyncOnly ?? false,
          idleStartTime: rule.idleStartTime || '00:00',
          idleEndTime: rule.idleEndTime || '07:00',
          enabled: rule.enabled,
          notes: rule.notes ?? null,
          skipInstrumental: rule.skipInstrumental ?? false,
          skipRemix: rule.skipRemix ?? false,
          skipNonMusic: rule.skipNonMusic ?? false,
          includeUnavailable: rule.includeUnavailable ?? false,
          excludeKeywords: rule.excludeKeywords ?? null,
          deleteCircuitRatio: rule.deleteCircuitRatio ?? 30,
          notFoundRetryDays: rule.notFoundRetryDays ?? 7,
          videoOptionsJson: rule.videoOptions ? JSON.stringify(rule.videoOptions) : null,
          sortOrder: rule.sortOrder ?? 0,
          createdAt: rule.createdAt ?? now,
        })
        .onConflictDoUpdate({
          target: syncRules.id,
          set: {
            name: rule.name,
            sourceAccountId: rule.sourceAccountId,
            sourcePlaylistId: rule.sourcePlaylistId,
            sourcePlaylistName: rule.sourcePlaylistName ?? null,
            extraSourcesJson,
            targetAccountId: rule.targetAccountId,
            targetPlaylistId: rule.targetPlaylistId,
            targetPlaylistName: rule.targetPlaylistName ?? null,
            videoOptionsJson: rule.videoOptions ? JSON.stringify(rule.videoOptions) : null,
            syncMode: rule.syncMode,
            versionPolicy: rule.versionPolicy,
            versionPrioritiesJson:
              rule.versionPriorities && rule.versionPriorities.length > 0
                ? JSON.stringify(rule.versionPriorities)
                : null,
            strictVersionOnly: rule.strictVersionOnly ?? false,
            reviewOnVersionFallback: rule.reviewOnVersionFallback ?? false,
            pollIntervalMinutes: rule.pollIntervalMinutes,
            idleSyncOnly: rule.idleSyncOnly ?? false,
            idleStartTime: rule.idleStartTime || '00:00',
            idleEndTime: rule.idleEndTime || '07:00',
            enabled: rule.enabled,
            notes: rule.notes ?? null,
            skipInstrumental: rule.skipInstrumental ?? false,
            skipRemix: rule.skipRemix ?? false,
            skipNonMusic: rule.skipNonMusic ?? false,
            includeUnavailable: rule.includeUnavailable ?? false,
            excludeKeywords: rule.excludeKeywords ?? null,
            deleteCircuitRatio: rule.deleteCircuitRatio ?? 30,
            notFoundRetryDays: rule.notFoundRetryDays ?? 7,
            sortOrder: rule.sortOrder ?? 0,
          },
        })
        .run();
      rulesImported++;
    }

    const validRuleIds = new Set(
      ctx.db
        .select({ id: syncRules.id })
        .from(syncRules)
        .all()
        .map((r) => r.id),
    );

    // 3. Track Catalog Cache
    for (const row of backup.trackCatalogCache) {
      ctx.db
        .insert(trackCatalogCache)
        .values({
          cacheKey: row.cacheKey,
          platform: row.platform,
          trackId: row.trackId,
          title: row.title,
          localizedTitlesJson: row.localizedTitlesJson ?? null,
          subtitle: row.subtitle ?? null,
          artistsJson: row.artistsJson,
          album: row.album ?? null,
          releaseDate: row.releaseDate ?? null,
          durationMs: row.durationMs ?? null,
          isrc: row.isrc ?? null,
          previewUrl: row.previewUrl ?? null,
          coverUrl: row.coverUrl ?? null,
          externalUrl: row.externalUrl ?? null,
          versionType: row.versionType ?? 'UNKNOWN',
          classifierSource: row.classifierSource ?? 'RULE',
          versionConfidence: row.versionConfidence ?? 0,
          updatedAt: row.updatedAt ?? now,
        })
        .onConflictDoUpdate({
          target: trackCatalogCache.cacheKey,
          set: {
            title: row.title,
            localizedTitlesJson: row.localizedTitlesJson ?? null,
            subtitle: row.subtitle ?? null,
            artistsJson: row.artistsJson,
            album: row.album ?? null,
            releaseDate: row.releaseDate ?? null,
            durationMs: row.durationMs ?? null,
            isrc: row.isrc ?? null,
            previewUrl: row.previewUrl ?? null,
            coverUrl: row.coverUrl ?? null,
            externalUrl: row.externalUrl ?? null,
            versionType: row.versionType ?? 'UNKNOWN',
            classifierSource: row.classifierSource ?? 'RULE',
            versionConfidence: row.versionConfidence ?? 0,
            updatedAt: row.updatedAt ?? now,
          },
        })
        .run();
      trackCacheImported++;
    }

    for (const ann of backup.libraryTrackAnnotations ?? []) {
      ctx.db
        .insert(libraryTrackAnnotations)
        .values({
          cacheKey: ann.cacheKey,
          tagsJson: ann.tagsJson ?? '[]',
          starred: Boolean(ann.starred),
          archived: Boolean(ann.archived),
          updatedAt: ann.updatedAt ?? now,
        })
        .onConflictDoUpdate({
          target: libraryTrackAnnotations.cacheKey,
          set: {
            tagsJson: ann.tagsJson ?? '[]',
            starred: Boolean(ann.starred),
            archived: Boolean(ann.archived),
            updatedAt: ann.updatedAt ?? now,
          },
        })
        .run();
    }

    // 4. Sync Track Mappings
    for (const m of backup.mappings) {
      if (!validRuleIds.has(m.ruleId)) continue;
      ctx.db
        .insert(syncTrackMappings)
        .values({
          id: m.id,
          ruleId: m.ruleId,
          sourceTrackKey: m.sourceTrackKey,
          targetTrackKey: m.targetTrackKey ?? null,
          direction: m.direction ?? 'FORWARD',
          status: m.status,
          matchScore: m.matchScore ?? 0,
          matchReason: m.matchReason ?? null,
          retryCount: m.retryCount ?? 0,
          nextRetryAt: m.nextRetryAt ?? null,
          lastSyncedAt: m.lastSyncedAt ?? now,
        })
        .onConflictDoUpdate({
          target: syncTrackMappings.id,
          set: {
            targetTrackKey: m.targetTrackKey ?? null,
            direction: m.direction ?? 'FORWARD',
            status: m.status,
            matchScore: m.matchScore ?? 0,
            matchReason: m.matchReason ?? null,
            retryCount: m.retryCount ?? 0,
            nextRetryAt: m.nextRetryAt ?? null,
            lastSyncedAt: m.lastSyncedAt ?? now,
          },
        })
        .run();
      mappingsImported++;
    }

    // 5. Playlist Snapshots
    for (const snap of backup.snapshots) {
      if (!validRuleIds.has(snap.ruleId)) continue;
      ctx.db
        .insert(playlistSnapshots)
        .values({
          id: snap.id,
          ruleId: snap.ruleId,
          side: snap.side,
          fingerprint: snap.fingerprint,
          trackIdsJson: snap.trackIdsJson,
          capturedAt: snap.capturedAt ?? now,
        })
        .onConflictDoUpdate({
          target: playlistSnapshots.id,
          set: {
            fingerprint: snap.fingerprint,
            trackIdsJson: snap.trackIdsJson,
            capturedAt: snap.capturedAt ?? now,
          },
        })
        .run();
      snapshotsImported++;
    }

    const validMappingIds = new Set(
      ctx.db
        .select({ id: syncTrackMappings.id })
        .from(syncTrackMappings)
        .all()
        .map((r) => r.id),
    );

    // 6. Review Queue
    for (const rv of backup.reviews) {
      if (!validMappingIds.has(rv.mappingId)) continue;
      ctx.db
        .insert(reviewQueue)
        .values({
          id: rv.id,
          mappingId: rv.mappingId,
          candidatesJson: rv.candidatesJson,
          reason: rv.reason,
          resolved: rv.resolved ?? false,
          createdAt: rv.createdAt ?? now,
        })
        .onConflictDoUpdate({
          target: reviewQueue.id,
          set: {
            candidatesJson: rv.candidatesJson,
            reason: rv.reason,
            resolved: rv.resolved ?? false,
          },
        })
        .run();
      reviewsImported++;
    }

    // 7. Optional Sync Runs History
    for (const run of backup.runs ?? []) {
      if (!validRuleIds.has(run.ruleId)) continue;
      ctx.db
        .insert(syncRuns)
        .values({
          id: run.id,
          ruleId: run.ruleId,
          dryRun: run.dryRun ?? false,
          status: run.status === 'RUNNING' ? 'PARTIAL' : run.status,
          addedCount: run.addedCount ?? 0,
          removedCount: run.removedCount ?? 0,
          degradedCount: run.degradedCount ?? 0,
          reviewCount: run.reviewCount ?? 0,
          notFoundCount: run.notFoundCount ?? 0,
          skippedCount: run.skippedCount ?? 0,
          errorMessage: run.errorMessage ?? null,
          startedAt: run.startedAt,
          finishedAt: run.finishedAt ?? run.startedAt,
        })
        .onConflictDoUpdate({
          target: syncRuns.id,
          set: {
            status: run.status === 'RUNNING' ? 'PARTIAL' : run.status,
            addedCount: run.addedCount ?? 0,
            removedCount: run.removedCount ?? 0,
            degradedCount: run.degradedCount ?? 0,
            reviewCount: run.reviewCount ?? 0,
            notFoundCount: run.notFoundCount ?? 0,
            skippedCount: run.skippedCount ?? 0,
            errorMessage: run.errorMessage ?? null,
            finishedAt: run.finishedAt ?? run.startedAt,
          },
        })
        .run();
      runsImported++;
    }

    // 7b. Smart Playlist Rules
    for (const sRule of backup.smartPlaylistRules ?? []) {
      if (!validAccountIds.has(sRule.targetAccountId)) continue;
      ctx.db
        .insert(smartPlaylistRules)
        .values({
          id: sRule.id,
          name: sRule.name,
          description: sRule.description ?? null,
          filtersJson: JSON.stringify(sRule.filters ?? {}),
          targetAccountId: sRule.targetAccountId,
          targetPlaylistId: sRule.targetPlaylistId,
          targetPlaylistName: sRule.targetPlaylistName ?? null,
          syncMode: sRule.syncMode === 'MIRROR' ? 'MIRROR' : 'APPEND_ONLY',
          versionPolicy: sRule.versionPolicy ?? 'PREFER_STUDIO',
          videoOptionsJson: sRule.videoOptions ? JSON.stringify(sRule.videoOptions) : null,
          pollIntervalMinutes: sRule.pollIntervalMinutes ?? 360,
          enabled: sRule.enabled ?? true,
          lastRunAt: null,
          lastMatchedCount: 0,
          lastAddedCount: 0,
          lastRemovedCount: 0,
          lastStatus: null,
          lastError: null,
          createdAt: sRule.createdAt ?? now,
          updatedAt: sRule.updatedAt ?? now,
        })
        .onConflictDoUpdate({
          target: smartPlaylistRules.id,
          set: {
            name: sRule.name,
            description: sRule.description ?? null,
            filtersJson: JSON.stringify(sRule.filters ?? {}),
            targetAccountId: sRule.targetAccountId,
            targetPlaylistId: sRule.targetPlaylistId,
            targetPlaylistName: sRule.targetPlaylistName ?? null,
            syncMode: sRule.syncMode === 'MIRROR' ? 'MIRROR' : 'APPEND_ONLY',
            versionPolicy: sRule.versionPolicy ?? 'PREFER_STUDIO',
            videoOptionsJson: sRule.videoOptions ? JSON.stringify(sRule.videoOptions) : null,
            pollIntervalMinutes: sRule.pollIntervalMinutes ?? 360,
            enabled: sRule.enabled ?? true,
            updatedAt: sRule.updatedAt ?? now,
          },
        })
        .run();
    }

    // 8. Settings (AI, Notifications, Artist Aliases)
    if (backup.settings) {
      if (backup.settings.ai) {
        syncService.saveAiSettings(backup.settings.ai);
        settingsRestored = true;
      }
      if (backup.settings.notifications) {
        if (mode === 'merge') {
          const existingNotif = syncService.getNotificationSettings();
          const incomingNotif = backup.settings.notifications;
          const isRedacted = !backup.includeCredentials;
          const preserveSecret = (
            incoming: string | undefined,
            local: string | undefined,
          ): string | undefined => {
            if (incoming !== undefined && (!isRedacted || incoming.trim().length > 0)) {
              return incoming;
            }
            return local;
          };
          syncService.saveNotificationSettings({
            ...incomingNotif,
            webhookUrl: preserveSecret(incomingNotif.webhookUrl, existingNotif.webhookUrl),
            barkUrl: preserveSecret(incomingNotif.barkUrl, existingNotif.barkUrl),
            missingTrackWebhookUrl: preserveSecret(
              incomingNotif.missingTrackWebhookUrl,
              existingNotif.missingTrackWebhookUrl,
            ),
            telegramBotToken: preserveSecret(
              incomingNotif.telegramBotToken,
              existingNotif.telegramBotToken,
            ),
          });
        } else {
          syncService.saveNotificationSettings(backup.settings.notifications);
        }
        settingsRestored = true;
      }
      if (backup.settings.artistAliases) {
        const mergedAliases =
          mode === 'merge'
            ? { ...syncService.getArtistAliases(), ...backup.settings.artistAliases }
            : backup.settings.artistAliases;
        syncService.saveArtistAliases(mergedAliases);
        settingsRestored = true;
      }
      if (backup.settings.musicBrainz) {
        syncService.saveMusicBrainzSettings(backup.settings.musicBrainz);
        settingsRestored = true;
      }
      if (backup.settings.discogs) {
        const incomingDiscogs = backup.settings.discogs;
        const incomingToken = incomingDiscogs.token?.trim();
        if (mode === 'merge') {
          syncService.saveDiscogsSettings({
            username: incomingDiscogs.username,
            ...(incomingToken ? { token: incomingToken } : {}),
          });
        } else {
          syncService.saveDiscogsSettings({
            username: incomingDiscogs.username,
            ...(incomingToken ? { token: incomingToken } : { clearToken: true }),
          });
        }
        settingsRestored = true;
      }
      if (backup.settings.scrobble) {
        const inc = backup.settings.scrobble;
        const incKey = inc.lastfmApiKey?.trim();
        const incTok = inc.listenbrainzToken?.trim();
        if (mode === 'merge') {
          updateScrobbleSettings(ctx, {
            provider: inc.provider,
            lastfmUsername: inc.lastfmUsername,
            ...(incKey ? { lastfmApiKey: incKey } : {}),
            listenbrainzUsername: inc.listenbrainzUsername,
            ...(incTok ? { listenbrainzToken: incTok } : {}),
          });
        } else {
          updateScrobbleSettings(ctx, {
            provider: inc.provider,
            lastfmUsername: inc.lastfmUsername,
            ...(incKey ? { lastfmApiKey: incKey } : { clearLastfmApiKey: true }),
            listenbrainzUsername: inc.listenbrainzUsername,
            ...(incTok ? { listenbrainzToken: incTok } : { clearListenbrainzToken: true }),
          });
        }
        settingsRestored = true;
      }
    }
  });

  runTx();

  // Refresh in-memory caches and cron schedules cleanly
  syncService.reloadAfterBackupRestore();
  scheduler.stopAll();
  scheduler.startAll();

  const modeLabel = mode === 'replace' ? '覆盖恢复' : '合并导入';
  const reauthHint =
    accountsNeedingReauth > 0
      ? `（其中 ${accountsNeedingReauth} 个脱敏账号需重新授权或粘贴凭证）`
      : '';

  return {
    mode,
    imported: {
      accounts: accountsImported,
      rules: rulesImported,
      mappings: mappingsImported,
      snapshots: snapshotsImported,
      reviews: reviewsImported,
      trackCache: trackCacheImported,
      runs: runsImported,
      settingsRestored,
    },
    credentialsRestored,
    accountsNeedingReauth,
    message: `已完成${modeLabel}：${accountsImported} 个账号、${rulesImported} 条规则、${mappingsImported} 条曲目映射、${snapshotsImported} 份快照${reauthHint}`,
  };
}
