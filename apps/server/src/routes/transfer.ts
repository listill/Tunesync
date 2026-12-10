import type { FastifyInstance } from 'fastify';
import {
  DiscogsFoldersRequestSchema,
  TransferCommitRequestSchema,
  TransferExportRequestSchema,
  TransferMatchRequestSchema,
  TransferParseDiscogsSchema,
  TransferParseFileSchema,
  TransferParseLinkSchema,
} from '@tunesync/shared';
import {
  PlaylistTransferError,
  type PlaylistTransferService,
} from '../core/playlist-transfer.js';
import { runMaybeAsync } from '../core/async-jobs.js';

function getErrorStatusCode(err: unknown): number {
  if (err instanceof PlaylistTransferError) {
    return err.statusCode;
  }
  return 400;
}

export function registerTransferRoutes(
  app: FastifyInstance,
  transferService: PlaylistTransferService,
): void {
  app.post(
    '/api/transfer/parse-file',
    { bodyLimit: 20 * 1024 * 1024 },
    async (req, reply) => {
      const parsed = TransferParseFileSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0]?.message;
        return reply.code(400).send({
          error: firstIssue || '歌单文件解析参数无效',
          details: parsed.error.flatten(),
        });
      }
      try {
        return transferService.parseFile(parsed.data);
      } catch (err) {
        return reply.code(getErrorStatusCode(err)).send({
          error: err instanceof Error ? err.message : String(err),
        });
      }
    },
  );

  app.post('/api/transfer/parse-link', async (req, reply) => {
    const parsed = TransferParseLinkSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '歌单分享链接参数无效',
        details: parsed.error.flatten(),
      });
    }
    return runMaybeAsync(
      req,
      reply,
      'transfer-parse-link',
      () => transferService.parseLink(parsed.data),
      { getErrorStatusCode },
    );
  });

  app.post('/api/transfer/discogs-folders', async (req, reply) => {
    const parsed = DiscogsFoldersRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || 'Discogs 收藏夹请求参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      const folders = await transferService.listDiscogsFolders(parsed.data);
      return { folders };
    } catch (err) {
      return reply.code(getErrorStatusCode(err)).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/transfer/parse-discogs', async (req, reply) => {
    const parsed = TransferParseDiscogsSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || 'Discogs 导入请求参数无效',
        details: parsed.error.flatten(),
      });
    }
    return runMaybeAsync(
      req,
      reply,
      'transfer-parse-discogs',
      () => transferService.parseDiscogs(parsed.data),
      { getErrorStatusCode },
    );
  });

  app.post('/api/transfer/match', async (req, reply) => {
    const parsed = TransferMatchRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '曲目匹配请求参数无效',
        details: parsed.error.flatten(),
      });
    }
    return runMaybeAsync(
      req,
      reply,
      'transfer-match',
      () => transferService.matchTransferTracks(parsed.data),
      { getErrorStatusCode },
    );
  });

  app.post('/api/transfer/commit', async (req, reply) => {
    const parsed = TransferCommitRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '曲目写入请求参数无效',
        details: parsed.error.flatten(),
      });
    }
    return runMaybeAsync(
      req,
      reply,
      'transfer-commit',
      () => transferService.commitTransferTracks(parsed.data),
      { getErrorStatusCode },
    );
  });

  app.post(
    '/api/transfer/export',
    { bodyLimit: 20 * 1024 * 1024 },
    async (req, reply) => {
      const parsed = TransferExportRequestSchema.safeParse(req.body ?? {});
      if (!parsed.success) {
        const firstIssue = parsed.error.issues[0]?.message;
        return reply.code(400).send({
          error: firstIssue || '歌单导出参数无效',
          details: parsed.error.flatten(),
        });
      }
      return runMaybeAsync(
        req,
        reply,
        'transfer-export',
        () => transferService.exportPlaylist(parsed.data),
        { getErrorStatusCode },
      );
    },
  );
}
