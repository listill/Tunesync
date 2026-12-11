import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalTrack, PlaylistSummary } from '@tunesync/shared';
import { buildServer, type ServerBundle } from './app.js';
import { AdapterRegistry } from './adapters/index.js';
import { fetchWithRetry, type AccountContext, type MusicPlatformAdapter, type QQMusicCredentials, type YouTubeMusicCredentials } from './adapters/base.js';
import { QQMusicAdapter } from './adapters/qqmusic.js';
import { getYouTubeOAuthPlaylistTracks } from './adapters/youtube-oauth.js';

const bundles: ServerBundle[] = [];
const tmpDirs: string[] = [];
const mockServers: http.Server[] = [];

async function listenHttpServer(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  mockServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock HTTP server');
  }
  return `http://127.0.0.1:${addr.port}`;
}

async function createTestBundle(opts: {
  adapters?: AdapterRegistry;
  envPassword?: string;
} = {}): Promise<ServerBundle> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-async-jobs-'));
  tmpDirs.push(dir);
  const bundle = await buildServer({
    dataDir: dir,
    dbFileName: 'test.db',
    enableScheduler: false,
    adapters: opts.adapters,
    envPassword: opts.envPassword,
  });
  bundles.push(bundle);
  return bundle;
}

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.YOUTUBE_DATA_API_BASE;
  while (bundles.length > 0) {
    const b = bundles.pop()!;
    await b.app.close();
  }
  while (mockServers.length > 0) {
    const srv = mockServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Async Job Polling & 504 Gateway Timeout Resilience', () => {
  it('returns HTTP 202 immediately with X-Tunesync-Async: 1 and resolves via /api/jobs/:jobId', async () => {
    const mockYtmAdapter: MusicPlatformAdapter<YouTubeMusicCredentials> = {
      platform: 'youtube_music',
      checkAuthHealth: async () => ({ status: 'ACTIVE', message: 'ok' }),
      listUserPlaylists: async (): Promise<PlaylistSummary[]> => {
        await new Promise((r) => setTimeout(r, 40));
        return [
          { id: 'LM', name: 'Liked Music', trackCount: 2500, editable: true },
          { id: 'PL_HUGE', name: 'Huge Playlist', trackCount: 1800, editable: true },
        ];
      },
      getPlaylistFingerprint: async () => 'fp',
      getPlaylistTracks: async (): Promise<CanonicalTrack[]> => [],
      searchByIsrc: async () => new Map(),
      searchTracks: async () => [],
      addTracks: async () => {},
    };

    const adapters = new AdapterRegistry({ youtube_music: mockYtmAdapter as never });
    const bundle = await createTestBundle({ adapters });

    // Create a YouTube Music account
    const createRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/accounts/youtubemusic',
      payload: {
        displayName: 'Large YT Music',
        mode: 'public_only',
        region: 'US',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const acc = createRes.json<{ id: string }>();

    // Request playlists in async mode -> must return 202 immediately
    const asyncRes = await bundle.app.inject({
      method: 'GET',
      url: `/api/accounts/${acc.id}/playlists`,
      headers: { 'x-tunesync-async': '1' },
    });
    expect(asyncRes.statusCode).toBe(202);
    const started = asyncRes.json<{ jobId: string; status: string }>();
    expect(started.jobId).toBeTruthy();
    expect(started.status).toBe('RUNNING');

    // Poll until completed
    let finalJob: { status: string; result?: PlaylistSummary[]; error?: string } | null = null;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const pollRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/jobs/${started.jobId}`,
      });
      expect(pollRes.statusCode).toBe(200);
      const body = pollRes.json<{ status: string; result?: PlaylistSummary[]; error?: string }>();
      if (body.status !== 'RUNNING') {
        finalJob = body;
        break;
      }
    }
    expect(finalJob?.status).toBe('COMPLETED');
    expect(finalJob?.result).toHaveLength(2);
    expect(finalJob?.result?.[0]?.id).toBe('LM');

    // Unknown job returns 404
    const missingRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/jobs/non-existent-job-id',
    });
    expect(missingRes.statusCode).toBe(404);
  });

  it('captures background job failures cleanly and enforces auth on /api/jobs/:jobId', async () => {
    const bundle = await createTestBundle({ envPassword: 'secret-password-123' });

    // Unauthenticated /api/jobs/:jobId must be blocked
    const unauthRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/jobs/any-id',
    });
    expect(unauthRes.statusCode).toBe(401);

    // Login
    const loginRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { password: 'secret-password-123' },
    });
    expect(loginRes.statusCode).toBe(200);
    const setCookie = loginRes.headers['set-cookie'];
    const cookieHeader = Array.isArray(setCookie) ? setCookie[0]! : String(setCookie ?? '');

    // Trigger async dry-run on non-existent rule -> returns 202 then job status FAILED
    const failAsyncRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/rules/missing-rule-id/dry-run',
      headers: {
        cookie: cookieHeader,
        'x-tunesync-async': '1',
      },
      payload: { maxTracks: 10 },
    });
    expect(failAsyncRes.statusCode).toBe(202);
    const { jobId } = failAsyncRes.json<{ jobId: string }>();

    let jobStatus = 'RUNNING';
    let jobError = '';
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 15));
      const pollRes = await bundle.app.inject({
        method: 'GET',
        url: `/api/jobs/${jobId}`,
        headers: { cookie: cookieHeader },
      });
      const body = pollRes.json<{ status: string; error?: string }>();
      jobStatus = body.status;
      jobError = body.error ?? '';
      if (jobStatus !== 'RUNNING') break;
    }
    expect(jobStatus).toBe('FAILED');
    expect(jobError).toContain('同步规则不存在');
  });

  it('retries transient HTTP 504 / 524 gateway timeouts in fetchWithRetry', async () => {
    let attempts = 0;
    const srv = http.createServer((_req, res) => {
      attempts += 1;
      if (attempts === 1) {
        res.statusCode = 504;
        res.end('<html><title>504 Gateway Timeout</title></html>');
        return;
      }
      if (attempts === 2) {
        res.statusCode = 524;
        res.end('Cloudflare 524 timeout');
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true, attempts }));
    });
    const baseUrl = await listenHttpServer(srv);

    const res = await fetchWithRetry(`${baseUrl}/test`, {}, { retries: 3, retryDelayMs: 5 });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean; attempts: number };
    expect(data.ok).toBe(true);
    expect(data.attempts).toBe(3);
  });

  it('enriches YouTube OAuth playlist videos concurrently across multiple chunks', async () => {
    let inFlightVideoBatches = 0;
    let maxConcurrentVideoBatches = 0;
    const totalVideos = 120; // 3 playlist pages (50+50+20) -> 3 video detail chunks

    const srv = http.createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname.endsWith('/playlistItems')) {
        const pageIdx = Number(url.searchParams.get('pageToken') ?? '0');
        const start = pageIdx * 50;
        const end = Math.min(totalVideos, start + 50);
        const items = [];
        for (let i = start; i < end; i++) {
          items.push({
            id: `pli-${i}`,
            snippet: {
              title: `Song ${i}`,
              videoOwnerChannelTitle: `Artist ${i} - Topic`,
              resourceId: { videoId: `vid_${i}` },
            },
            contentDetails: { videoId: `vid_${i}` },
            status: { privacyStatus: 'public' },
          });
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            items,
            ...(end < totalVideos ? { nextPageToken: String(pageIdx + 1) } : {}),
          }),
        );
        return;
      }

      if (url.pathname.endsWith('/videos')) {
        inFlightVideoBatches += 1;
        if (inFlightVideoBatches > maxConcurrentVideoBatches) {
          maxConcurrentVideoBatches = inFlightVideoBatches;
        }
        await new Promise((r) => setTimeout(r, 35));
        inFlightVideoBatches -= 1;

        const ids = (url.searchParams.get('id') ?? '').split(',').filter(Boolean);
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            items: ids.map((id) => ({
              id,
              contentDetails: { duration: 'PT3M30S', definition: 'hd' },
              statistics: { viewCount: '12345' },
              snippet: { channelTitle: 'Artist Official - Topic' },
            })),
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end();
    });

    process.env.YOUTUBE_DATA_API_BASE = await listenHttpServer(srv);

    const account: AccountContext<YouTubeMusicCredentials> = {
      id: 'ytm-oauth-1',
      platform: 'youtube_music',
      displayName: 'OAuth YTM',
      storefront: 'US',
      authMode: 'oauth',
      credentials: {
        mode: 'oauth',
        clientId: 'client-id',
        accessToken: 'valid-token',
        expiresAt: Date.now() + 3600_000,
      },
    };

    const items = await getYouTubeOAuthPlaylistTracks(account, 'PL_BIG', 'youtube_music');
    expect(items).toHaveLength(totalVideos);
    expect(items[0]?.track.durationMs).toBe(210_000);
    expect(items[totalVideos - 1]?.track.durationMs).toBe(210_000);
    // All 3 video detail chunks should run concurrently (> 1 in flight at once)
    expect(maxConcurrentVideoBatches).toBeGreaterThan(1);
  });

  it('paginates QQ Music playlists beyond 1,000 tracks via song_begin and total_song_num', async () => {
    const totalSongs = 2350;
    const requestedBegins: number[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        req_0?: { param?: { song_begin?: number; song_num?: number } };
      };
      const begin = body.req_0?.param?.song_begin ?? 0;
      const num = body.req_0?.param?.song_num ?? 1000;
      requestedBegins.push(begin);

      const end = Math.min(totalSongs, begin + num);
      const songlist = [];
      for (let i = begin; i < end; i++) {
        songlist.push({
          id: i + 1,
          mid: `qqmid_${i}`,
          name: `Song ${i}`,
          singer: [{ name: `Singer ${i}` }],
          album: { name: `Album ${i}` },
          interval: 210,
        });
      }

      return new Response(
        JSON.stringify({
          req_0: {
            code: 0,
            data: {
              total_song_num: totalSongs,
              songlist,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const adapter = new QQMusicAdapter();
    const account: AccountContext<QQMusicCredentials> = {
      id: 'qq-large-1',
      platform: 'qqmusic',
      displayName: 'Large QQ',
      storefront: 'cn',
      authMode: 'public_only',
      credentials: { mode: 'public_only' },
    };

    const tracks = await adapter.getPlaylistTracks(account, '987654321');
    expect(tracks).toHaveLength(totalSongs);
    expect(tracks[0]?.trackId).toBe('qqmid_0');
    expect(tracks[2349]?.trackId).toBe('qqmid_2349');
    expect(requestedBegins).toEqual([0, 500, 1000, 1500, 2000]);
  });

  it('rescues QQ Music personal playlists truncated at 1,000 tracks via fcg_ucc songids and CgiGetTrackInfo', async () => {
    const totalSongs = 1350;
    const allIds = Array.from({ length: totalSongs }, (_, i) => 100_000 + i);
    const hydratedBatches: number[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (urlStr.includes('fcg_ucc_getcdinfo_byids_cp.fcg')) {
        return new Response(
          JSON.stringify({
            code: 0,
            cdlist: [
              {
                total_song_num: totalSongs,
                songnum: totalSongs,
                songids: allIds.join(','),
                songtypes: allIds.map(() => 0).join(','),
                songlist: [
                  {
                    songid: allIds[0],
                    songmid: 'qqmid_0',
                    songname: 'Song 0',
                    singer: [{ name: 'Singer 0' }],
                    albumname: 'Album 0',
                    interval: 210,
                  },
                ],
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      const body = JSON.parse(String(init?.body ?? '{}')) as {
        req_0?: {
          method?: string;
          param?: { song_begin?: number; song_num?: number; ids?: number[] };
        };
      };

      if (body.req_0?.method === 'CgiGetTrackInfo') {
        const ids = body.req_0.param?.ids ?? [];
        hydratedBatches.push(ids.length);
        const tracks = ids.map((id) => {
          const idx = id - 100_000;
          return {
            id,
            mid: `qqmid_${idx}`,
            name: `Song ${idx}`,
            singer: [{ name: `Singer ${idx}` }],
            album: { name: `Album ${idx}` },
            interval: 210,
          };
        });
        return new Response(
          JSON.stringify({ req_0: { code: 0, data: { tracks } } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      // Simulate uniform_get_Dissinfo hard-capping a private "我喜欢" playlist at 1,000 songs
      // and even misreporting total_song_num as 1,000!
      const begin = body.req_0?.param?.song_begin ?? 0;
      const num = body.req_0?.param?.song_num ?? 500;
      const cappedEnd = Math.min(1000, begin + num);
      const songlist = [];
      for (let i = begin; i < cappedEnd; i++) {
        songlist.push({
          id: allIds[i],
          mid: `qqmid_${i}`,
          name: `Song ${i}`,
          singer: [{ name: `Singer ${i}` }],
          album: { name: `Album ${i}` },
          interval: 210,
        });
      }
      return new Response(
        JSON.stringify({
          req_0: {
            code: 0,
            data: {
              total_song_num: 1000,
              dirinfo: { songnum: 1000, dirid: 201 },
              hasmore: cappedEnd < 1000 ? 1 : 0,
              songlist,
            },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    });

    const adapter = new QQMusicAdapter();
    const account: AccountContext<QQMusicCredentials> = {
      id: 'qq-fav-truncated',
      platform: 'qqmusic',
      displayName: 'QQ Fav',
      storefront: 'cn',
      authMode: 'cookie',
      credentials: { mode: 'cookie', cookie: 'uin=123456; qm_keyst=testkey' },
    };

    const tracks = await adapter.getPlaylistTracks(account, '2752689146');
    expect(tracks).toHaveLength(totalSongs);
    expect(tracks[0]?.trackId).toBe('qqmid_0');
    expect(tracks[999]?.trackId).toBe('qqmid_999');
    expect(tracks[1000]?.trackId).toBe('qqmid_1000');
    expect(tracks[1349]?.trackId).toBe('qqmid_1349');
    expect(hydratedBatches).toEqual([100, 100, 100, 50]);
  });
});
