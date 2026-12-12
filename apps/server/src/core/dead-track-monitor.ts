import crypto from 'node:crypto';
import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  DeadTrackMonitorSettingsSchema,
  type CanonicalTrack,
  type DeadTrackAlternativesDto,
  type DeadTrackFindingDto,
  type DeadTrackMonitorSettings,
  type DeadTrackMonitorStatusDto,
  type DeadTrackReason,
  type DeadTrackReplaceRequest,
  type DeadTrackReplaceResultDto,
  type DeadTrackScanRecord,
  type DeadTrackScanRequest,
  type DeadTrackSearchAlternativesRequest,
  type DeadTrackStatus,
  type MatchCandidate,
  type Platform,
} from '@tunesync/shared';
import {
  appSettings,
  deadTrackFindings,
  decryptJson,
  encryptJson,
  platformAccounts,
  syncRules,
  type DbContext,
} from '../db/index.js';
import type { AdapterRegistry } from '../adapters/index.js';
import { classifyTrackByRules, cleanTrackTitle, normalizeComparable } from './classifier/rules.js';
import { artistSimilarity, stringSimilarity, titleSimilarity } from './matcher.js';
import { dispatchNotification } from './notifier.js';
import { getRuleSourceSpecs } from './multi-source.js';
import type { PlaylistPolishService } from './playlist-polish.js';
import type { SyncService } from './sync-engine.js';

const SETTINGS_KEY = 'dead_track_monitor_settings';
const HISTORY_KEY = 'dead_track_monitor_history';
const MAX_HISTORY_RECORDS = 20;

export class DeadTrackMonitorError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 404 | 409,
  ) {
    super(message);
    this.name = 'DeadTrackMonitorError';
  }
}

function formatPlatformLabel(platform: Platform): string {
  switch (platform) {
    case 'qqmusic':
      return 'QQ 音乐';
    case 'netease':
      return '网易云音乐';
    case 'spotify':
      return 'Spotify';
    case 'apple_music':
      return 'Apple Music';
    case 'youtube_music':
      return 'YouTube Music';
    case 'tidal':
      return 'Tidal';
    case 'deezer':
      return 'Deezer';
    case 'qobuz':
      return 'Qobuz';
    case 'bilibili':
      return 'Bilibili';
    case 'youtube':
      return 'YouTube';
    case 'navidrome':
      return 'Navidrome';
    case 'jellyfin':
      return 'Jellyfin';
    case 'plex':
      return 'Plex';
  }
}

function durationScore(sourceMs: number | undefined, candMs: number | undefined): number {
  if (!sourceMs || !candMs) return 0.7;
  const diffSec = Math.abs(sourceMs - candMs) / 1000;
  if (diffSec <= 4) return 1.0;
  if (diffSec <= 10) return 0.88;
  if (diffSec <= 25) return 0.6;
  return 0.2;
}

function normalizeIsrc(isrc: string | undefined): string {
  return isrc ? isrc.replace(/[\s-]/g, '').trim().toUpperCase() : '';
}

function hasArtistOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return false;
  if (artistSimilarity(a, b) >= 0.5) return true;
  const setA = new Set(a.map(normalizeComparable).filter(Boolean));
  for (const artist of b) {
    const norm = normalizeComparable(artist);
    if (!norm) continue;
    for (const sa of setA) {
      if (sa === norm || sa.includes(norm) || norm.includes(sa)) {
        return true;
      }
    }
  }
  return false;
}

function isTrackMatchingTargetList(
  track: CanonicalTrack,
  targetTracks: CanonicalTrack[],
  mode: 'alternatives' | 'replace',
): boolean {
  const playableTargets = targetTracks.filter((t) => t.availability !== 'UNAVAILABLE');
  const normIsrc = normalizeIsrc(track.isrc);
  const trackVersion = classifyTrackByRules(track).versionType;

  for (const target of playableTargets) {
    if (track.trackId && target.trackId === track.trackId && track.platform === target.platform) {
      return true;
    }
    const targetIsrc = normalizeIsrc(target.isrc);
    if (normIsrc && targetIsrc && normIsrc === targetIsrc) {
      return true;
    }

    const targetVersion = classifyTrackByRules(target).versionType;
    if (
      (trackVersion === 'LIVE' && targetVersion === 'STUDIO') ||
      (trackVersion === 'STUDIO' && targetVersion === 'LIVE')
    ) {
      continue;
    }

    const sTitle = titleSimilarity(track, target);
    const sArtist = artistSimilarity(track.artists, target.artists);
    if (mode === 'replace') {
      if (sTitle >= 0.9 && sArtist >= 0.7) {
        return true;
      }
    } else {
      if (
        (sTitle >= 0.85 && sArtist >= 0.6) ||
        (sTitle >= 0.92 && hasArtistOverlap(track.artists, target.artists))
      ) {
        return true;
      }
    }
  }

  return false;
}

