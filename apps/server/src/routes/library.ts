import type { FastifyInstance } from 'fastify';
import {
  LibraryAddToPlaylistSchema,
  LibraryAuditDismissSchema,
  LibraryAuditQuerySchema,
  LibraryAuditRemoveSchema,
  LibraryAutoTagSchema,
  LibraryBatchOrganizeSchema,
  LibraryGroupQuerySchema,
  LibraryTracksQuerySchema,
  LyricsQuerySchema,
  TrackPreviewQuerySchema,
} from '@tunesync/shared';
import type { DbContext } from '../db/index.js';
import type { AdapterRegistry } from '../adapters/index.js';
import type { SyncService } from '../core/sync-engine.js';
import {
  addLibraryTracksToPlaylist,
  autoTagLibraryTracks,
  getLibraryFilters,
  isAllowedPreviewStreamUrl,
  organizeLibraryTracks,
  queryLibraryAlbums,
  queryLibraryArtists,
  queryLibraryTracks,
  resolveTrackPreview,
} from '../core/library.js';
import {
  dismissLibraryAuditGroups,
  removeLibraryAuditItems,
  restoreLibraryAuditDismissed,
  runLibraryAudit,
} from '../core/library-audit.js';
import { fetchTrackLyrics } from '../core/lyrics.js';
import { runMaybeAsync } from '../core/async-jobs.js';

function cleanQuery(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object') return {};
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    cleaned[key] = value;
  }
  return cleaned;
}

