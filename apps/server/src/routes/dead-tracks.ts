import type { FastifyInstance } from 'fastify';
import {
  DeadTrackBatchStatusSchema,
  DeadTrackMonitorSettingsSchema,
  DeadTrackReplaceSchema,
  DeadTrackScanRequestSchema,
  DeadTrackSearchAlternativesSchema,
  DeadTrackStatusSchema,
  DeadTrackUpdateStatusSchema,
  PlatformSchema,
  type DeadTrackStatus,
  type Platform,
} from '@tunesync/shared';
import {
  DeadTrackMonitorError,
  type DeadTrackMonitorService,
} from '../core/dead-track-monitor.js';
import type { SyncScheduler } from '../core/scheduler.js';
import { runMaybeAsync } from '../core/async-jobs.js';

function getErrorStatusCode(err: unknown): number {
  if (err instanceof DeadTrackMonitorError) {
    return err.statusCode;
  }
  return 400;
}

export function registerDeadTrackRoutes(
  app: FastifyInstance,
  deadTrackMonitor: DeadTrackMonitorService,
  scheduler: SyncScheduler,
): void {
  app.get('/api/dead-tracks/status', async () => {
    return deadTrackMonitor.getStatus(scheduler.getNextDeadTrackScanAt());
  });

  app.put('/api/dead-tracks/settings', async (req, reply) => {
    const parsed = DeadTrackMonitorSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '下架巡检配置参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      deadTrackMonitor.saveSettings(parsed.data);
      scheduler.reloadDeadTrackMonitor();
      return deadTrackMonitor.getStatus(scheduler.getNextDeadTrackScanAt());
    } catch (err) {
      return reply.code(getErrorStatusCode(err)).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/dead-tracks/scan', async (req, reply) => {
    const parsed = DeadTrackScanRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '扫描请求参数无效',
        details: parsed.error.flatten(),
      });
    }
    return runMaybeAsync(
      req,
      reply,
      'dead-tracks-scan',
      async () => {
        const scan = await deadTrackMonitor.runScan('MANUAL', parsed.data);
        const status = deadTrackMonitor.getStatus(scheduler.getNextDeadTrackScanAt());
        return { scan, status };
      },
      { getErrorStatusCode },
    );
  });

  app.get('/api/dead-tracks', async (req, reply) => {
    const query = req.query as {
      status?: string;
      platform?: string;
      accountId?: string;
      search?: string;
    };

    let statusFilter: DeadTrackStatus | undefined;
    if (query.status && query.status !== 'ALL') {
      const parsedStatus = DeadTrackStatusSchema.safeParse(query.status);
      if (!parsedStatus.success) {
        return reply.code(400).send({ error: `无效的状态筛选参数: ${query.status}` });
      }
      statusFilter = parsedStatus.data;
    }

    let platformFilter: Platform | undefined;
    if (query.platform && query.platform !== 'ALL') {
      const parsedPlatform = PlatformSchema.safeParse(query.platform);
      if (!parsedPlatform.success) {
        return reply.code(400).send({ error: `无效的平台筛选参数: ${query.platform}` });
      }
      platformFilter = parsedPlatform.data;
    }

    return deadTrackMonitor.listFindings({
      status: statusFilter,
      platform: platformFilter,
      accountId: query.accountId?.trim() || undefined,
      search: query.search?.trim() || undefined,
    });
  });

  app.post('/api/dead-tracks/batch-status', async (req, reply) => {
    const parsed = DeadTrackBatchStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: '批量状态更新参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      return deadTrackMonitor.batchUpdateFindingStatus(parsed.data.ids, parsed.data.status);
    } catch (err) {
      return reply.code(getErrorStatusCode(err)).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/dead-tracks/:id/alternatives', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = DeadTrackSearchAlternativesSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '搜索替代版本参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      return await deadTrackMonitor.searchAlternatives(id, parsed.data);
    } catch (err) {
      return reply.code(getErrorStatusCode(err)).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/dead-tracks/:id/replace', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = DeadTrackReplaceSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: '替换曲目参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      return await deadTrackMonitor.replaceDeadTrack(id, parsed.data);
    } catch (err) {
      return reply.code(getErrorStatusCode(err)).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.patch('/api/dead-tracks/:id/status', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = DeadTrackUpdateStatusSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({
        error: '状态更新参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      return deadTrackMonitor.updateFindingStatus(id, parsed.data.status);
    } catch (err) {
      return reply.code(getErrorStatusCode(err)).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.delete('/api/dead-tracks/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return deadTrackMonitor.deleteFinding(id);
    } catch (err) {
      return reply.code(getErrorStatusCode(err)).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
