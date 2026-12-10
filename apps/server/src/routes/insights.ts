import type { FastifyInstance } from 'fastify';
import {
  InsightsRangeSchema,
  ScrobbleOverviewQuerySchema,
  ScrobbleSettingsUpdateSchema,
  ScrobbleSyncPlaylistSchema,
} from '@tunesync/shared';
import type { DbContext } from '../db/index.js';
import type { AdapterRegistry } from '../adapters/index.js';
import { computeInsightsOverview } from '../core/insights.js';
import {
  getScrobbleOverview,
  getScrobbleSettingsDto,
  ScrobbleError,
  syncScrobblePlaylist,
  testScrobbleConnection,
  updateScrobbleSettings,
} from '../core/scrobble.js';
import type { PlaylistTransferService } from '../core/playlist-transfer.js';
import type { SyncService } from '../core/sync-engine.js';

export function registerInsightsRoutes(
  app: FastifyInstance,
  ctx: DbContext,
  adapters: AdapterRegistry,
  syncService: SyncService,
  transferService: PlaylistTransferService,
): void {
  app.get('/api/insights/overview', async (req, reply) => {
    const query = req.query as { range?: string };
    const rawRange = query.range === '' ? undefined : query.range;
    const parsed = InsightsRangeSchema.safeParse(rawRange);
    if (!parsed.success) {
      return reply.code(400).send({
        error: '无效的时间范围参数，仅支持 7d / 30d / all',
        details: parsed.error.flatten(),
      });
    }

    return computeInsightsOverview(ctx, parsed.data);
  });

  // 9.3 Last.fm / ListenBrainz Scrobble Integration
  app.get('/api/insights/scrobble/settings', async () => {
    return getScrobbleSettingsDto(ctx);
  });

  app.put('/api/insights/scrobble/settings', async (req, reply) => {
    const parsed = ScrobbleSettingsUpdateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '听歌记录配置参数无效',
        details: parsed.error.flatten(),
      });
    }
    return updateScrobbleSettings(ctx, parsed.data);
  });

  app.post('/api/insights/scrobble/test', async (req, reply) => {
    const parsed = ScrobbleSettingsUpdateSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '测试连接参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      return await testScrobbleConnection(parsed.data, ctx);
    } catch (err) {
      if (err instanceof ScrobbleError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(502).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/insights/scrobble', async (req, reply) => {
    const parsed = ScrobbleOverviewQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '查询听歌画像参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      return await getScrobbleOverview(ctx, parsed.data);
    } catch (err) {
      if (err instanceof ScrobbleError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(502).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/insights/scrobble/sync-playlist', async (req, reply) => {
    const parsed = ScrobbleSyncPlaylistSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '同步听歌排行歌单参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      return await syncScrobblePlaylist(
        ctx,
        adapters,
        syncService,
        transferService,
        parsed.data,
      );
    } catch (err) {
      if (err instanceof ScrobbleError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(502).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
