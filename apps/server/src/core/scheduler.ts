import { Cron } from 'croner';
import { eq } from 'drizzle-orm';
import type { AutoBackupSettings } from '@tunesync/shared';
import { smartPlaylistRules, syncRules, type DbContext } from '../db/index.js';
import type { AutoBackupService } from './auto-backup.js';
import type { DailyDiscoveryService } from './daily-discovery.js';
import type { DeadTrackMonitorService } from './dead-track-monitor.js';
import type { ReleaseRadarService } from './release-radar.js';
import type { SmartPlaylistService } from './smart-playlists.js';
import type { SyncService } from './sync-engine.js';

function minutesToCron(minutes: number): string {
  if (minutes >= 10080) return '0 4 * * 1';
  const clamped = Math.max(5, Math.min(1440, Math.round(minutes)));
  if (clamped < 60) {
    return `*/${clamped} * * * *`;
  }
  const hours = Math.max(1, Math.min(24, Math.round(clamped / 60)));
  if (hours >= 24) return '0 3 * * *';
  return `0 */${hours} * * *`;
}

function autoBackupToCron(
  settings: Pick<AutoBackupSettings, 'frequency' | 'timeOfDay' | 'dayOfWeek'>,
): string {
  const [hourRaw, minuteRaw] = settings.timeOfDay.split(':');
  const hour = Math.max(0, Math.min(23, Number(hourRaw) || 0));
  const minute = Math.max(0, Math.min(59, Number(minuteRaw) || 0));
  if (settings.frequency === 'weekly') {
    const dow = Math.max(0, Math.min(6, Math.round(settings.dayOfWeek)));
    return `${minute} ${hour} * * ${dow}`;
  }
  return `${minute} ${hour} * * *`;
}

export class SyncScheduler {
  private readonly jobs = new Map<string, Cron>();
  private readonly smartJobs = new Map<string, Cron>();
  private autoBackupJob: Cron | null = null;
  private deadTrackJob: Cron | null = null;
  private dailyDiscoveryJob: Cron | null = null;
  private releaseRadarJob: Cron | null = null;

  constructor(
    private readonly ctx: DbContext,
    private readonly syncService: SyncService,
    private readonly autoBackupService?: AutoBackupService,
    private readonly deadTrackMonitor?: DeadTrackMonitorService,
    private readonly smartPlaylistService?: SmartPlaylistService,
    private readonly dailyDiscoveryService?: DailyDiscoveryService,
    private readonly releaseRadarService?: ReleaseRadarService,
  ) {}

  startAll(): void {
    const rules = this.ctx.db.select().from(syncRules).all();
    for (const rule of rules) {
      if (rule.enabled) {
        this.scheduleRule(rule.id, rule.pollIntervalMinutes);
      }
    }
    if (this.smartPlaylistService) {
      const smartRules = this.ctx.db.select().from(smartPlaylistRules).all();
      for (const sRule of smartRules) {
        if (sRule.enabled && sRule.pollIntervalMinutes > 0) {
          this.scheduleSmartRule(sRule.id, sRule.pollIntervalMinutes);
        }
      }
    }
    this.reloadAutoBackup();
    this.reloadDeadTrackMonitor();
    this.reloadDailyDiscovery();
    this.reloadReleaseRadar();
  }

  scheduleRule(ruleId: string, pollIntervalMinutes: number): void {
    this.unscheduleRule(ruleId);
    const expr = minutesToCron(pollIntervalMinutes);
    const job = new Cron(expr, { protect: true }, async () => {
      try {
        await this.syncService.runSyncRule(ruleId);
      } catch (err) {
        console.error(`[scheduler] Rule ${ruleId} failed:`, err);
      }
    });
    this.jobs.set(ruleId, job);
  }

