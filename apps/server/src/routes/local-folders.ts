import type { FastifyInstance } from 'fastify';
import {
  CreateLocalMusicFolderSchema,
  LocalMusicFolderTracksQuerySchema,
  MatchPlaylistToLocalFolderSchema,
} from '@tunesync/shared';
import {
  LocalFolderError,
  type LocalMusicFolderService,
} from '../core/local-folder.js';

export function registerLocalFolderRoutes(
  app: FastifyInstance,
  localFolderService: LocalMusicFolderService,
): void {
  app.get('/api/local-folders', async () => {
    return localFolderService.listFolders();
  });

  app.post('/api/local-folders', async (req, reply) => {
    const parsed = CreateLocalMusicFolderSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '本地音乐目录参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      const result = await localFolderService.addFolder(parsed.data);
      return reply.code(201).send(result);
    } catch (err) {
      if (err instanceof LocalFolderError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(500).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.delete('/api/local-folders/:id', async (req, reply) => {
    const { id } = req.params as { id: string };
    const deleted = localFolderService.deleteFolder(id);
    if (!deleted) {
      return reply.code(404).send({ error: '本地音乐目录不存在' });
    }
    return { deleted: true, id };
  });

  app.post('/api/local-folders/:id/scan', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return await localFolderService.scanFolder(id);
    } catch (err) {
      if (err instanceof LocalFolderError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(500).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/local-folders/:id/tracks', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = LocalMusicFolderTracksQuerySchema.safeParse(req.query ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '查询本地目录曲目参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      return localFolderService.listFolderTracks(id, parsed.data);
    } catch (err) {
      if (err instanceof LocalFolderError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(500).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get('/api/local-folders/:id/transfer-tracks', async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return localFolderService.getFolderAsTransferTracks(id);
    } catch (err) {
      if (err instanceof LocalFolderError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(500).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/local-folders/:id/match-playlist', async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = MatchPlaylistToLocalFolderSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return reply.code(400).send({
        error: '本地曲库比对参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      return await localFolderService.matchPlaylistToFolder(id, parsed.data);
    } catch (err) {
      if (err instanceof LocalFolderError) {
        return reply.code(err.statusCode).send({ error: err.message });
      }
      return reply.code(500).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
