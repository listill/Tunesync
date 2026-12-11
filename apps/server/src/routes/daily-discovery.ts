import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { runMaybeAsync } from '../core/async-jobs.js';
import {
  DailyDiscoveryError,
  type DailyDiscoveryService,
} from '../core/daily-discovery.js';
import type { SyncScheduler } from '../core/scheduler.js';

const TargetSchema = z.object({
  accountId: z.string().min(1),
  platform: z.string().optional(),
  accountName: z.string().optional(),
  playlistId: z.string().min(1),
  playlistName: z.string().default(''),
  mode: z.enum(['replace', 'append', 'daily_new']).default('replace'),
  managedByTunesync: z.boolean().optional(),
});

const BlockedTrackSchema = z.object({
  key: z.string().optional(),
  title: z.string().min(1),
  artist: z.string().default(''),
  blockedAt: z.number().optional(),
});

const UpdateConfigSchema = z.object({
  enabled: z.boolean().optional(),
  scheduleTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  trackCount: z.number().int().min(5).max(50).optional(),
  maxPerArtist: z.number().int().min(1).max(5).optional(),
  cooldownDays: z.number().int().min(1).max(180).optional(),
  exploreRatio: z.number().int().min(0).max(80).optional(),
  minArtistTracks: z.number().int().min(1).max(20).optional(),
  useAiExplore: z.boolean().optional(),
  preferStudioOnly: z.boolean().optional(),
  targets: z.array(TargetSchema).optional(),
  pinnedArtists: z.array(z.string()).optional(),
  blockedArtists: z.array(z.string()).optional(),
  blockedTracks: z.array(BlockedTrackSchema).optional(),
});