  reloadRule(ruleId: string): void {
    const rule = this.ctx.db.select().from(syncRules).where(eq(syncRules.id, ruleId)).get();
    if (!rule || !rule.enabled) {
      this.unscheduleRule(ruleId);
      return;
    }
    this.scheduleRule(rule.id, rule.pollIntervalMinutes);
  }

  unscheduleRule(ruleId: string): void {
    const existing = this.jobs.get(ruleId);
    if (existing) {
      existing.stop();
      this.jobs.delete(ruleId);
    }
  }

  scheduleSmartRule(ruleId: string, pollIntervalMinutes: number): void {
    this.unscheduleSmartRule(ruleId);
    if (!this.smartPlaylistService || pollIntervalMinutes <= 0) {
      return;
    }
    const expr = minutesToCron(pollIntervalMinutes);
    const job = new Cron(expr, { protect: true }, async () => {
      try {
        await this.smartPlaylistService?.runRule(ruleId, { dryRun: false });
      } catch (err) {
        console.error(`[scheduler] Smart playlist rule ${ruleId} failed:`, err);
      }
    });
    this.smartJobs.set(ruleId, job);
  }

  reloadSmartRule(ruleId: string): void {
    const rule = this.ctx.db
      .select()
      .from(smartPlaylistRules)
      .where(eq(smartPlaylistRules.id, ruleId))
      .get();
    if (!rule || !rule.enabled || rule.pollIntervalMinutes <= 0) {
      this.unscheduleSmartRule(ruleId);
      return;
    }
    this.scheduleSmartRule(rule.id, rule.pollIntervalMinutes);
  }

  unscheduleSmartRule(ruleId: string): void {
    const existing = this.smartJobs.get(ruleId);
    if (existing) {
      existing.stop();
      this.smartJobs.delete(ruleId);
    }
  }

  reloadAutoBackup(): void {
    if (this.autoBackupJob) {
      this.autoBackupJob.stop();
      this.autoBackupJob = null;
    }
    if (!this.autoBackupService) {
      return;
    }
    const settings = this.autoBackupService.getSanitizedSettings();
    if (!settings.enabled) {
      return;
    }
    const expr = autoBackupToCron(settings);
    this.autoBackupJob = new Cron(expr, { protect: true }, async () => {
      try {
        await this.autoBackupService?.runAutoBackup('SCHEDULED');
      } catch (err) {
        console.error('[scheduler] Auto-backup failed:', err);
      }
    });
  }

  getNextAutoBackupRunAt(): number | null {
    if (this.autoBackupJob) {
      return this.autoBackupJob.nextRun()?.getTime() ?? null;
    }
    if (!this.autoBackupService) {
      return null;
    }
    const settings = this.autoBackupService.getSanitizedSettings();
    if (!settings.enabled) {
      return null;
    }
    const probe = new Cron(autoBackupToCron(settings), { paused: true });
    const next = probe.nextRun()?.getTime() ?? null;
    probe.stop();
    return next;
  }

  reloadDeadTrackMonitor(): void {
    if (this.deadTrackJob) {
      this.deadTrackJob.stop();
      this.deadTrackJob = null;
    }
    if (!this.deadTrackMonitor) {
      return;
    }
    const settings = this.deadTrackMonitor.getSettings();
    if (!settings.enabled) {
      return;
    }
    const expr = autoBackupToCron(settings);
    this.deadTrackJob = new Cron(expr, { protect: true }, async () => {
      try {
        await this.deadTrackMonitor?.runScan('SCHEDULED');
      } catch (err) {
        console.error('[scheduler] Dead-track monitor scan failed:', err);
      }
    });
  }

  getNextDeadTrackScanAt(): number | null {
    if (this.deadTrackJob) {
      return this.deadTrackJob.nextRun()?.getTime() ?? null;
    }
    if (!this.deadTrackMonitor) {
      return null;
    }
    const settings = this.deadTrackMonitor.getSettings();
    if (!settings.enabled) {
      return null;
    }
    const probe = new Cron(autoBackupToCron(settings), { paused: true });
    const next = probe.nextRun()?.getTime() ?? null;
    probe.stop();
    return next;
  }

