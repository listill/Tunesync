import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { runMaybeAsync } from '../core/async-jobs.js';
import { DailyDiscoveryError } from '../core/daily-discovery.js';
import type { ReleaseRadarService } from '../core/release-radar.js';
import type { SyncScheduler } from '../core/scheduler.js';

const RadarTargetSchema = z.object({
  accountId: z.string().min(1),
  platform: z.string().optional(),
  accountName: z.string().optional(),
  playlistId: z.string().min(1),
  playlistName: z.string().default(''),
  mode: z.enum(['replace', 'append', 'daily_new']).default('replace'),
  managedByTunesync: z.boolean().optional(),
});

const UpdateRadarConfigSchema = z.object({
  enabled: z.boolean().optional(),
  frequency: z.enum(['daily', 'weekly']).optional(),
  dayOfWeek: z.number().int().min(0).max(6).optional(),
  timeOfDay: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  windowDays: z.number().int().min(7).max(90).optional(),
  artistLimit: z.number().int().min(5).max(80).optional(),
  includeSingles: z.boolean().optional(),
  includeAlbums: z.boolean().optional(),
  notifyOnNew: z.boolean().optional(),
  targets: z.array(RadarTargetSchema).optional(),
});

const ScanRadarSchema = z.object({
  windowDays: z.number().int().min(7).max(90).optional(),
  artistLimit: z.number().int().min(5).max(80).optional(),
  pushToTargets: z.boolean().optional(),
  notify: z.boolean().optional(),
  background: z.boolean().optional(),
});

const CreateRadarTargetSchema = z.object({
  accountId: z.string().min(1),
  name: z.string().max(120).optional(),
  mode: z.enum(['replace', 'append', 'daily_new']).optional(),
});

const SaveRadarTrackSchema = z.object({
  runId: z.string().min(1),
  accountId: z.string().min(1),
  playlistId: z.string().min(1),
  playlistName: z.string().optional(),
});

export function registerReleaseRadarRoutes(
  app: FastifyInstance,
  releaseRadarService: ReleaseRadarService,
  scheduler: SyncScheduler,
): void {
  app.get('/api/release-radar/config', async () => {
    const cfg = releaseRadarService.getConfig();
    return {
      ...cfg,
      nextRunAt: scheduler.getNextReleaseRadarAt(),
    };
  });

  app.put('/api/release-radar/config', async (req, reply) => {
    const parsed = UpdateRadarConfigSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '新歌雷达配置参数无效', details: parsed.error.flatten() });
    }
    try {
      const updated = releaseRadarService.updateConfig({
        ...parsed.data,
        targets: parsed.data.targets?.map((t) => ({
          accountId: t.accountId,
          platform: (t.platform ?? 'qqmusic') as never,
          playlistId: t.playlistId,
          playlistName: t.playlistName,
          mode: t.mode,
          managedByTunesync: t.managedByTunesync,
        })),
      });
      scheduler.reloadReleaseRadar();
      return {
        ...updated,
        nextRunAt: scheduler.getNextReleaseRadarAt(),
      };
    } catch (err) {
      if (err instanceof DailyDiscoveryError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  app.get('/api/release-radar/latest', async (req) => {
    const q = req.query as { limit?: string };
    return releaseRadarService.getLatest(q.limit ? Number(q.limit) : 10);
  });

  app.post('/api/release-radar/scan', async (req, reply) => {
    const parsed = ScanRadarSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '扫描参数无效' });
    }
    if (parsed.data.background) {
      const started = releaseRadarService.startBackgroundScan(parsed.data);
      return reply.code(202).send(started);
    }
    return runMaybeAsync(req, reply, 'release-radar:scan', async () =>
      releaseRadarService.scanNewReleases(parsed.data),
    );
  });

  app.delete('/api/release-radar/runs/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const deleted = releaseRadarService.deleteRun(id);
    if (!deleted) return reply.code(404).send({ error: '扫描记录不存在' });
    return { ok: true };
  });

  app.delete('/api/release-radar/runs/:runId/tracks/:trackId', async (req, reply) => {
    const { runId, trackId } = req.params as { runId: string; trackId: string };
    const updated = releaseRadarService.deleteTrackFromRun(runId, trackId);
    if (!updated) return reply.code(404).send({ error: '扫描记录不存在' });
    return updated;
  });

  app.post('/api/release-radar/runs/:runId/block-artist', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const body = (req.body as { artistName?: string } | undefined) ?? {};
    const artistName = body.artistName?.trim();
    if (!artistName) return reply.code(400).send({ error: '歌手名称不能为空' });
    const updated = releaseRadarService.removeArtistFromRun(runId, artistName);
    if (!updated) return reply.code(404).send({ error: '扫描记录不存在' });
    return updated;
  });

  app.post('/api/release-radar/targets/create-playlist', async (req, reply) => {
    const parsed = CreateRadarTargetSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '创建新歌雷达歌单参数无效' });
    }
    try {
      const res = await releaseRadarService.createManagedTargetPlaylist(parsed.data);
      scheduler.reloadReleaseRadar();
      return reply.code(201).send(res);
    } catch (err) {
      if (err instanceof DailyDiscoveryError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(502).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/release-radar/tracks/:trackId/save', async (req, reply) => {
    const { trackId } = req.params as { trackId: string };
    const parsed = SaveRadarTrackSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '收藏新歌参数无效' });
    }
    try {
      return await releaseRadarService.saveTrackToPlaylist({
        trackId,
        ...parsed.data,
      });
    } catch (err) {
      if (err instanceof DailyDiscoveryError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(502).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