function hasQueryTitleOverlap(query: string, candidateTitle: string): boolean {
  const normQuery = normalizeComparable(query);
  const normCand = normalizeComparable(cleanTrackTitle(candidateTitle) || candidateTitle);
  if (!normQuery || !normCand) return false;
  if (stringSimilarity(normQuery, normCand) > 0) return true;
  const queryTokens = normQuery.split(/\s+/).filter((t) => t.length >= 2);
  for (const token of queryTokens) {
    if (normCand.includes(token)) return true;
  }
  return false;
}

interface ScanTarget {
  accountId: string;
  accountName: string;
  platform: Platform;
  playlistId: string;
  playlistName: string;
}

export class DeadTrackMonitorService {
  private running = false;

  constructor(
    private readonly ctx: DbContext,
    private readonly adapters: AdapterRegistry,
    private readonly syncService: SyncService,
    private readonly playlistPolishService?: PlaylistPolishService,
  ) {}

  isRunning(): boolean {
    return this.running;
  }

  getSettings(): DeadTrackMonitorSettings {
    const defaults = DeadTrackMonitorSettingsSchema.parse({});
    const row = this.ctx.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, SETTINGS_KEY))
      .get();
    if (!row?.valueEncrypted) {
      return defaults;
    }
    try {
      const decrypted = decryptJson<Partial<DeadTrackMonitorSettings>>(
        row.valueEncrypted,
        this.ctx.dataDir,
      );
      const parsed = DeadTrackMonitorSettingsSchema.safeParse({
        ...defaults,
        ...decrypted,
      });
      return parsed.success ? parsed.data : defaults;
    } catch {
      return defaults;
    }
  }

  saveSettings(input: Partial<DeadTrackMonitorSettings>): DeadTrackMonitorSettings {
    const parsed = DeadTrackMonitorSettingsSchema.parse(input);
    const valueEncrypted = encryptJson(parsed, this.ctx.dataDir);
    const now = Date.now();
    this.ctx.db
      .insert(appSettings)
      .values({ key: SETTINGS_KEY, valueEncrypted, updatedAt: now })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { valueEncrypted, updatedAt: now },
      })
      .run();
    return parsed;
  }

  getHistory(): DeadTrackScanRecord[] {
    const row = this.ctx.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, HISTORY_KEY))
      .get();
    if (!row?.valueEncrypted) {
      return [];
    }
    try {
      const parsed = decryptJson<DeadTrackScanRecord[]>(row.valueEncrypted, this.ctx.dataDir);
      return Array.isArray(parsed) ? parsed.slice(0, MAX_HISTORY_RECORDS) : [];
    } catch {
      return [];
    }
  }

  private appendHistory(record: DeadTrackScanRecord): void {
    const current = this.getHistory();
    const updated = [record, ...current].slice(0, MAX_HISTORY_RECORDS);
    const valueEncrypted = encryptJson(updated, this.ctx.dataDir);
    const now = Date.now();
    this.ctx.db
      .insert(appSettings)
      .values({ key: HISTORY_KEY, valueEncrypted, updatedAt: now })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { valueEncrypted, updatedAt: now },
      })
      .run();
  }

  private buildAccountNameMap(): Map<string, string> {
    const accounts = this.ctx.db.select().from(platformAccounts).all();
    return new Map(accounts.map((a) => [a.id, a.displayName]));
  }

  private rowToFindingDto(
    row: typeof deadTrackFindings.$inferSelect,
    accountNameMap: Map<string, string>,
  ): DeadTrackFindingDto {
    const track = JSON.parse(row.trackJson) as CanonicalTrack;
    const replacementTrack = row.replacementTrackJson
      ? (JSON.parse(row.replacementTrackJson) as CanonicalTrack)
      : null;

    return {
      id: row.id,
      accountId: row.accountId,
      accountName: accountNameMap.get(row.accountId) ?? row.accountId,
      platform: row.platform as Platform,
      playlistId: row.playlistId,
      playlistName: row.playlistName,
      trackId: row.trackId,
      track,
      reason: row.reason as DeadTrackReason,
      detail: row.detail ?? null,
      status: row.status as DeadTrackStatus,
      firstDetectedAt: row.firstDetectedAt,
      lastDetectedAt: row.lastDetectedAt,
      resolvedAt: row.resolvedAt ?? null,
      replacementTrack,
      replacementAccountId: row.replacementAccountId ?? null,
      replacementPlaylistId: row.replacementPlaylistId ?? null,
      replacementPlaylistName: row.replacementPlaylistName ?? null,
    };
  }

  getStatus(nextRunAt: number | null): DeadTrackMonitorStatusDto {
    const settings = this.getSettings();
    const history = this.getHistory();
    const rows = this.ctx.db.select().from(deadTrackFindings).all();

    let open = 0;
    let replaced = 0;
    let ignored = 0;
    let recovered = 0;
    const byPlatform: Partial<Record<Platform, number>> = {};

    for (const row of rows) {
      const status = row.status as DeadTrackStatus;
      if (status === 'OPEN') {
        open++;
        const plat = row.platform as Platform;
        byPlatform[plat] = (byPlatform[plat] ?? 0) + 1;
      } else if (status === 'REPLACED') {
        replaced++;
      } else if (status === 'IGNORED') {
        ignored++;
      } else if (status === 'RECOVERED') {
        recovered++;
      }
    }

    return {
      settings,
      nextRunAt,
      running: this.running,
      lastScan: history[0] ?? null,
      history,
      summary: {
        open,
        replaced,
        ignored,
        recovered,
        total: rows.length,
        byPlatform,
      },
    };
  }

  listFindings(filters?: {
    status?: DeadTrackStatus;
    platform?: Platform;
    accountId?: string;
    search?: string;
  }): DeadTrackFindingDto[] {
    const rows = this.ctx.db
      .select()
      .from(deadTrackFindings)
      .orderBy(desc(deadTrackFindings.lastDetectedAt))
      .all();

    const accountNameMap = this.buildAccountNameMap();
    const keyword = filters?.search?.trim().toLowerCase() ?? '';

    const result: DeadTrackFindingDto[] = [];
    for (const row of rows) {
      if (filters?.status && row.status !== filters.status) continue;
      if (filters?.platform && row.platform !== filters.platform) continue;
      if (filters?.accountId && row.accountId !== filters.accountId) continue;

      const dto = this.rowToFindingDto(row, accountNameMap);
      if (keyword) {
        const haystack = [
          dto.track.title,
          ...dto.track.artists,
          dto.track.album ?? '',
          dto.playlistName,
          dto.accountName,
          dto.detail ?? '',
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(keyword)) continue;
      }
      result.push(dto);
    }

    return result;
  }

  getFindingById(id: string): DeadTrackFindingDto {
    const row = this.ctx.db
      .select()
      .from(deadTrackFindings)
      .where(eq(deadTrackFindings.id, id))
      .get();
    if (!row) {
      throw new DeadTrackMonitorError('未找到对应的下架歌曲记录', 404);
    }
    return this.rowToFindingDto(row, this.buildAccountNameMap());
  }

  private async collectScanTargets(
    options: DeadTrackScanRequest | undefined,
    defaultScope: DeadTrackMonitorSettings['scanScope'],
  ): Promise<{ targets: ScanTarget[]; errors: string[] }> {
    const accounts = this.ctx.db.select().from(platformAccounts).all();
    const accountMap = new Map(accounts.map((a) => [a.id, a]));
    const targetMap = new Map<string, ScanTarget>();
    const errors: string[] = [];

    const addTarget = (t: ScanTarget) => {
      const key = `${t.accountId}::${t.playlistId}`;
      if (!targetMap.has(key)) {
        targetMap.set(key, t);
      }
    };

    if (options?.accountId && options?.playlistId) {
      const account = accountMap.get(options.accountId);
      if (!account) {
        throw new DeadTrackMonitorError('指定的平台账号不存在', 404);
      }
      addTarget({
        accountId: account.id,
        accountName: account.displayName,
        platform: account.platform as Platform,
        playlistId: options.playlistId.trim(),
        playlistName: options.playlistName?.trim() || options.playlistId.trim(),
      });
      return { targets: [...targetMap.values()], errors };
    }

    if (options?.playlistId && !options?.accountId) {
      throw new DeadTrackMonitorError('指定 playlistId 扫描时必须同时提供 accountId', 400);
    }

    const effectiveScope = options?.scope ?? defaultScope;
    const filterAccountId = options?.accountId?.trim() || null;
    if (filterAccountId && !accountMap.has(filterAccountId)) {
      throw new DeadTrackMonitorError('指定的平台账号不存在', 404);
    }

    const rules = this.ctx.db.select().from(syncRules).all();

    if (effectiveScope === 'RULE_PLAYLISTS') {
      for (const rule of rules) {
        for (const srcSpec of getRuleSourceSpecs(rule)) {
          const srcAcc = accountMap.get(srcSpec.accountId);
          if (srcAcc && (!filterAccountId || srcAcc.id === filterAccountId)) {
            addTarget({
              accountId: srcAcc.id,
              accountName: srcAcc.displayName,
              platform: srcAcc.platform as Platform,
              playlistId: srcSpec.playlistId,
              playlistName: srcSpec.playlistName?.trim() || srcSpec.playlistId,
            });
          }
        }
        const dstAcc = accountMap.get(rule.targetAccountId);
        if (dstAcc && (!filterAccountId || dstAcc.id === filterAccountId)) {
          addTarget({
            accountId: dstAcc.id,
            accountName: dstAcc.displayName,
            platform: dstAcc.platform as Platform,
            playlistId: rule.targetPlaylistId,
            playlistName: rule.targetPlaylistName?.trim() || rule.targetPlaylistId,
          });
        }
      }
      return { targets: [...targetMap.values()], errors };
    }

    // ALL_PLAYLISTS scope: query listUserPlaylists across accounts (+ rule playlists fallback for public_only)
    const targetAccounts = filterAccountId
      ? accounts.filter((a) => a.id === filterAccountId)
      : accounts;

    for (const acc of targetAccounts) {
      try {
        const accountCtx = this.syncService.loadAccountContext(acc.id);
        const adapter = this.adapters.get(accountCtx.platform);
        const playlists = await adapter.listUserPlaylists(accountCtx);
        for (const pl of playlists) {
          addTarget({
            accountId: acc.id,
            accountName: acc.displayName,
            platform: acc.platform as Platform,
            playlistId: pl.id,
            playlistName: pl.name?.trim() || pl.id,
          });
        }
      } catch (err) {
        errors.push(
          `[${acc.displayName}] 获取歌单列表失败: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // Also include rule-referenced playlists for accounts whose mode is public_only
    for (const rule of rules) {
      for (const srcSpec of getRuleSourceSpecs(rule)) {
        const srcAcc = accountMap.get(srcSpec.accountId);
        if (srcAcc && (!filterAccountId || srcAcc.id === filterAccountId)) {
          addTarget({
            accountId: srcAcc.id,
            accountName: srcAcc.displayName,
            platform: srcAcc.platform as Platform,
            playlistId: srcSpec.playlistId,
            playlistName: srcSpec.playlistName?.trim() || srcSpec.playlistId,
          });
        }
      }
      const dstAcc = accountMap.get(rule.targetAccountId);
      if (dstAcc && (!filterAccountId || dstAcc.id === filterAccountId)) {
        addTarget({
          accountId: dstAcc.id,
          accountName: dstAcc.displayName,
          platform: dstAcc.platform as Platform,
          playlistId: rule.targetPlaylistId,
          playlistName: rule.targetPlaylistName?.trim() || rule.targetPlaylistId,
        });
      }
    }

    return { targets: [...targetMap.values()], errors };
  }

  async runScan(
    trigger: 'SCHEDULED' | 'MANUAL',
    options?: DeadTrackScanRequest,
  ): Promise<DeadTrackScanRecord> {
    if (this.running) {
      throw new DeadTrackMonitorError('已有下架巡检任务正在执行中，请稍后再试', 409);
    }

    this.running = true;
    const startedAt = Date.now();
    const settings = this.getSettings();

    try {
      const { targets, errors } = await this.collectScanTargets(options, settings.scanScope);

      let playlistsScanned = 0;
      let tracksScanned = 0;
      let deadFoundCount = 0;
      let newDeadCount = 0;
      let recoveredCount = 0;
      let duplicateTracksFound = 0;
      let upgradeFindingsCount = 0;
      const runDeadCheck = trigger === 'MANUAL' || settings.enableDeadTrackScan !== false;
      const runDuplicateCheck = Boolean(settings.enableDuplicateScan && this.playlistPolishService);
      const runUpgradeCheck = Boolean(
        settings.enableVersionUpgradeScan && this.playlistPolishService,
      );
      const newlyDetected: Array<{
        platform: Platform;
        playlistName: string;
        title: string;
        artists: string[];
      }> = [];

      for (const target of targets) {
        try {
          const accountCtx = this.syncService.loadAccountContext(target.accountId);
          const adapter = this.adapters.get(accountCtx.platform);
          const tracks = await adapter.getPlaylistTracks(accountCtx, target.playlistId);

          playlistsScanned++;
          tracksScanned += tracks.length;

          if (runDuplicateCheck && this.playlistPolishService) {
            duplicateTracksFound += this.playlistPolishService.countDuplicatesInTracks(tracks);
          }

          if (
            runUpgradeCheck &&
            this.playlistPolishService &&
            accountCtx.authMode !== 'public_only' &&
            accountCtx.platform !== 'bilibili' &&
            accountCtx.platform !== 'youtube'
          ) {
            try {
              const upgRes = await this.playlistPolishService.scanVersionUpgrades({
                accountId: target.accountId,
                playlistId: target.playlistId,
                playlistName: target.playlistName,
                trigger,
                maxTracks: 100,
              });
              upgradeFindingsCount += upgRes.findings.length;
            } catch {
              // Isolate upgrade scan failure from dead-track scan
            }
          }

          if (!runDeadCheck) {
            continue;
          }

          const now = Date.now();
          const deadByTrackId = new Map<string, CanonicalTrack>();
          const playableTrackIds = new Set<string>();

          for (const track of tracks) {
            if (track.availability === 'UNAVAILABLE') {
              if (!deadByTrackId.has(track.trackId)) {
                deadByTrackId.set(track.trackId, track);
              }
            } else {
              playableTrackIds.add(track.trackId);
            }
          }

          const existingRows = this.ctx.db
            .select()
            .from(deadTrackFindings)
            .where(
              and(
                eq(deadTrackFindings.accountId, target.accountId),
                eq(deadTrackFindings.playlistId, target.playlistId),
              ),
            )
            .all();
          const existingMap = new Map(existingRows.map((r) => [r.trackId, r]));

          for (const [trackId, deadTrack] of deadByTrackId.entries()) {
            deadFoundCount++;
            const reason: DeadTrackReason = deadTrack.unavailableReason ?? 'UNPLAYABLE';
            const detail = deadTrack.unavailableDetail ?? null;
            const trackJson = JSON.stringify(deadTrack);
            const existing = existingMap.get(trackId);

            if (!existing) {
              this.ctx.db
                .insert(deadTrackFindings)
                .values({
                  id: crypto.randomUUID(),
                  accountId: target.accountId,
                  platform: target.platform,
                  playlistId: target.playlistId,
                  playlistName: target.playlistName,
                  trackId,
                  trackJson,
                  reason,
                  detail,
                  status: 'OPEN',
                  firstDetectedAt: now,
                  lastDetectedAt: now,
                  resolvedAt: null,
                })
                .run();
              newDeadCount++;
              newlyDetected.push({
                platform: target.platform,
                playlistName: target.playlistName,
                title: deadTrack.title,
                artists: deadTrack.artists,
              });
            } else if (existing.status === 'RECOVERED') {
              this.ctx.db
                .update(deadTrackFindings)
                .set({
                  playlistName: target.playlistName,
                  trackJson,
                  reason,
                  detail,
                  status: 'OPEN',
                  lastDetectedAt: now,
                  resolvedAt: null,
                })
                .where(eq(deadTrackFindings.id, existing.id))
                .run();
              newDeadCount++;
              newlyDetected.push({
                platform: target.platform,
                playlistName: target.playlistName,
                title: deadTrack.title,
                artists: deadTrack.artists,
              });
            } else {
              // Keep IGNORED / REPLACED / OPEN status intact while refreshing metadata & lastDetectedAt
              this.ctx.db
                .update(deadTrackFindings)
                .set({
                  playlistName: target.playlistName,
                  trackJson,
                  reason,
                  detail,
                  lastDetectedAt: now,
                })
                .where(eq(deadTrackFindings.id, existing.id))
                .run();
            }
          }

          // Mark previously OPEN dead tracks that are now playable (or manually removed from a non-empty playlist) as RECOVERED
          for (const existing of existingRows) {
            if (
              existing.status === 'OPEN' &&
              (playableTrackIds.has(existing.trackId) ||
                (tracks.length > 0 && !deadByTrackId.has(existing.trackId)))
            ) {
              this.ctx.db
                .update(deadTrackFindings)
                .set({
                  status: 'RECOVERED',
                  lastDetectedAt: now,
                  resolvedAt: now,
                })
                .where(eq(deadTrackFindings.id, existing.id))
                .run();
              recoveredCount++;
            }
          }
        } catch (err) {
          errors.push(
            `[${target.accountName} / ${target.playlistName}] ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      const status: DeadTrackScanRecord['status'] =
        errors.length === 0 ? 'SUCCESS' : playlistsScanned > 0 ? 'PARTIAL' : 'FAILED';

      const record: DeadTrackScanRecord = {
        id: crypto.randomUUID(),
        trigger,
        startedAt,
        finishedAt: Date.now(),
        status,
        playlistsScanned,
        tracksScanned,
        deadFoundCount,
        newDeadCount,
        recoveredCount,
        duplicateTracksFound,
        upgradeFindingsCount,
        errorMessage: errors.length > 0 ? errors.join('; ') : null,
      };

      this.appendHistory(record);

      if (
        settings.notifyOnNewDeadTracks &&
        (newDeadCount > 0 || duplicateTracksFound > 0 || upgradeFindingsCount > 0)
      ) {
        await this.notifyNewDeadTracks(record, newlyDetected);
      }

      return record;
    } finally {
      this.running = false;
    }
  }

  private async notifyNewDeadTracks(
    record: DeadTrackScanRecord,
    newlyDetected: Array<{
      platform: Platform;
      playlistName: string;
      title: string;
      artists: string[];
    }>,
  ): Promise<void> {
    try {
      const notifSettings = this.syncService.getNotificationSettings();
      const previewLines = newlyDetected
        .slice(0, 5)
        .map(
          (item) =>
            `- [${formatPlatformLabel(item.platform)}] ${item.title} (${item.artists.join('/')}) · 歌单: ${item.playlistName}`,
        );
      if (newlyDetected.length > 5) {
        previewLines.push(`... 以及另外 ${newlyDetected.length - 5} 首曲目`);
      }
      const triggerLabel = record.trigger === 'SCHEDULED' ? '定时巡检' : '手动巡检';
      const summaryParts: string[] = [];
      if (record.newDeadCount > 0) summaryParts.push(`新增 ${record.newDeadCount} 首失效歌曲`);
      if ((record.duplicateTracksFound ?? 0) > 0) {
        summaryParts.push(`发现 ${record.duplicateTracksFound} 条重复曲目`);
      }
      if ((record.upgradeFindingsCount ?? 0) > 0) {
        summaryParts.push(`发现 ${record.upgradeFindingsCount} 首可升级版本`);
      }
      if (record.recoveredCount > 0) {
        summaryParts.push(`${record.recoveredCount} 首恢复可播`);
      }
      const detailsBlock = previewLines.length > 0 ? `\n${previewLines.join('\n')}` : '';
      await dispatchNotification(notifSettings, {
        event: 'sync_finished',
        title: `Tunesync 歌单健康巡检：${summaryParts.join('、') || '巡检完成'}`,
        body: `${triggerLabel}扫描了 ${record.playlistsScanned} 个歌单（共 ${record.tracksScanned} 首曲目）：${summaryParts.join('，')}。${detailsBlock}`,
      });
    } catch {
      // Never fail scan due to notification delivery error
    }
  }

  async searchAlternatives(
    findingId: string,
    options?: DeadTrackSearchAlternativesRequest,
  ): Promise<DeadTrackAlternativesDto> {
    const finding = this.getFindingById(findingId);
    const targetAccountId = options?.targetAccountId?.trim() || finding.accountId;

    let targetAccount;
    try {
      targetAccount = this.syncService.loadAccountContext(targetAccountId);
    } catch {
      throw new DeadTrackMonitorError('目标平台账号不存在', 404);
    }

    const adapter = this.adapters.get(targetAccount.platform);
    const customQuery = options?.query?.trim();
    const cleanedTitle = cleanTrackTitle(finding.track.title) || finding.track.title;
    const primaryArtist = finding.track.artists[0] ?? '';
    const defaultQuery = `${cleanedTitle} ${primaryArtist}`.trim() || finding.track.title;
    const isManualCustomQuery = Boolean(
      customQuery &&
        customQuery.toLowerCase() !== defaultQuery.toLowerCase() &&
        customQuery.toLowerCase() !== cleanedTitle.toLowerCase(),
    );
    const queryUsed = isManualCustomQuery && customQuery ? customQuery : defaultQuery;
    const limit = Math.min(Math.max(options?.limit ?? 10, 1), 30);

    const effectiveTargetPlaylistId =
      options?.targetPlaylistId?.trim() ||
      (targetAccount.id === finding.accountId ? finding.playlistId : undefined);

    let targetTracks: CanonicalTrack[] | null = null;
    if (effectiveTargetPlaylistId) {
      try {
        targetTracks = await adapter.getPlaylistTracks(targetAccount, effectiveTargetPlaylistId);
      } catch {
        targetTracks = null;
      }
    }

    const candidateMap = new Map<string, CanonicalTrack>();
    let usedIsrcHit = false;

    // Step 1: ISRC exact lookup when no manual override query is given
    const normalizedSourceIsrc = normalizeIsrc(finding.track.isrc);
    if (!isManualCustomQuery && normalizedSourceIsrc) {
      try {
        const isrcMap = await adapter.searchByIsrc(targetAccount, [normalizedSourceIsrc]);
        const hits =
          isrcMap.get(normalizedSourceIsrc) ??
          (finding.track.isrc ? isrcMap.get(finding.track.isrc.toUpperCase()) : undefined) ??
          [];
        for (const hit of hits) {
          candidateMap.set(hit.trackId, hit);
        }
        if (hits.length > 0) {
          usedIsrcHit = true;
        }
      } catch {
        // Fall through to text search
      }
    }

    // Step 2: Text search
    const searchResults = await adapter.searchTracks(
      targetAccount,
      isManualCustomQuery && customQuery
        ? {
            title: customQuery,
            artists: [],
            rawQuery: customQuery,
            limit,
          }
        : {
            title: cleanedTitle,
            artists: finding.track.artists,
            rawQuery: defaultQuery,
            limit,
          },
    );
    for (const track of searchResults) {
      if (!candidateMap.has(track.trackId)) {
        candidateMap.set(track.trackId, track);
      }
    }

    // Step 3: Title-only fallback if results are sparse and no custom query was entered
    if (!isManualCustomQuery && candidateMap.size < 3 && cleanedTitle.length >= 2 && primaryArtist) {
      try {
        const fallbackResults = await adapter.searchTracks(targetAccount, {
          title: cleanedTitle,
          artists: [],
          rawQuery: cleanedTitle,
          limit,
        });
        for (const track of fallbackResults) {
          if (!candidateMap.has(track.trackId)) {
            candidateMap.set(track.trackId, track);
          }
        }
      } catch {
        // Best-effort fallback
      }
    }

    // Filter out unavailable candidates and the exact same dead track on the same platform
    const filtered = [...candidateMap.values()].filter((cand) => {
      if (cand.availability === 'UNAVAILABLE') return false;
      if (targetAccount.platform === finding.platform && cand.trackId === finding.trackId) {
        return false;
      }
      return true;
    });

    const sourceCls = classifyTrackByRules(finding.track);
    const scored: MatchCandidate[] = [];
    for (const cand of filtered) {
      const cls = classifyTrackByRules(cand);
      const isrcMatched =
        usedIsrcHit &&
        Boolean(normalizedSourceIsrc) &&
        normalizeIsrc(cand.isrc) === normalizedSourceIsrc;

      const sTitle = isrcMatched ? 1.0 : titleSimilarity(finding.track, cand);
      const sArtist = artistSimilarity(finding.track.artists, cand.artists);
      const sDur = durationScore(finding.track.durationMs, cand.durationMs);
      const sVer =
        cls.versionType === sourceCls.versionType
          ? 1.0
          : cls.versionType === 'STUDIO'
            ? 0.8
            : cls.versionType === 'LIVE' || cls.versionType === 'ACOUSTIC'
              ? 0.55
              : 0.25;
      const artistPenalty = !isrcMatched && sArtist < 0.35 ? 0.3 : 0;
      const titlePenalty = !isrcMatched && sTitle < 0.45 ? 0.45 : 0;
      let totalScore = Math.max(
        0,
        Math.min(
          1,
          0.38 * sTitle + 0.32 * sArtist + 0.15 * sDur + 0.15 * sVer - artistPenalty - titlePenalty,
        ),
      );
      if (!isrcMatched && sTitle === 0) {
        totalScore = Math.min(totalScore, 0.15);
      }

      if (
        !isManualCustomQuery &&
        !isrcMatched &&
        (sTitle < 0.35 || totalScore < 0.45 || (sTitle < 0.5 && sArtist < 0.5))
      ) {
        continue;
      }

      if (
        isManualCustomQuery &&
        customQuery &&
        !isrcMatched &&
        sTitle === 0 &&
        totalScore < 0.2 &&
        !hasQueryTitleOverlap(customQuery, cand.title)
      ) {
        continue;
      }

      const reasonParts: string[] = [];
      if (isrcMatched) {
        reasonParts.push('ISRC 精确命中');
      } else {
        reasonParts.push(
          `标题 ${(sTitle * 100).toFixed(0)}% / 歌手 ${(sArtist * 100).toFixed(0)}%`,
        );
      }
      reasonParts.push(`版本=${cls.versionType}`);

      const candAlreadyInTarget = targetTracks
        ? isTrackMatchingTargetList(cand, targetTracks, 'alternatives')
        : undefined;

      scored.push({
        track: {
          ...cand,
          versionType: cls.versionType,
          versionConfidence: cls.confidence,
          classifierSource: cls.source,
        },
        score: Number(totalScore.toFixed(3)),
        versionType: cls.versionType,
        classifierSource: cls.source,
        reason: reasonParts.join(' · '),
        ...(candAlreadyInTarget !== undefined
          ? { alreadyInTargetPlaylist: candAlreadyInTarget }
          : {}),
      });
    }

    scored.sort((a, b) => b.score - a.score);
    const limitedCandidates = scored.slice(0, limit);
    const findingAlreadyInTarget = targetTracks
      ? isTrackMatchingTargetList(finding.track, targetTracks, 'alternatives')
      : false;
    const alreadyInTargetPlaylist = targetTracks
      ? Boolean(findingAlreadyInTarget || limitedCandidates[0]?.alreadyInTargetPlaylist)
      : undefined;

    return {
      finding,
      targetAccountId: targetAccount.id,
      targetPlatform: targetAccount.platform,
      targetAccountName: targetAccount.displayName,
      targetPlaylistId: effectiveTargetPlaylistId ?? null,
      ...(alreadyInTargetPlaylist !== undefined ? { alreadyInTargetPlaylist } : {}),
      queryUsed,
      candidates: limitedCandidates,
    };
  }

  async replaceDeadTrack(
    findingId: string,
    options: DeadTrackReplaceRequest,
  ): Promise<DeadTrackReplaceResultDto> {
    const finding = this.getFindingById(findingId);
    const replacementTrack = options.replacementTrack;

    if (replacementTrack.availability === 'UNAVAILABLE') {
      throw new DeadTrackMonitorError('所选替代曲目当前不可播放，请选择其他可用版本', 400);
    }

    const targetAccountId = options.targetAccountId?.trim() || finding.accountId;
    const isSameAccount = targetAccountId === finding.accountId;

    let targetAccount;
    try {
      targetAccount = this.syncService.loadAccountContext(targetAccountId);
    } catch {
      throw new DeadTrackMonitorError('目标平台账号不存在', 404);
    }

    if (replacementTrack.platform !== targetAccount.platform) {
      throw new DeadTrackMonitorError('替代曲目所属平台与目标账号不一致', 400);
    }

    let targetPlaylistId: string;
    let targetPlaylistName: string;

    if (isSameAccount) {
      targetPlaylistId = options.targetPlaylistId?.trim() || finding.playlistId;
      targetPlaylistName =
        options.targetPlaylistName?.trim() ||
        (targetPlaylistId === finding.playlistId ? finding.playlistName : targetPlaylistId);
    } else {
      targetPlaylistId = options.targetPlaylistId?.trim() || '';
      if (!targetPlaylistId) {
        throw new DeadTrackMonitorError('跨账号/跨平台救援替换必须指定目标歌单 targetPlaylistId', 400);
      }
      targetPlaylistName = options.targetPlaylistName?.trim() || targetPlaylistId;
    }

    const targetAdapter = this.adapters.get(targetAccount.platform);

    let alreadyExisted = false;
    try {
      const existingTracks = await targetAdapter.getPlaylistTracks(targetAccount, targetPlaylistId);
      alreadyExisted = isTrackMatchingTargetList(replacementTrack, existingTracks, 'replace');
    } catch {
      alreadyExisted = false;
    }

    if (!alreadyExisted) {
      await targetAdapter.addTracks(targetAccount, targetPlaylistId, [replacementTrack.trackId]);
    }

    let removedOriginal = false;
    let warning: string | undefined;

    if (isSameAccount && options.removeDeadTrack !== false) {
      if (targetAdapter.removeTracks) {
        try {
          await targetAdapter.removeTracks(targetAccount, finding.playlistId, [finding.trackId]);
          removedOriginal = true;
        } catch (err) {
          warning = alreadyExisted
            ? `目标歌单中已存在该曲目，但移除原下架曲目失败: ${err instanceof Error ? err.message : String(err)}`
            : `新版本已加入歌单，但移除原下架曲目失败: ${err instanceof Error ? err.message : String(err)}`;
        }
      } else {
        warning = alreadyExisted
          ? '目标歌单中已存在该曲目，当前平台暂不支持自动移除原下架曲目'
          : '新版本已加入歌单，当前平台暂不支持自动移除原下架曲目';
      }
    }

    const now = Date.now();
    this.ctx.db
      .update(deadTrackFindings)
      .set({
        status: 'REPLACED',
        resolvedAt: now,
        replacementTrackJson: JSON.stringify(replacementTrack),
        replacementAccountId: targetAccount.id,
        replacementPlaylistId: targetPlaylistId,
        replacementPlaylistName: targetPlaylistName,
      })
      .where(eq(deadTrackFindings.id, finding.id))
      .run();

    const updatedFinding = this.getFindingById(finding.id);
    const message = alreadyExisted
      ? '目标歌单中已存在该曲目，已跳过重复写入并标记为已处理'
      : isSameAccount
        ? removedOriginal
          ? `已将「${replacementTrack.title}」加入歌单并移除原下架曲目`
          : `已将「${replacementTrack.title}」加入歌单`
        : `已跨平台将「${replacementTrack.title}」救援写入目标歌单「${targetPlaylistName}」`;

    return {
      finding: updatedFinding,
      removedOriginal,
      alreadyExisted,
      ...(warning ? { warning } : {}),
      message,
    };
  }

  updateFindingStatus(id: string, status: 'OPEN' | 'IGNORED'): DeadTrackFindingDto {
    const existing = this.ctx.db
      .select()
      .from(deadTrackFindings)
      .where(eq(deadTrackFindings.id, id))
      .get();
    if (!existing) {
      throw new DeadTrackMonitorError('未找到对应的下架歌曲记录', 404);
    }

    const resolvedAt = status === 'IGNORED' ? Date.now() : null;
    this.ctx.db
      .update(deadTrackFindings)
      .set({ status, resolvedAt })
      .where(eq(deadTrackFindings.id, id))
      .run();

    return this.getFindingById(id);
  }

  batchUpdateFindingStatus(
    ids: string[],
    status: 'OPEN' | 'IGNORED',
  ): { updated: number; status: 'OPEN' | 'IGNORED' } {
    const uniqueIds = [...new Set(ids.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) {
      return { updated: 0, status };
    }
    const resolvedAt = status === 'IGNORED' ? Date.now() : null;
    const res = this.ctx.db
      .update(deadTrackFindings)
      .set({ status, resolvedAt })
      .where(inArray(deadTrackFindings.id, uniqueIds))
      .run();

    return { updated: res.changes, status };
  }

  deleteFinding(id: string): { deleted: true; id: string } {
    const existing = this.ctx.db
      .select()
      .from(deadTrackFindings)
      .where(eq(deadTrackFindings.id, id))
      .get();
    if (!existing) {
      throw new DeadTrackMonitorError('未找到对应的下架歌曲记录', 404);
    }
    this.ctx.db.delete(deadTrackFindings).where(eq(deadTrackFindings.id, id)).run();
    return { deleted: true, id };
  }
}
