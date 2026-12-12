import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { runMaybeAsync } from '../core/async-jobs.js';
import {
  PlaylistPolishError,
  type PlaylistPolishService,
} from '../core/playlist-polish.js';

const PreviewSchema = z.object({
  accountId: z.string().min(1),
  playlistId: z.string().min(1),
  playlistName: z.string().optional(),
  sortBy: z
    .enum(['release_date_desc', 'release_date_asc', 'artist_asc', 'title_asc', 'duration_asc'])
    .optional(),
});

const DeduplicateSchema = z.object({
  accountId: z.string().min(1),
  playlistId: z.string().min(1),
  removals: z
    .array(
      z.object({
        keepTrackId: z.string().min(1),
        duplicateTrackIds: z.array(z.string().min(1)).min(1),
      }),
    )
    .min(1),
});

const SortSchema = z.object({
  accountId: z.string().min(1),
  playlistId: z.string().min(1),
  orderedTrackIds: z.array(z.string().min(1)).min(1),
});

const UpgradeScanSchema = z.object({
  accountId: z.string().min(1),
  playlistId: z.string().min(1),
  playlistName: z.string().optional(),
  kinds: z
    .array(z.enum(['COMPILATION_TO_ALBUM', 'LIVE_TO_STUDIO', 'REMASTER_OR_HIRES']))
    .optional(),
  maxTracks: z.number().int().min(0).max(2000).optional(),
  background: z.boolean().optional(),
});

const UpgradeApplySchema = z.object({
  accountId: z.string().min(1),
  playlistId: z.string().min(1),
  runId: z.string().min(1).optional(),
  replacements: z
    .array(
      z.object({
        oldTrackId: z.string().min(1),
        newTrackId: z.string().min(1),
      }),
    )
    .min(1),
});

function getPolishErrorStatus(err: unknown): number {
  if (err instanceof PlaylistPolishError) return err.statusCode;
  return 400;
}

export function registerPlaylistPolishRoutes(
  app: FastifyInstance,
  polishService: PlaylistPolishService,
): void {
  app.post('/api/playlist-polish/preview', async (req, reply) => {
    const parsed = PreviewSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '歌单预览参数无效', details: parsed.error.flatten() });
    }
    try {
      return await polishService.previewPlaylistPolish(parsed.data);
    } catch (err) {
      return reply.code(getPolishErrorStatus(err)).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/playlist-polish/deduplicate', async (req, reply) => {
    const parsed = DeduplicateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '去重参数无效', details: parsed.error.flatten() });
    }
    try {
      return await polishService.applyDeduplicate(parsed.data);
    } catch (err) {
      return reply.code(getPolishErrorStatus(err)).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/playlist-polish/sort', async (req, reply) => {
    const parsed = SortSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '排序参数无效', details: parsed.error.flatten() });
    }
    try {
      return await polishService.applySort(parsed.data);
    } catch (err) {
      return reply.code(getPolishErrorStatus(err)).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/playlist-polish/upgrade-runs', async (req) => {
    const q = req.query as { limit?: string };
    return {
      runs: polishService.listUpgradeRuns(q.limit ? Number(q.limit) : 20),
    };
  });

  app.delete('/api/playlist-polish/upgrade-runs/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const deleted = polishService.deleteUpgradeRun(id);
    if (!deleted) {
      return reply.code(404).send({ error: '巡检记录不存在' });
    }
    return { ok: true };
  });

  app.post('/api/playlist-polish/upgrade-scan', async (req, reply) => {
    const parsed = UpgradeScanSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '版本升级扫描参数无效', details: parsed.error.flatten() });
    }
    if (parsed.data.background) {
      try {
        const started = polishService.startBackgroundUpgradeScan(parsed.data);
        return reply.code(202).send(started);
      } catch (err) {
        return reply.code(getPolishErrorStatus(err)).send({
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return runMaybeAsync(
      req,
      reply,
      'playlist-polish:upgrade-scan',
      async () => polishService.scanVersionUpgrades(parsed.data),
      { getErrorStatusCode: getPolishErrorStatus },
    );
  });

  app.post('/api/playlist-polish/upgrade-apply', async (req, reply) => {
    const parsed = UpgradeApplySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '版本替换参数无效', details: parsed.error.flatten() });
    }
    try {
      return await polishService.applyVersionUpgrades(parsed.data);
    } catch (err) {
      return reply.code(getPolishErrorStatus(err)).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