const GenerateSchema = z.object({
  pushToTargets: z.boolean().optional(),
  runDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const ArtistToggleSchema = z.object({
  artist: z.string().min(1),
  active: z.boolean(),
});

const CreateManagedTargetSchema = z.object({
  accountId: z.string().min(1),
  name: z.string().max(120).optional(),
  mode: z.enum(['replace', 'append', 'daily_new']).optional(),
});

const BindEmptyTargetSchema = z.object({
  accountId: z.string().min(1),
  playlistId: z.string().min(1),
  playlistName: z.string().max(200).optional(),
  mode: z.enum(['replace', 'append']).optional(),
});

const SaveTrackSchema = z.object({
  accountId: z.string().min(1),
  playlistId: z.string().min(1),
  playlistName: z.string().optional(),
});

const BlockTrackBodySchema = z.object({
  title: z.string().min(1),
  artist: z.string().default(''),
});

export function registerDailyDiscoveryRoutes(
  app: FastifyInstance,
  dailyDiscoveryService: DailyDiscoveryService,
  scheduler: SyncScheduler,
): void {
  app.get('/api/daily-discovery/config', async () => {
    const config = dailyDiscoveryService.getConfig();
    return {
      ...config,
      nextRunAt: scheduler.getNextDailyDiscoveryAt(),
    };
  });

  app.put('/api/daily-discovery/config', async (req, reply) => {
    const parsed = UpdateConfigSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '每日发现配置参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      const updated = dailyDiscoveryService.updateConfig({
        ...parsed.data,
        targets: parsed.data.targets?.map((t) => ({
          accountId: t.accountId,
          platform: (t.platform ?? 'qqmusic') as never,
          playlistId: t.playlistId,
          playlistName: t.playlistName,
          mode: t.mode,
          managedByTunesync: t.managedByTunesync,
        })),
        blockedTracks: parsed.data.blockedTracks?.map((bt) => ({
          key: bt.key ?? '',
          title: bt.title,
          artist: bt.artist,
          blockedAt: bt.blockedAt ?? Date.now(),
        })),
      });
      scheduler.reloadDailyDiscovery();
      return {
        ...updated,
        nextRunAt: scheduler.getNextDailyDiscoveryAt(),
      };
    } catch (err) {
      if (err instanceof DailyDiscoveryError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  app.get('/api/daily-discovery/artists', async (req) => {
    const query = req.query as { limit?: string };
    const limit = Math.max(10, Math.min(120, Number(query.limit) || 60));
    const affinity = dailyDiscoveryService.computeArtistAffinities(limit);
    return {
      artists: affinity.artists,
      totalLibraryTracks: affinity.totalLibraryTracks,
    };
  });

  app.post('/api/daily-discovery/artists/pin', async (req, reply) => {
    const parsed = ArtistToggleSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '请提供有效的歌手名称' });
    }
    try {
      const config = dailyDiscoveryService.togglePinnedArtist(
        parsed.data.artist,
        parsed.data.active,
      );
      return { config };
    } catch (err) {
      if (err instanceof DailyDiscoveryError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  app.post('/api/daily-discovery/artists/block', async (req, reply) => {
    const parsed = ArtistToggleSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '请提供有效的歌手名称' });
    }
    try {
      const config = dailyDiscoveryService.toggleBlockedArtist(
        parsed.data.artist,
        parsed.data.active,
      );
      return { config };
    } catch (err) {
      if (err instanceof DailyDiscoveryError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  app.post('/api/daily-discovery/tracks/block', async (req, reply) => {
    const parsed = BlockTrackBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '请提供有效的曲名' });
    }
    try {
      const config = dailyDiscoveryService.blockTrack(parsed.data.title, parsed.data.artist);
      return { config };
    } catch (err) {
      if (err instanceof DailyDiscoveryError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      throw err;
    }
  });

  app.delete('/api/daily-discovery/tracks/block/:key', async (req) => {
    const { key } = req.params as { key: string };
    const config = dailyDiscoveryService.unblockTrack(decodeURIComponent(key));
    return { config };
  });

  app.post('/api/daily-discovery/targets/create-playlist', async (req, reply) => {
    const parsed = CreateManagedTargetSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '创建托管歌单参数无效' });
    }
    try {
      const result = await dailyDiscoveryService.createManagedTargetPlaylist(parsed.data);
      scheduler.reloadDailyDiscovery();
      return reply.code(201).send(result);
    } catch (err) {
      if (err instanceof DailyDiscoveryError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(502).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/daily-discovery/targets/bind-empty', async (req, reply) => {
    const parsed = BindEmptyTargetSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '绑定空歌单参数无效' });
    }
    try {
      const result = await dailyDiscoveryService.bindEmptyTargetPlaylist(parsed.data);
      scheduler.reloadDailyDiscovery();
      return reply.code(201).send(result);
    } catch (err) {
      if (err instanceof DailyDiscoveryError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(502).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/daily-discovery/generate', async (req, reply) => {
    const parsed = GenerateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '生成参数无效' });
    }
    return runMaybeAsync(req, reply, 'daily-discovery:generate', async () =>
      dailyDiscoveryService.generateDailyMix({
        pushToTargets: parsed.data.pushToTargets,
        runDate: parsed.data.runDate,
      }),
    );
  });

  app.get('/api/daily-discovery/history', async (req) => {
    const query = req.query as { search?: string; limit?: string };
    return dailyDiscoveryService.getHistory({
      search: query.search,
      limit: query.limit ? Number(query.limit) : undefined,
    });
  });

  app.get('/api/daily-discovery/runs/:runId', async (req, reply) => {
    const { runId } = req.params as { runId: string };
    const run = dailyDiscoveryService.getRunById(runId);
    if (!run) {
      return reply.code(404).send({ error: '未找到该日期的每日发现记录' });
    }
    return run;
  });

  app.post('/api/daily-discovery/tracks/:trackId/save', async (req, reply) => {
    const { trackId } = req.params as { trackId: string };
    const parsed = SaveTrackSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({ error: '请选择要收藏到的目标账号与歌单' });
    }
    try {
      return await dailyDiscoveryService.saveTrackToPlaylist({
        trackId,
        accountId: parsed.data.accountId,
        playlistId: parsed.data.playlistId,
        playlistName: parsed.data.playlistName,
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
