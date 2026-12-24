import type { FastifyInstance } from 'fastify';
import {
  COVER_PROXY_HOST_SUFFIXES,
  isAllowedCoverProxyUrl,
  type DashboardHomeService,
} from '../core/dashboard-home.js';
import {
  fetchWithSafeRedirects,
  readResponseBufferWithLimit,
} from '../core/ssrf-guard.js';
import type { DailyDiscoveryService } from '../core/daily-discovery.js';

export function registerDashboardRoutes(
  app: FastifyInstance,
  dashboardHomeService: DashboardHomeService,
  dailyDiscoveryService?: DailyDiscoveryService,
): void {
  app.get('/api/dashboard/home', async (req) => {
    const q = (req.query ?? {}) as {
      shuffle?: string;
      lens?: string;
      excludeLens?: string;
      locale?: string;
    };
    const shuffle = q.shuffle !== undefined ? Number(q.shuffle) : 0;
    const lens = q.lens !== undefined ? Number(q.lens) : 0;
    const locale = q.locale === 'en' ? 'en' : 'zh';
    const home = await dashboardHomeService.getHome({
      shuffle: Number.isFinite(shuffle) ? shuffle : 0,
      lens: Number.isFinite(lens) ? lens : 0,
      excludeLens: q.excludeLens?.trim() || undefined,
      locale,
    });
    if (dailyDiscoveryService && home.passport) {
      try {
        const targets = [
          ...(home.passport.topArtists ?? []),
          ...(home.passport.dailySpotlight?.featuredArtists ?? []),
        ];
        if (targets.length > 0) {
          const avatars = await dailyDiscoveryService.resolveArtistAvatarUrls(
            targets.map((a) => a.name),
          );
          for (const artist of targets) {
            const avatarUrl = avatars.get(artist.name);
            if (avatarUrl) artist.avatarUrl = avatarUrl;
          }
        }
      } catch {
        // Non-fatal: artist components render crisp monogram fallback when unavailable
      }
    }
    return home;
  });

  app.post('/api/dashboard/liner-note', async (req, reply) => {
    const body = (req.body ?? {}) as { forceNext?: boolean; locale?: string };
    try {
      const note = await dashboardHomeService.generateLinerNote({
        forceNext: Boolean(body.forceNext),
        locale: body.locale === 'en' ? 'en' : 'zh',
      });
      return { linerNote: note };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(500).send({ error: msg });
    }
  });

  app.get('/api/dashboard/lyric-quote', async (req, reply) => {
    const q = (req.query ?? {}) as { seed?: string; excludeKey?: string };
    const seed = q.seed !== undefined ? Number(q.seed) : 0;
    try {
      const lyricQuote = await dashboardHomeService.getLyricQuote({
        seed: Number.isFinite(seed) ? seed : 0,
        excludeKey: q.excludeKey?.trim() || undefined,
      });
      return { lyricQuote };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return reply.code(500).send({ error: msg });
    }
  });

  app.get('/api/dashboard/intro-quiz', async (req) => {
    const q = (req.query ?? {}) as {
      round?: string;
      excludeKey?: string;
      excludeKeys?: string;
      mode?: string;
    };
    const round = q.round !== undefined ? Number(q.round) : 0;
    const mode = q.mode === 'title' || q.mode === 'artist' ? q.mode : 'mixed';
    const excludeKeys = q.excludeKeys
      ? q.excludeKeys
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
          .slice(0, 200)
      : undefined;
    const quiz = dashboardHomeService.getIntroQuizRound({
      round: Number.isFinite(round) ? round : 0,
      excludeKey: q.excludeKey?.trim() || undefined,
      excludeKeys,
      mode,
    });
    return { quiz };
  });

  const ALLOWED_COVER_MIMES = new Set([
    'image/jpeg',
    'image/jpg',
    'image/png',
    'image/webp',
    'image/avif',
    'image/gif',
  ]);
  const MAX_COVER_BYTES = 5 * 1024 * 1024;

  app.get('/api/dashboard/cover-proxy', async (req, reply) => {
    const q = (req.query ?? {}) as { url?: string };
    const rawUrl = q.url?.trim() || '';
    if (!rawUrl || !isAllowedCoverProxyUrl(rawUrl)) {
      return reply.code(400).send({ error: 'Invalid cover URL' });
    }
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 6000);
    try {
      const { response: upstream } = await fetchWithSafeRedirects(
        rawUrl,
        {
          signal: ctrl.signal,
          headers: {
            'User-Agent':
              'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
            Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          },
        },
        {
          allowHttp: true,
          allowPrivateLan: false,
          allowedHostSuffixes: COVER_PROXY_HOST_SUFFIXES,
          maxRedirects: 3,
        },
      );
      if (!upstream.ok) {
        await upstream.body?.cancel().catch(() => {});
        return reply.code(502).send({ error: `Upstream HTTP ${upstream.status}` });
      }
      const rawMime = (upstream.headers.get('content-type') || 'image/jpeg')
        .split(';')[0]!
        .trim()
        .toLowerCase();
      if (!ALLOWED_COVER_MIMES.has(rawMime)) {
        await upstream.body?.cancel().catch(() => {});
        return reply.code(400).send({ error: 'Upstream did not return a supported raster image' });
      }
      const buf = await readResponseBufferWithLimit(upstream, MAX_COVER_BYTES, ctrl);
      return reply
        .header('Content-Type', rawMime)
        .header('X-Content-Type-Options', 'nosniff')
        .header('Content-Security-Policy', "default-src 'none'; sandbox")
        .header('Cache-Control', 'public, max-age=86400')
        .send(buf);
    } catch (err) {
      if (err instanceof Error && err.message === 'PAYLOAD_TOO_LARGE') {
        return reply.code(413).send({ error: 'Cover image too large' });
      }
      return reply.code(502).send({ error: 'Failed to proxy cover image' });
    } finally {
      clearTimeout(timer);
    }
  });
}