export function registerLibraryRoutes(
  app: FastifyInstance,
  ctx: DbContext,
  adapters: AdapterRegistry,
  syncService: SyncService,
): void {
  app.get('/api/library/tracks', async (req, reply) => {
    const parsed = LibraryTracksQuerySchema.safeParse(cleanQuery(req.query));
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '曲库查询参数无效',
        details: parsed.error.flatten(),
      });
    }
    return queryLibraryTracks(ctx, parsed.data);
  });

  app.get('/api/library/filters', async () => {
    return getLibraryFilters(ctx);
  });

  app.get('/api/library/artists', async (req, reply) => {
    const parsed = LibraryGroupQuerySchema.safeParse(cleanQuery(req.query));
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '歌手视图查询参数无效',
        details: parsed.error.flatten(),
      });
    }
    return queryLibraryArtists(ctx, parsed.data);
  });

  app.get('/api/library/albums', async (req, reply) => {
    const parsed = LibraryGroupQuerySchema.safeParse(cleanQuery(req.query));
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '专辑视图查询参数无效',
        details: parsed.error.flatten(),
      });
    }
    return queryLibraryAlbums(ctx, parsed.data);
  });

  app.post('/api/library/tracks/organize', async (req, reply) => {
    const parsed = LibraryBatchOrganizeSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '曲库整理参数无效',
        details: parsed.error.flatten(),
      });
    }
    return organizeLibraryTracks(ctx, parsed.data);
  });

  app.post('/api/library/tracks/auto-tag', async (req, reply) => {
    const parsed = LibraryAutoTagSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '自动分类打标参数无效',
        details: parsed.error.flatten(),
      });
    }
    return runMaybeAsync(req, reply, 'library-auto-tag', () =>
      autoTagLibraryTracks(ctx, syncService, parsed.data),
    );
  });

  app.post('/api/library/tracks/add-to-playlist', async (req, reply) => {
    const parsed = LibraryAddToPlaylistSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '加入歌单参数无效',
        details: parsed.error.flatten(),
      });
    }
    return runMaybeAsync(req, reply, 'library-add-to-playlist', () =>
      addLibraryTracksToPlaylist(ctx, adapters, syncService, parsed.data),
    );
  });

  app.get('/api/library/audit', async (req, reply) => {
    const parsed = LibraryAuditQuerySchema.safeParse(cleanQuery(req.query));
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '曲库体检参数无效',
        details: parsed.error.flatten(),
      });
    }
    return runMaybeAsync(req, reply, 'library-audit', () =>
      runLibraryAudit(ctx, adapters, syncService, parsed.data),
    );
  });

  app.post('/api/library/audit/remove', async (req, reply) => {
    const parsed = LibraryAuditRemoveSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '清理曲目参数无效',
        details: parsed.error.flatten(),
      });
    }
    try {
      return await removeLibraryAuditItems(ctx, adapters, syncService, parsed.data);
    } catch (err) {
      return reply.code(400).send({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post('/api/library/audit/dismiss', async (req, reply) => {
    const parsed = LibraryAuditDismissSchema.safeParse(req.body);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '忽略体检项参数无效',
        details: parsed.error.flatten(),
      });
    }
    return dismissLibraryAuditGroups(ctx, syncService, parsed.data);
  });

  app.delete('/api/library/audit/dismiss', async (req) => {
    const query = req.query as { groupId?: string };
    const groupId = typeof query?.groupId === 'string' && query.groupId.trim() ? query.groupId.trim() : undefined;
    return restoreLibraryAuditDismissed(ctx, groupId);
  });

  app.get('/api/library/lyrics', async (req, reply) => {
    const parsed = LyricsQuerySchema.safeParse(cleanQuery(req.query));
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '歌词查询参数无效',
        details: parsed.error.flatten(),
      });
    }
    return fetchTrackLyrics(ctx, parsed.data);
  });

  app.get('/api/library/preview', async (req, reply) => {
    const parsed = TrackPreviewQuerySchema.safeParse(cleanQuery(req.query));
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0]?.message;
      return reply.code(400).send({
        error: firstIssue || '试听音频查询参数无效',
        details: parsed.error.flatten(),
      });
    }
    return resolveTrackPreview(ctx, parsed.data);
  });

  app.get('/api/library/preview/stream', async (req, reply) => {
    const queryObj = req.query as Record<string, unknown> | undefined;
    const rawUrl = typeof queryObj?.url === 'string' ? queryObj.url.trim() : '';
    if (!rawUrl || !isAllowedPreviewStreamUrl(rawUrl)) {
      return reply.code(400).send({ error: 'Unsupported preview audio URL' });
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const headers: Record<string, string> = {
        Accept: 'audio/*,*/*;q=0.8',
        'User-Agent': 'Tunesync/1.0 (+https://github.com/listill/Tunesync)',
      };
      const rangeHeader = req.headers.range;
      if (typeof rangeHeader === 'string' && rangeHeader.trim()) {
        headers.Range = rangeHeader.trim();
      }

      const upstream = await fetch(rawUrl, {
        method: 'GET',
        headers,
        redirect: 'follow',
        signal: controller.signal,
      });

      if (!upstream.ok && upstream.status !== 206) {
        return reply.code(502).send({ error: `Upstream preview HTTP ${upstream.status}` });
      }

      const contentType = upstream.headers.get('content-type') || 'audio/mpeg';
      if (!/^(audio\/|application\/octet-stream|video\/mp4)/i.test(contentType)) {
        return reply.code(502).send({ error: 'Upstream preview did not return audio' });
      }

      const declaredLength = Number.parseInt(upstream.headers.get('content-length') || '0', 10);
      if (Number.isFinite(declaredLength) && declaredLength > 6 * 1024 * 1024) {
        return reply.code(413).send({ error: 'Preview audio too large' });
      }

      const buffer = Buffer.from(await upstream.arrayBuffer());
      if (buffer.byteLength === 0 || buffer.byteLength > 6 * 1024 * 1024) {
        return reply.code(502).send({ error: 'Invalid preview audio payload' });
      }

      reply.code(upstream.status === 206 ? 206 : 200);
      reply.header('Content-Type', contentType);
      reply.header('Content-Length', String(buffer.byteLength));
      reply.header('Accept-Ranges', upstream.headers.get('accept-ranges') || 'bytes');
      const contentRange = upstream.headers.get('content-range');
      if (contentRange) {
        reply.header('Content-Range', contentRange);
      }
      reply.header('Cache-Control', 'private, max-age=300');
      return reply.send(buffer);
    } catch {
      return reply.code(502).send({ error: 'Failed to fetch upstream preview audio' });
    } finally {
      clearTimeout(timer);
    }
  });
}