  reloadDailyDiscovery(): void {
    if (this.dailyDiscoveryJob) {
      this.dailyDiscoveryJob.stop();
      this.dailyDiscoveryJob = null;
    }
    if (!this.dailyDiscoveryService) {
      return;
    }
    const cfg = this.dailyDiscoveryService.getConfig();
    if (!cfg.enabled) {
      return;
    }
    const expr = autoBackupToCron({
      frequency: 'daily',
      timeOfDay: cfg.scheduleTime || '07:30',
      dayOfWeek: 0,
    });
    this.dailyDiscoveryJob = new Cron(expr, { protect: true }, async () => {
      try {
        await this.dailyDiscoveryService?.generateDailyMix({ pushToTargets: true });
      } catch (err) {
        console.error('[scheduler] Daily discovery run failed:', err);
      }
    });
  }

  getNextDailyDiscoveryAt(): number | null {
    if (this.dailyDiscoveryJob) {
      return this.dailyDiscoveryJob.nextRun()?.getTime() ?? null;
    }
    if (!this.dailyDiscoveryService) return null;
    const cfg = this.dailyDiscoveryService.getConfig();
    if (!cfg.enabled) return null;
    const probe = new Cron(
      autoBackupToCron({
        frequency: 'daily',
        timeOfDay: cfg.scheduleTime || '07:30',
        dayOfWeek: 0,
      }),
      { paused: true },
    );
    const next = probe.nextRun()?.getTime() ?? null;
    probe.stop();
    return next;
  }

  reloadReleaseRadar(): void {
    if (this.releaseRadarJob) {
      this.releaseRadarJob.stop();
      this.releaseRadarJob = null;
    }
    if (!this.releaseRadarService) {
      return;
    }
    const cfg = this.releaseRadarService.getConfig();
    if (!cfg.enabled) {
      return;
    }
    const expr = autoBackupToCron({
      frequency: cfg.frequency,
      timeOfDay: cfg.timeOfDay || '09:00',
      dayOfWeek: cfg.dayOfWeek,
    });
    this.releaseRadarJob = new Cron(expr, { protect: true }, async () => {
      try {
        await this.releaseRadarService?.scanNewReleases({
          pushToTargets: true,
          notify: cfg.notifyOnNew,
        });
      } catch (err) {
        console.error('[scheduler] Release radar scan failed:', err);
      }
    });
  }

  getNextReleaseRadarAt(): number | null {
    if (this.releaseRadarJob) {
      return this.releaseRadarJob.nextRun()?.getTime() ?? null;
    }
    if (!this.releaseRadarService) return null;
    const cfg = this.releaseRadarService.getConfig();
    if (!cfg.enabled) return null;
    const probe = new Cron(
      autoBackupToCron({
        frequency: cfg.frequency,
        timeOfDay: cfg.timeOfDay || '09:00',
        dayOfWeek: cfg.dayOfWeek,
      }),
      { paused: true },
    );
    const next = probe.nextRun()?.getTime() ?? null;
    probe.stop();
    return next;
  }

  stopAll(): void {
    for (const job of this.jobs.values()) {
      job.stop();
    }
    this.jobs.clear();
    for (const job of this.smartJobs.values()) {
      job.stop();
    }
    this.smartJobs.clear();
    if (this.autoBackupJob) {
      this.autoBackupJob.stop();
      this.autoBackupJob = null;
    }
    if (this.deadTrackJob) {
      this.deadTrackJob.stop();
      this.deadTrackJob = null;
    }
    if (this.dailyDiscoveryJob) {
      this.dailyDiscoveryJob.stop();
      this.dailyDiscoveryJob = null;
    }
    if (this.releaseRadarJob) {
      this.releaseRadarJob.stop();
      this.releaseRadarJob = null;
    }
  }
}
