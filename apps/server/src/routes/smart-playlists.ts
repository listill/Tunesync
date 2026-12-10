import type { FastifyInstance } from 'fastify';
import {
  CreateEphemeralArchiveSchema,
  CreateSmartPlaylistRuleSchema,
  RunSmartPlaylistRuleSchema,
  SmartPlaylistPreviewSchema,
  UpdateSmartPlaylistRuleSchema,
} from '@tunesync/shared';
import type { DbContext } from '../db/index.js';
import type { AdapterRegistry } from '../adapters/index.js';
import {
  createEphemeralArchive,
  discoverEphemeralOverview,
  EphemeralArchiveError,
} from '../core/ephemeral-archive.js';
import {
  previewSmartPlaylistTracks,
  SmartPlaylistError,
  type SmartPlaylistService,
} from '../core/smart-playlists.js';
import type { SyncScheduler } from '../core/scheduler.js';
import type { SyncService } from '../core/sync-engine.js';

export function registerSmartPlaylistRoutes(
  app: FastifyInstance,
  ctx: DbContext,
  adapters: AdapterRegistry,
  syncService: SyncService,
  smartPlaylistService: SmartPlaylistService,
  scheduler: SyncScheduler,
): void {
  // 9.1 Smart Dynamic Playlists
  app.get('/api/smart-playlists', async () => {
    return smartPlaylistService.listRules(true);
  });

  app.post('/api/smart-playlists/preview', async (req, reply) => {
    const parsed = SmartPlaylistPreviewSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '智能歌单筛选条件无效',
        details: parsed.error.flatten(),
      });
    }
    return previewSmartPlaylistTracks(ctx, parsed.data.filters, parsed.data.limit);
  });

  app.post('/api/smart-playlists', async (req, reply) => {
    const parsed = CreateSmartPlaylistRuleSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '创建智能动态歌单参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      const created = await smartPlaylistService.createRule(parsed.data);
      scheduler.reloadSmartRule(created.id);
      return reply.code(201).send(created);
    } catch (err) {
      if (err instanceof SmartPlaylistError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(500).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.patch('/api/smart-playlists/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = UpdateSmartPlaylistRuleSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '更新智能动态歌单参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      const updated = smartPlaylistService.updateRule(id, parsed.data);
      scheduler.reloadSmartRule(updated.id);
      return updated;
    } catch (err) {
      if (err instanceof SmartPlaylistError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(500).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.delete('/api/smart-playlists/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const deleted = smartPlaylistService.deleteRule(id);
    if (!deleted) {
      return reply.code(404).send({ error: '智能动态歌单规则不存在' });
    }
    scheduler.unscheduleSmartRule(id);
    return { deleted: true, id };
  });

  app.post('/api/smart-playlists/:id/run', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = RunSmartPlaylistRuleSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '执行参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      return await smartPlaylistService.runRule(id, {
        dryRun: parsed.data.dryRun ?? false,
      });
    } catch (err) {
      if (err instanceof SmartPlaylistError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(500).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  // 9.2 Ephemeral Official Playlist Auto-Archive
  app.get('/api/ephemeral-archives', async (req, reply) => {
    const query = req.query as { scan?: string; accountId?: string };
    const scanAccounts = query.scan !== '0' && query.scan !== 'false';
    try {
      return await discoverEphemeralOverview(ctx, adapters, syncService, {
        scanAccounts,
        ...(query.accountId?.trim() ? { accountId: query.accountId.trim() } : {}),
      });
    } catch (err) {
      return reply.code(500).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/ephemeral-archives', async (req, reply) => {
    const parsed = CreateEphemeralArchiveSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '创建时效歌单永久归档参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      const created = await createEphemeralArchive(
        ctx,
        adapters,
        syncService,
        scheduler,
        parsed.data,
      );
      return reply.code(201).send(created);
    } catch (err) {
      if (err instanceof EphemeralArchiveError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(500).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
