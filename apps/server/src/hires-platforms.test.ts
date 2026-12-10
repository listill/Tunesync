import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type {
  PlatformAccountDto,
  TunesyncBackupPayload,
} from '@tunesync/shared';
import {
  DeezerAdapter,
  QobuzAdapter,
  TidalAdapter,
  extractDeezerArl,
  extractDeezerPlaylistId,
  extractQobuzPlaylistId,
  extractTidalPlaylistId,
  loginQobuzWithPassword,
  mapDeezerTrack,
  mapQobuzTrack,
  parseIsoDurationToMs,
  type AccountContext,
  type DeezerCredentials,
  type QobuzCredentials,
  type TidalCredentials,
} from './adapters/index.js';
import { buildServer } from './app.js';
import { exportBackupData } from './core/backup.js';
import { matchTrackAcrossPlatforms } from './core/matcher.js';
import { detectShareLinkPlatform } from './core/share-link-parser.js';
import { supportsTrueBatchIsrc } from './core/sync-engine.js';
import { decryptJson, platformAccounts } from './db/index.js';

// =============================================================================
// Shared Cleanup, Env Isolation & Mock HTTP Server Helpers
// =============================================================================

const ORIGINAL_ENV = {
  TIDAL_API_BASE: process.env.TIDAL_API_BASE,
  TIDAL_AUTH_BASE: process.env.TIDAL_AUTH_BASE,
  TIDAL_AUTHORIZE_URL: process.env.TIDAL_AUTHORIZE_URL,
  DEEZER_API_BASE: process.env.DEEZER_API_BASE,
  DEEZER_GW_BASE: process.env.DEEZER_GW_BASE,
  QOBUZ_API_BASE: process.env.QOBUZ_API_BASE,
};

function restorePlatformEnv(): void {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  restorePlatformEnv();
});

afterAll(() => {
  restorePlatformEnv();
});

async function listenLocalServer(server: http.Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  return `http://127.0.0.1:${addr.port}`;
}

function createTempDataDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function readRequestBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

// =============================================================================
// Mock Tidal OpenAPI v2 + OAuth Server
// =============================================================================

interface MockTidalTrack {
  id: string;
  title: string;
  version?: string;
  artistId: string;
  artistName: string;
  albumId: string;
  albumTitle: string;
  coverUrl?: string;
  duration: string;
  isrc: string;
  availability?: string[];
  explicit?: boolean;
}

interface MockTidalPlaylistItem {
  trackId: string;
  itemId: string;
}

interface MockTidalPlaylist {
  id: string;
  name: string;
  description?: string;
  accessType: 'PUBLIC' | 'UNLISTED';
  items: MockTidalPlaylistItem[];
}

interface MockTidalServer {
  apiUrl: string;
  authUrl: string;
  validTokens: Set<string>;
  rateLimitMe: boolean;
  rateLimitMeCount: number;
  playlists: Map<string, MockTidalPlaylist>;
  catalog: Map<string, MockTidalTrack>;
  addedLog: Array<{ playlistId: string; trackIds: string[] }>;
  removedLog: Array<{ playlistId: string; data: Array<{ id: string; type: string; meta?: { itemId?: string } }> }>;
  isrcFilterRequests: string[];
  refreshRequests: Array<Record<string, string>>;
  tokenExchangeRequests: Array<Record<string, string>>;
}

async function startMockTidalServer(options?: {
  validTokens?: string[];
  userId?: string;
  username?: string;
  country?: string;
}): Promise<MockTidalServer> {
  const userId = options?.userId ?? 'tidal-user-42';
  const username = options?.username ?? 'hiResListener';
  const country = options?.country ?? 'US';

  const track1: MockTidalTrack = {
    id: '1001',
    title: 'Midnight City',
    artistId: 'ar-1',
    artistName: 'M83',
    albumId: 'al-1',
    albumTitle: "Hurry Up, We're Dreaming",
    coverUrl: 'https://img.tidal.test/m83.jpg',
    duration: 'PT4M3S',
    isrc: 'US-NRS-11-28901',
    availability: ['STREAM'],
    explicit: false,
  };
  const track2: MockTidalTrack = {
    id: '1002',
    title: 'Region Locked Gem',
    version: '2024 Remaster',
    artistId: 'ar-2',
    artistName: 'Boards of Canada',
    albumId: 'al-2',
    albumTitle: 'Music Has the Right to Children',
    duration: 'PT5M12S',
    isrc: 'GBWAR9800102',
    availability: [],
  };
  const track3: MockTidalTrack = {
    id: '1003',
    title: 'Everything In Its Right Place',
    artistId: 'ar-3',
    artistName: 'Radiohead',
    albumId: 'al-3',
    albumTitle: 'Kid A',
    duration: 'PT4M11S',
    isrc: 'GBAYE0000831',
    availability: ['STREAM'],
  };

  const playlistUuid1 = '11111111-2222-3333-4444-555555555555';
  const playlistUuid2 = '66666666-7777-8888-9999-aaaaaaaaaaaa';

  const state: MockTidalServer = {
    apiUrl: '',
    authUrl: '',
    validTokens: new Set(options?.validTokens ?? ['tidal-valid-token']),
    rateLimitMe: false,
    rateLimitMeCount: 0,
    playlists: new Map([
      [
        playlistUuid1,
        {
          id: playlistUuid1,
          name: 'Tidal Master Mix',
          description: 'Lossless favorites',
          accessType: 'PUBLIC',
          items: [
            { trackId: '1001', itemId: 'item-uuid-1' },
            { trackId: '1002', itemId: 'item-uuid-2' },
          ],
        },
      ],
      [
        playlistUuid2,
        {
          id: playlistUuid2,
          name: 'Late Night Jazz',
          accessType: 'UNLISTED',
          items: [{ trackId: '1003', itemId: 'item-uuid-3' }],
        },
      ],
    ]),
    catalog: new Map([
      [track1.id, track1],
      [track2.id, track2],
      [track3.id, track3],
    ]),
    addedLog: [],
    removedLog: [],
    isrcFilterRequests: [],
    refreshRequests: [],
    tokenExchangeRequests: [],
  };

  let createdCounter = 1;
  let itemCounter = 100;

  const buildTrackResources = (tracks: MockTidalTrack[]) => {
    const included: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();
    const pushIncluded = (type: string, id: string, attributes: Record<string, unknown>) => {
      const key = `${type}:${id}`;
      if (seen.has(key)) return;
      seen.add(key);
      included.push({ id, type, attributes });
    };

    const dataTracks = tracks.map((t) => {
      pushIncluded('artists', t.artistId, { name: t.artistName });
      pushIncluded('albums', t.albumId, {
        title: t.albumTitle,
        ...(t.coverUrl ? { imageLinks: [{ href: t.coverUrl }] } : {}),
      });
      return {
        id: t.id,
        type: 'tracks',
        attributes: {
          title: t.title,
          ...(t.version ? { version: t.version } : {}),
          duration: t.duration,
          isrc: t.isrc,
          ...(t.explicit !== undefined ? { explicit: t.explicit } : {}),
          ...(t.availability !== undefined ? { availability: t.availability } : {}),
        },
        relationships: {
          artists: { data: [{ id: t.artistId, type: 'artists' }] },
          albums: { data: [{ id: t.albumId, type: 'albums' }] },
        },
      };
    });

    return { dataTracks, included };
  };

  const server = http.createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    const sendJson = (statusCode: number, body: unknown, extraHeaders?: Record<string, string>) => {
      res.writeHead(statusCode, {
        'Content-Type': 'application/vnd.api+json',
        ...extraHeaders,
      });
      res.end(JSON.stringify(body));
    };

    // OAuth token endpoint (authorization_code & refresh_token)
    if (method === 'POST' && pathname === '/v1/oauth2/token') {
      const rawBody = await readRequestBody(req);
      const params = new URLSearchParams(rawBody);
      const grantType = params.get('grant_type');
      const record: Record<string, string> = {};
      for (const [k, v] of params.entries()) {
        record[k] = v;
      }

      if (grantType === 'refresh_token') {
        state.refreshRequests.push(record);
        const newAccessToken = `tidal-refreshed-token-${state.refreshRequests.length}`;
        state.validTokens.add(newAccessToken);
        sendJson(200, {
          access_token: newAccessToken,
          refresh_token: 'tidal-rotated-refresh-token',
          expires_in: 3600,
        });
        return;
      }

      if (grantType === 'authorization_code') {
        state.tokenExchangeRequests.push(record);
        const exchangedAccess = 'tidal-pkce-access-token';
        state.validTokens.add(exchangedAccess);
        sendJson(200, {
          access_token: exchangedAccess,
          refresh_token: 'tidal-pkce-refresh-token',
          expires_in: 3600,
        });
        return;
      }

      sendJson(400, { error: 'unsupported_grant_type' });
      return;
    }

    // Auth check on /v2/* endpoints
    const authHeader = req.headers.authorization ?? '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

    if (method === 'GET' && pathname === '/v2/users/me') {
      if (state.rateLimitMe || state.rateLimitMeCount > 0) {
        if (state.rateLimitMeCount > 0) state.rateLimitMeCount -= 1;
        res.writeHead(429, { 'Retry-After': '4', 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ errors: [{ detail: 'Rate limit exceeded' }] }));
        return;
      }
      if (!state.validTokens.has(token)) {
        sendJson(401, { errors: [{ detail: 'Invalid token' }] });
        return;
      }
      sendJson(200, {
        data: {
          id: userId,
          type: 'users',
          attributes: {
            username,
            country,
          },
        },
      });
      return;
    }

    if (!state.validTokens.has(token)) {
      sendJson(401, { errors: [{ detail: 'Unauthorized' }] });
      return;
    }

    // List user playlists (paginated 1 per page when page=1 / page=2)
    if (method === 'GET' && pathname === '/v2/playlists') {
      const allPlaylists = Array.from(state.playlists.values());
      const pageNum = Number(parsedUrl.searchParams.get('page') ?? '1');
      const pageSize = 1;
      const slice = allPlaylists.slice((pageNum - 1) * pageSize, pageNum * pageSize);
      const hasNext = pageNum * pageSize < allPlaylists.length;
      sendJson(200, {
        data: slice.map((pl) => ({
          id: pl.id,
          type: 'playlists',
          attributes: {
            name: pl.name,
            description: pl.description ?? '',
            numberOfItems: pl.items.length,
            accessType: pl.accessType,
          },
        })),
        links: {
          next: hasNext
            ? `/v2/playlists?filter[owners.id]=${encodeURIComponent(userId)}&countryCode=${country}&page=${pageNum + 1}`
            : null,
        },
      });
      return;
    }

    // Create playlist
    if (method === 'POST' && pathname === '/v2/playlists') {
      const rawBody = await readRequestBody(req);
      const payload = JSON.parse(rawBody) as {
        data?: { attributes?: { name?: string; description?: string; accessType?: 'PUBLIC' | 'UNLISTED' } };
      };
      const newId = `cccccccc-dddd-eeee-ffff-${String(createdCounter++).padStart(12, '0')}`;
      const name = payload.data?.attributes?.name ?? 'Untitled';
      const description = payload.data?.attributes?.description ?? '';
      const accessType = payload.data?.attributes?.accessType ?? 'UNLISTED';
      state.playlists.set(newId, { id: newId, name, description, accessType, items: [] });
      sendJson(201, {
        data: {
          id: newId,
          type: 'playlists',
          attributes: { name, description, accessType, numberOfItems: 0 },
        },
      });
      return;
    }

    // Playlist items GET / POST / DELETE
    const itemsMatch = pathname.match(/^\/v2\/playlists\/([^/]+)\/relationships\/items$/);
    if (itemsMatch) {
      const plId = decodeURIComponent(itemsMatch[1]!);
      const pl = state.playlists.get(plId);
      if (!pl) {
        sendJson(404, { errors: [{ detail: 'Playlist not found' }] });
        return;
      }

      if (method === 'GET') {
        const pageNum = Number(parsedUrl.searchParams.get('page') ?? '1');
        const pageSize = 1;
        const slice = pl.items.slice((pageNum - 1) * pageSize, pageNum * pageSize);
        const hasNext = pageNum * pageSize < pl.items.length;
        const tracks = slice
          .map((item) => state.catalog.get(item.trackId))
          .filter((t): t is MockTidalTrack => Boolean(t));
        const { dataTracks, included } = buildTrackResources(tracks);
        sendJson(200, {
          data: slice.map((item) => ({
            id: item.trackId,
            type: 'tracks',
            meta: { itemId: item.itemId },
          })),
          included: [...dataTracks, ...included],
          links: {
            next: hasNext
              ? `/v2/playlists/${encodeURIComponent(plId)}/relationships/items?countryCode=${country}&include=items,items.artists,items.albums&page=${pageNum + 1}`
              : null,
          },
        });
        return;
      }

      if (method === 'POST') {
        const rawBody = await readRequestBody(req);
        const payload = JSON.parse(rawBody) as { data?: Array<{ id: string; type: string }> };
        const ids = (payload.data ?? []).map((item) => String(item.id));
        state.addedLog.push({ playlistId: plId, trackIds: ids });
        for (const tid of ids) {
          pl.items.push({ trackId: tid, itemId: `item-uuid-${++itemCounter}` });
        }
        res.writeHead(204);
        res.end();
        return;
      }

      if (method === 'DELETE') {
        const rawBody = await readRequestBody(req);
        const payload = JSON.parse(rawBody) as {
          data?: Array<{ id: string; type: string; meta?: { itemId?: string } }>;
        };
        const itemsToRemove = payload.data ?? [];
        state.removedLog.push({ playlistId: plId, data: itemsToRemove });
        for (const rem of itemsToRemove) {
          const idx = pl.items.findIndex((it) =>
            rem.meta?.itemId ? it.itemId === rem.meta.itemId : it.trackId === rem.id,
          );
          if (idx >= 0) pl.items.splice(idx, 1);
        }
        res.writeHead(204);
        res.end();
        return;
      }
    }

    // Batch ISRC lookup: GET /v2/tracks?filter[isrc]=...
    if (method === 'GET' && pathname === '/v2/tracks') {
      const rawIsrcFilter = parsedUrl.searchParams.get('filter[isrc]') ?? '';
      state.isrcFilterRequests.push(rawIsrcFilter);
      const wanted = new Set(
        rawIsrcFilter
          .split(',')
          .map((s) => s.replace(/[\s-]/g, '').trim().toUpperCase())
          .filter(Boolean),
      );
      const matches = Array.from(state.catalog.values()).filter((t) =>
        wanted.has(t.isrc.replace(/[\s-]/g, '').trim().toUpperCase()),
      );
      const { dataTracks, included } = buildTrackResources(matches);
      sendJson(200, { data: dataTracks, included });
      return;
    }

    // Search tracks: GET /v2/searchResults?filter[query]=...
    if (method === 'GET' && pathname === '/v2/searchResults') {
      const q = (parsedUrl.searchParams.get('filter[query]') || '').trim().toLowerCase();
      if (!q) {
        sendJson(400, {
          errors: [
            {
              status: '400',
              code: 'INVALID_RESOURCE_ID',
              detail: 'Invalid resource ID',
              source: { pointer: '/data/id' },
            },
          ],
        });
        return;
      }
      const matches = Array.from(state.catalog.values()).filter(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          t.artistName.toLowerCase().includes(q) ||
          `${t.title} ${t.artistName}`.toLowerCase().includes(q),
      );
      const { dataTracks, included } = buildTrackResources(matches);
      sendJson(200, {
        data: [
          {
            id: 'opaque-search-id-1',
            type: 'searchResults',
            relationships: {
              tracks: {
                data: matches.map((m) => ({ id: m.id, type: 'tracks' })),
              },
            },
          },
        ],
        included: [...dataTracks, ...included],
      });
      return;
    }

    sendJson(404, { errors: [{ detail: `Unhandled ${method} ${pathname}` }] });
  });

  const baseUrl = await listenLocalServer(server);
  state.apiUrl = `${baseUrl}/v2`;
  state.authUrl = `${baseUrl}/v1/oauth2/token`;
  return state;
}

// =============================================================================
// Mock Deezer API Server
// =============================================================================

interface MockDeezerTrack {
  id: number;
  readable: boolean;
  title: string;
  link: string;
  duration: number;
  isrc: string;
  preview: string;
  explicit_lyrics: boolean;
  artist: { id: number; name: string };
  contributors?: Array<{ id: number; name: string }>;
  album: { id: number; title: string; cover_medium: string; release_date?: string };
}

interface MockDeezerPlaylist {
  id: number;
  title: string;
  description?: string;
  public: boolean;
  is_loved_track?: boolean;
  creator: { id: number; name: string };
  tracks: MockDeezerTrack[];
}

interface MockDeezerServer {
  url: string;
  validToken: string;
  rateLimitNext: boolean;
  rateLimitCount: number;
  playlists: Map<string, MockDeezerPlaylist>;
  catalog: MockDeezerTrack[];
  searchQueries: string[];
  addedLog: Array<{ playlistId: string; songs: string[] }>;
  removedLog: Array<{ playlistId: string; songs: string[] }>;
}

async function startMockDeezerServer(options?: { validToken?: string }): Promise<MockDeezerServer> {
  const validToken = options?.validToken ?? 'deezer-valid-token';

  const track1: MockDeezerTrack = {
    id: 3135556,
    readable: true,
    title: 'Harder, Better, Faster, Stronger',
    link: 'https://www.deezer.com/track/3135556',
    duration: 224,
    isrc: 'GBDUW0000059',
    preview: 'https://cdns-preview.dzcdn.net/stream/3135556-30s.mp3',
    explicit_lyrics: false,
    artist: { id: 27, name: 'Daft Punk' },
    contributors: [
      { id: 27, name: 'Daft Punk' },
      { id: 99, name: 'Thomas Bangalter' },
    ],
    album: {
      id: 302127,
      title: 'Discovery',
      cover_medium: 'https://e-cdns-images.dzcdn.net/images/cover/discovery-250x250.jpg',
      release_date: '2001-03-07',
    },
  };

  const track2: MockDeezerTrack = {
    id: 3135557,
    readable: false,
    title: 'Geo Blocked Cut',
    link: 'https://www.deezer.com/track/3135557',
    duration: 195,
    isrc: 'FRZ010100002',
    preview: 'https://cdns-preview.dzcdn.net/stream/3135557-30s.mp3',
    explicit_lyrics: true,
    artist: { id: 28, name: 'Justice' },
    album: {
      id: 302128,
      title: 'Cross',
      cover_medium: 'https://e-cdns-images.dzcdn.net/images/cover/cross-250x250.jpg',
    },
  };

  const track3: MockDeezerTrack = {
    id: 3135558,
    readable: true,
    title: 'Nightcall',
    link: 'https://www.deezer.com/track/3135558',
    duration: 258,
    isrc: 'FR6V81000010',
    preview: 'https://cdns-preview.dzcdn.net/stream/3135558-30s.mp3',
    explicit_lyrics: false,
    artist: { id: 29, name: 'Kavinsky' },
    album: {
      id: 302129,
      title: 'OutRun',
      cover_medium: 'https://e-cdns-images.dzcdn.net/images/cover/outrun-250x250.jpg',
    },
  };

  const state: MockDeezerServer = {
    url: '',
    validToken,
    rateLimitNext: false,
    rateLimitCount: 0,
    playlists: new Map([
      [
        '908622995',
        {
          id: 908622995,
          title: 'French Touch Essentials',
          description: 'Electro classics',
          public: true,
          creator: { id: 500, name: 'Deezer Fan' },
          tracks: [track1, track2],
        },
      ],
      [
        '908622996',
        {
          id: 908622996,
          title: 'Loved Tracks',
          public: false,
          is_loved_track: true,
          creator: { id: 500, name: 'Deezer Fan' },
          tracks: [track3],
        },
      ],
    ]),
    catalog: [track1, track2, track3],
    searchQueries: [],
    addedLog: [],
    removedLog: [],
  };

  let nextPlaylistId = 7000001;

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const method = (req.method ?? 'GET').toUpperCase();
    const token = parsedUrl.searchParams.get('access_token');

    const sendJson = (body: unknown, statusCode = 200) => {
      res.writeHead(statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };

    if (state.rateLimitNext || state.rateLimitCount > 0) {
      if (state.rateLimitCount > 0) state.rateLimitCount -= 1;
      sendJson({ error: { type: 'Exception', message: 'Quota limit exceeded', code: 4 } });
      return;
    }

    // /user/me
    if (method === 'GET' && pathname === '/user/me') {
      if (token !== state.validToken) {
        sendJson({
          error: { type: 'OAuthException', message: 'Invalid OAuth access token.', code: 300 },
        });
        return;
      }
      sendJson({ id: 500, name: 'Deezer Fan', country: 'FR' });
      return;
    }

    // /user/me/playlists (GET list, POST create)
    if (pathname === '/user/me/playlists') {
      if (token !== state.validToken) {
        sendJson({
          error: { type: 'OAuthException', message: 'Invalid OAuth access token.', code: 300 },
        });
        return;
      }
      if (method === 'GET') {
        const list = Array.from(state.playlists.values());
        const index = Number(parsedUrl.searchParams.get('index') ?? '0');
        const pageSize = 1;
        const slice = list.slice(index, index + pageSize);
        const hasNext = index + pageSize < list.length;
        sendJson({
          data: slice.map((p) => ({
            id: p.id,
            title: p.title,
            description: p.description,
            nb_tracks: p.tracks.length,
            public: p.public,
            is_loved_track: Boolean(p.is_loved_track),
            creator: p.creator,
          })),
          total: list.length,
          ...(hasNext ? { next: `${state.url}/user/me/playlists?index=${index + pageSize}` } : {}),
        });
        return;
      }
      if (method === 'POST') {
        const title = parsedUrl.searchParams.get('title') ?? 'Untitled';
        const id = nextPlaylistId++;
        state.playlists.set(String(id), {
          id,
          title,
          public: false,
          creator: { id: 500, name: 'Deezer Fan' },
          tracks: [],
        });
        sendJson({ id });
        return;
      }
    }

    // /playlist/:id/tracks (GET public or token, POST add, DELETE remove)
    const plTracksMatch = pathname.match(/^\/playlist\/(\d+)\/tracks$/);
    if (plTracksMatch) {
      const plId = plTracksMatch[1]!;
      const pl = state.playlists.get(plId);
      if (!pl) {
        sendJson({ error: { type: 'DataException', message: 'no data', code: 800 } });
        return;
      }
      if (method === 'GET') {
        const index = Number(parsedUrl.searchParams.get('index') ?? '0');
        const pageSize = 1;
        const slice = pl.tracks.slice(index, index + pageSize);
        const hasNext = index + pageSize < pl.tracks.length;
        sendJson({
          data: slice,
          total: pl.tracks.length,
          ...(hasNext
            ? { next: `${state.url}/playlist/${plId}/tracks?index=${index + pageSize}` }
            : {}),
        });
        return;
      }
      if (token !== state.validToken) {
        sendJson({
          error: { type: 'OAuthException', message: 'Invalid OAuth access token.', code: 300 },
        });
        return;
      }
      const songs = (parsedUrl.searchParams.get('songs') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (method === 'POST') {
        state.addedLog.push({ playlistId: plId, songs });
        for (const sid of songs) {
          const found = state.catalog.find((t) => String(t.id) === sid);
          if (found) pl.tracks.push(found);
        }
        sendJson(true);
        return;
      }
      if (method === 'DELETE') {
        state.removedLog.push({ playlistId: plId, songs });
        const removeSet = new Set(songs);
        pl.tracks = pl.tracks.filter((t) => !removeSet.has(String(t.id)));
        sendJson(true);
        return;
      }
    }

    // /track/isrc:{isrc}
    const isrcMatch = pathname.match(/^\/track\/isrc:(.+)$/);
    if (method === 'GET' && isrcMatch) {
      const wanted = decodeURIComponent(isrcMatch[1]!).replace(/[\s-]/g, '').toUpperCase();
      const found = state.catalog.find((t) => t.isrc.toUpperCase() === wanted);
      if (!found) {
        sendJson({ error: { type: 'DataException', message: 'no data', code: 800 } });
        return;
      }
      sendJson(found);
      return;
    }

    // /search
    if (method === 'GET' && pathname === '/search') {
      const q = (parsedUrl.searchParams.get('q') ?? '').trim();
      state.searchQueries.push(q);
      // Structured query format: artist:"..." track:"..."
      const structuredMatch = q.match(/^artist:"([^"]+)"\s+track:"([^"]+)"$/i);
      if (structuredMatch) {
        const artistQ = structuredMatch[1]!.toLowerCase();
        const trackQ = structuredMatch[2]!.toLowerCase();
        const hits = state.catalog.filter(
          (t) =>
            t.artist.name.toLowerCase() === artistQ &&
            t.title.toLowerCase().includes(trackQ),
        );
        sendJson({ data: hits, total: hits.length });
        return;
      }
      const lower = q.toLowerCase();
      const hits = state.catalog.filter(
        (t) =>
          t.title.toLowerCase().includes(lower) ||
          t.artist.name.toLowerCase().includes(lower) ||
          `${t.title} ${t.artist.name}`.toLowerCase().includes(lower),
      );
      sendJson({ data: hits, total: hits.length });
      return;
    }

    sendJson({ error: { type: 'ParameterException', message: `Unhandled ${method} ${pathname}`, code: 500 } }, 404);
  });

  state.url = await listenLocalServer(server);
  return state;
}

// =============================================================================
// Mock Qobuz API v0.2 Server
// =============================================================================

interface MockQobuzTrack {
  id: number;
  playlist_track_id?: number;
  title: string;
  version?: string | null;
  duration: number;
  isrc: string;
  streamable: boolean;
  parental_warning?: boolean;
  performer: { id: number; name: string };
  album: {
    id: string;
    title: string;
    release_date_original?: string;
    image: { large: string };
  };
}

interface MockQobuzPlaylist {
  id: number;
  name: string;
  description?: string;
  is_public: boolean;
  owner: { id: number; name: string };
  tracks: MockQobuzTrack[];
}

interface MockQobuzServer {
  url: string;
  validAppId: string;
  validToken: string;
  validEmail: string;
  validPasswordPlain: string;
  rateLimitNext: boolean;
  rateLimitCount: number;
  playlists: Map<string, MockQobuzPlaylist>;
  catalog: MockQobuzTrack[];
  loginCalls: Array<{ email: string; password: string; appId: string }>;
  addTracksCalls: Array<{ playlistId: string; trackIds: string[]; noDuplicate: string | null }>;
  deleteTracksCalls: Array<{ playlistId: string; playlistTrackIds: string[] }>;
}

async function startMockQobuzServer(options?: {
  validAppId?: string;
  validToken?: string;
  validEmail?: string;
  validPasswordPlain?: string;
}): Promise<MockQobuzServer> {
  const validAppId = options?.validAppId ?? '950096963';
  const validToken = options?.validToken ?? 'qobuz-user-auth-token-secret';
  const validEmail = options?.validEmail ?? 'audiophile@example.com';
  const validPasswordPlain = options?.validPasswordPlain ?? 'S3cret-Qobuz-Pass!';

  const track1: MockQobuzTrack = {
    id: 50101,
    playlist_track_id: 900101,
    title: 'So What',
    version: '24-Bit Remaster',
    duration: 562,
    isrc: 'USSM15900113',
    streamable: true,
    parental_warning: false,
    performer: { id: 1, name: 'Miles Davis' },
    album: {
      id: 'alb-1',
      title: 'Kind of Blue',
      release_date_original: '1959-08-17',
      image: { large: 'https://static.qobuz.com/images/covers/kind-of-blue-600.jpg' },
    },
  };
  const track2: MockQobuzTrack = {
    id: 50102,
    playlist_track_id: 900102,
    title: 'Taken Down Hi-Res Track',
    version: null,
    duration: 240,
    isrc: 'USQOB2200002',
    streamable: false,
    performer: { id: 2, name: 'Bill Evans Trio' },
    album: {
      id: 'alb-2',
      title: 'Waltz for Debby',
      image: { large: 'https://static.qobuz.com/images/covers/waltz-600.jpg' },
    },
  };
  const track3: MockQobuzTrack = {
    id: 50103,
    playlist_track_id: 900103,
    title: 'Blue in Green',
    duration: 337,
    isrc: 'USSM15900115',
    streamable: true,
    performer: { id: 1, name: 'Miles Davis' },
    album: {
      id: 'alb-1',
      title: 'Kind of Blue',
      image: { large: 'https://static.qobuz.com/images/covers/kind-of-blue-600.jpg' },
    },
  };

  const state: MockQobuzServer = {
    url: '',
    validAppId,
    validToken,
    validEmail,
    validPasswordPlain,
    rateLimitNext: false,
    rateLimitCount: 0,
    playlists: new Map([
      [
        '18842001',
        {
          id: 18842001,
          name: 'Qobuz 24-Bit Jazz',
          description: 'Studio masters',
          is_public: true,
          owner: { id: 777, name: 'HiResFan' },
          tracks: [track1, track2],
        },
      ],
      [
        '18842002',
        {
          id: 18842002,
          name: 'Reference Acoustics',
          is_public: false,
          owner: { id: 777, name: 'HiResFan' },
          tracks: [track3],
        },
      ],
    ]),
    catalog: [track1, track2, track3],
    loginCalls: [],
    addTracksCalls: [],
    deleteTracksCalls: [],
  };

  let nextPlaylistId = 19900001;
  let nextPlaylistTrackId = 950000;

  const server = http.createServer((req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const sendJson = (body: unknown, statusCode = 200, extraHeaders?: Record<string, string>) => {
      res.writeHead(statusCode, { 'Content-Type': 'application/json', ...extraHeaders });
      res.end(JSON.stringify(body));
    };

    if (state.rateLimitNext || state.rateLimitCount > 0) {
      if (state.rateLimitCount > 0) state.rateLimitCount -= 1;
      sendJson({ message: 'Too many requests' }, 429, { 'Retry-After': '2' });
      return;
    }

    // Login endpoint: GET /user/login?email=...&password={md5}&app_id=...
    if (pathname === '/user/login') {
      const email = parsedUrl.searchParams.get('email') ?? '';
      const passwordHash = parsedUrl.searchParams.get('password') ?? '';
      const appId = parsedUrl.searchParams.get('app_id') ?? '';
      state.loginCalls.push({ email, password: passwordHash, appId });

      const expectedMd5 = crypto
        .createHash('md5')
        .update(state.validPasswordPlain)
        .digest('hex');
      if (appId !== state.validAppId || email !== state.validEmail || passwordHash !== expectedMd5) {
        sendJson({ status: 'error', code: 401, message: 'Invalid credentials' }, 401);
        return;
      }

      sendJson({
        user_auth_token: state.validToken,
        user: { id: 777, display_name: 'HiResFan', login: 'hiresfan', email },
      });
      return;
    }

    // Authenticated endpoints require X-App-Id & X-User-Auth-Token
    const appIdHeader = req.headers['x-app-id'];
    const tokenHeader = req.headers['x-user-auth-token'];
    if (appIdHeader !== state.validAppId || tokenHeader !== state.validToken) {
      sendJson({ status: 'error', code: 401, message: 'Invalid app_id or user_auth_token' }, 401);
      return;
    }

    if (pathname === '/playlist/getUserPlaylists') {
      const limit = Number(parsedUrl.searchParams.get('limit') ?? '100');
      const offset = Number(parsedUrl.searchParams.get('offset') ?? '0');
      const all = Array.from(state.playlists.values());
      const effectiveLimit = limit === 1 ? 1 : 1; // force multi-page pagination when total > 1
      const items = all.slice(offset, offset + effectiveLimit).map((pl) => ({
        id: pl.id,
        name: pl.name,
        description: pl.description,
        tracks_count: pl.tracks.length,
        is_public: pl.is_public,
        owner: pl.owner,
      }));
      sendJson({
        user: { id: 777, login: 'hiresfan' },
        playlists: { limit: effectiveLimit, offset, total: all.length, items },
      });
      return;
    }

    if (pathname === '/playlist/get') {
      const plId = parsedUrl.searchParams.get('playlist_id') ?? '';
      const offset = Number(parsedUrl.searchParams.get('offset') ?? '0');
      const pl = state.playlists.get(plId);
      if (!pl) {
        sendJson({ message: 'Playlist not found' }, 404);
        return;
      }
      const pageSize = 1;
      const items = pl.tracks.slice(offset, offset + pageSize);
      sendJson({
        id: pl.id,
        name: pl.name,
        tracks: { limit: pageSize, offset, total: pl.tracks.length, items },
      });
      return;
    }

    if (pathname === '/track/search') {
      const query = (parsedUrl.searchParams.get('query') ?? '').trim();
      const lower = query.toLowerCase();
      // Return exact ISRC match plus a noisy non-matching track to test exact ISRC filtering
      const exactIsrcHits = state.catalog.filter((t) => t.isrc.toLowerCase() === lower);
      if (exactIsrcHits.length > 0) {
        const noise = state.catalog.find((t) => t.isrc.toLowerCase() !== lower);
        const items = noise ? [...exactIsrcHits, noise] : exactIsrcHits;
        sendJson({ tracks: { total: items.length, items } });
        return;
      }
      const textHits = state.catalog.filter(
        (t) =>
          t.title.toLowerCase().includes(lower) ||
          t.performer.name.toLowerCase().includes(lower) ||
          `${t.title} ${t.performer.name}`.toLowerCase().includes(lower),
      );
      sendJson({ tracks: { total: textHits.length, items: textHits } });
      return;
    }

    if (pathname === '/playlist/create') {
      const name = parsedUrl.searchParams.get('name') ?? 'Untitled';
      const description = parsedUrl.searchParams.get('description') ?? undefined;
      const isPublic = parsedUrl.searchParams.get('is_public') === 'true';
      const id = nextPlaylistId++;
      state.playlists.set(String(id), {
        id,
        name,
        description,
        is_public: isPublic,
        owner: { id: 777, name: 'HiResFan' },
        tracks: [],
      });
      sendJson({ id, name, description, is_public: isPublic, tracks_count: 0 });
      return;
    }

    if (pathname === '/playlist/addTracks') {
      const plId = parsedUrl.searchParams.get('playlist_id') ?? '';
      const trackIds = (parsedUrl.searchParams.get('track_ids') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const noDuplicate = parsedUrl.searchParams.get('no_duplicate');
      state.addTracksCalls.push({ playlistId: plId, trackIds, noDuplicate });

      const pl = state.playlists.get(plId);
      if (!pl) {
        sendJson({ message: 'Playlist not found' }, 404);
        return;
      }
      for (const tid of trackIds) {
        const found = state.catalog.find((t) => String(t.id) === tid);
        if (found) {
          pl.tracks.push({ ...found, playlist_track_id: ++nextPlaylistTrackId });
        }
      }
      sendJson({ id: pl.id, tracks_count: pl.tracks.length });
      return;
    }

    if (pathname === '/playlist/deleteTracks') {
      const plId = parsedUrl.searchParams.get('playlist_id') ?? '';
      const ptIds = (parsedUrl.searchParams.get('playlist_track_ids') ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      state.deleteTracksCalls.push({ playlistId: plId, playlistTrackIds: ptIds });

      const pl = state.playlists.get(plId);
      if (!pl) {
        sendJson({ message: 'Playlist not found' }, 404);
        return;
      }
      const removeSet = new Set(ptIds);
      pl.tracks = pl.tracks.filter((t) => !removeSet.has(String(t.playlist_track_id)));
      sendJson({ id: pl.id, tracks_count: pl.tracks.length });
      return;
    }

    sendJson({ message: `Unhandled ${pathname}` }, 404);
  });

  state.url = await listenLocalServer(server);
  return state;
}

// =============================================================================
// 1. Tidal Adapter Tests
// =============================================================================

describe('TidalAdapter', () => {
  it('parses playlist IDs and ISO 8601 durations accurately', () => {
    const uuid = '11111111-2222-3333-4444-555555555555';
    expect(extractTidalPlaylistId(uuid)).toBe(uuid);
    expect(extractTidalPlaylistId(`https://tidal.com/browse/playlist/${uuid}?u`)).toBe(uuid);
    expect(extractTidalPlaylistId(`https://listen.tidal.com/playlist/${uuid}`)).toBe(uuid);
    expect(extractTidalPlaylistId('   ')).toBe('');

    expect(parseIsoDurationToMs('PT3M45S')).toBe(225_000);
    expect(parseIsoDurationToMs('PT1H2M3.5S')).toBe(3_723_500);
    expect(parseIsoDurationToMs('PT45S')).toBe(45_000);
    expect(parseIsoDurationToMs(210)).toBe(210_000);
    expect(parseIsoDurationToMs(210_000)).toBe(210_000);
    expect(parseIsoDurationToMs('')).toBeUndefined();
    expect(parseIsoDurationToMs(null)).toBeUndefined();
    expect(parseIsoDurationToMs('invalid')).toBeUndefined();
  });

  it('handles checkAuthHealth (200 ACTIVE, 401 EXPIRED, 429 RATE_LIMITED) and refreshToken rotation', async () => {
    const mock = await startMockTidalServer();
    process.env.TIDAL_API_BASE = mock.apiUrl;
    process.env.TIDAL_AUTH_BASE = mock.authUrl;

    const adapter = new TidalAdapter();
    const updatedCreds: TidalCredentials[] = [];
    const okAccount: AccountContext<TidalCredentials> = {
      id: 'acc-tidal-1',
      platform: 'tidal',
      displayName: 'Tidal Test',
      storefront: null,
      authMode: 'token',
      credentials: { mode: 'token', accessToken: 'tidal-valid-token' },
      onCredentialsUpdated: async (next) => {
        updatedCreds.push(next);
      },
    };

    const active = await adapter.checkAuthHealth(okAccount);
    expect(active.status).toBe('ACTIVE');
    expect(active.storefront).toBe('US');
    expect(updatedCreds.at(-1)?.userId).toBe('tidal-user-42');
    expect(updatedCreds.at(-1)?.countryCode).toBe('US');

    // 401 -> EXPIRED
    const badAccount: AccountContext<TidalCredentials> = {
      ...okAccount,
      credentials: { mode: 'token', accessToken: 'expired-token' },
    };
    const expired = await adapter.checkAuthHealth(badAccount);
    expect(expired.status).toBe('EXPIRED');

    // Transient 429 (e.g. 2 consecutive 429s with Retry-After: 4) auto-recovers transparently!
    mock.rateLimitMeCount = 2;
    const recovered = await adapter.checkAuthHealth(okAccount);
    expect(recovered.status).toBe('ACTIVE');
    expect(mock.rateLimitMeCount).toBe(0);

    // Persistent 429 -> RATE_LIMITED
    mock.rateLimitMe = true;
    const rateLimited = await adapter.checkAuthHealth(okAccount);
    expect(rateLimited.status).toBe('RATE_LIMITED');
    mock.rateLimitMe = false;

    // Automatic refreshToken rotation when near expiry
    const rotatedCreds: TidalCredentials[] = [];
    const refreshAccount: AccountContext<TidalCredentials> = {
      id: 'acc-tidal-refresh',
      platform: 'tidal',
      displayName: 'Tidal OAuth',
      storefront: 'US',
      authMode: 'oauth',
      credentials: {
        mode: 'oauth',
        accessToken: 'stale-token',
        refreshToken: 'initial-refresh-token',
        clientId: 'tidal-client-123',
        expiresAt: Date.now() - 5_000,
      },
      onCredentialsUpdated: async (next) => {
        rotatedCreds.push(next);
      },
    };
    const refreshedHealth = await adapter.checkAuthHealth(refreshAccount);
    expect(refreshedHealth.status).toBe('ACTIVE');
    expect(mock.refreshRequests.length).toBe(1);
    expect(rotatedCreds.at(-1)?.accessToken).toBe('tidal-refreshed-token-1');
    expect(rotatedCreds.at(-1)?.refreshToken).toBe('tidal-rotated-refresh-token');
  });

  it('supports listUserPlaylists, getPlaylistTracks (JSON:API included & dead track), searchByIsrc, searchTracks, createPlaylist, addTracks, removeTracks (with meta.itemId)', async () => {
    const mock = await startMockTidalServer();
    process.env.TIDAL_API_BASE = mock.apiUrl;

    const adapter = new TidalAdapter();
    const account: AccountContext<TidalCredentials> = {
      id: 'acc-tidal-crud',
      platform: 'tidal',
      displayName: 'Tidal CRUD',
      storefront: 'US',
      authMode: 'token',
      credentials: {
        mode: 'token',
        accessToken: 'tidal-valid-token',
        userId: 'tidal-user-42',
        countryCode: 'US',
      },
    };

    // Paginated listUserPlaylists
    const playlists = await adapter.listUserPlaylists(account);
    expect(playlists).toHaveLength(2);
    expect(playlists[0]?.name).toBe('Tidal Master Mix');
    expect(playlists[0]?.isPublic).toBe(true);
    expect(playlists[1]?.name).toBe('Late Night Jazz');
    expect(playlists[1]?.isPublic).toBe(false);

    // Paginated getPlaylistTracks with JSON:API included resolution + unavailable detection
    const tracks = await adapter.getPlaylistTracks(
      account,
      'https://listen.tidal.com/playlist/11111111-2222-3333-4444-555555555555',
    );
    expect(tracks).toHaveLength(2);
    expect(tracks[0]).toMatchObject({
      platform: 'tidal',
      trackId: '1001',
      title: 'Midnight City',
      artists: ['M83'],
      album: "Hurry Up, We're Dreaming",
      durationMs: 243_000,
      isrc: 'USNRS1128901',
      coverUrl: 'https://img.tidal.test/m83.jpg',
      availability: 'AVAILABLE',
    });
    expect(tracks[1]).toMatchObject({
      platform: 'tidal',
      trackId: '1002',
      title: 'Region Locked Gem',
      subtitle: '2024 Remaster',
      artists: ['Boards of Canada'],
      durationMs: 312_000,
      isrc: 'GBWAR9800102',
      availability: 'UNAVAILABLE',
      unavailableReason: 'REGION_RESTRICTED',
    });

    // Batch ISRC lookup
    const isrcMap = await adapter.searchByIsrc(account, ['us-nrs-11-28901', 'GBAYE0000831', 'USNRS1128901']);
    expect(mock.isrcFilterRequests).toHaveLength(1);
    expect(isrcMap.get('USNRS1128901')?.[0]?.trackId).toBe('1001');
    expect(isrcMap.get('GBAYE0000831')?.[0]?.trackId).toBe('1003');

    // Text searchTracks
    const searchHits = await adapter.searchTracks(account, {
      title: 'Everything In Its Right Place',
      artists: ['Radiohead'],
      limit: 5,
    });
    expect(searchHits).toHaveLength(1);
    expect(searchHits[0]?.trackId).toBe('1003');

    // createPlaylist + addTracks + removeTracks (with meta.itemId)
    const created = await adapter.createPlaylist(account, {
      name: 'Synced From Test',
      description: 'Created by Vitest',
      isPublic: true,
    });
    expect(created.name).toBe('Synced From Test');
    expect(created.isPublic).toBe(true);

    await adapter.addTracks(account, created.id, ['1001', '1003']);
    expect(mock.addedLog.at(-1)).toEqual({
      playlistId: created.id,
      trackIds: ['1001', '1003'],
    });

    // Populate itemId cache via getPlaylistTracks, then remove track 1001
    const afterAdd = await adapter.getPlaylistTracks(account, created.id);
    expect(afterAdd.map((t) => t.trackId)).toEqual(['1001', '1003']);

    await adapter.removeTracks(account, created.id, ['1001']);
    const lastRemove = mock.removedLog.at(-1)!;
    expect(lastRemove.playlistId).toBe(created.id);
    expect(lastRemove.data).toHaveLength(1);
    expect(lastRemove.data[0]?.id).toBe('1001');
    expect(lastRemove.data[0]?.meta?.itemId).toMatch(/^item-uuid-/);

    const afterRemove = await adapter.getPlaylistTracks(account, created.id);
    expect(afterRemove.map((t) => t.trackId)).toEqual(['1003']);
  });
});

// =============================================================================
// 2. Deezer Adapter Tests
// =============================================================================

describe('DeezerAdapter', () => {
  it('parses playlist IDs and maps tracks accurately', () => {
    expect(extractDeezerPlaylistId('908622995')).toBe('908622995');
    expect(extractDeezerPlaylistId('https://www.deezer.com/en/playlist/908622995?utm_source=x')).toBe(
      '908622995',
    );
    expect(extractDeezerPlaylistId('https://deezer.com/playlist/908622995')).toBe('908622995');
    expect(extractDeezerPlaylistId('   ')).toBe('');

    const mapped = mapDeezerTrack({
      id: 3135556,
      readable: true,
      title: 'Harder, Better, Faster, Stronger',
      duration: 224,
      isrc: 'gb-duw-00-00059',
      preview: 'https://cdns-preview.dzcdn.net/stream/3135556-30s.mp3',
      artist: { id: 27, name: 'Daft Punk' },
      contributors: [
        { id: 27, name: 'Daft Punk' },
        { id: 99, name: 'Thomas Bangalter' },
      ],
      album: { id: 302127, title: 'Discovery', cover_medium: 'https://img.dz/discovery.jpg' },
    });
    expect(mapped).toMatchObject({
      platform: 'deezer',
      trackId: '3135556',
      title: 'Harder, Better, Faster, Stronger',
      artists: ['Daft Punk', 'Thomas Bangalter'],
      album: 'Discovery',
      durationMs: 224_000,
      isrc: 'GBDUW0000059',
      previewUrl: 'https://cdns-preview.dzcdn.net/stream/3135556-30s.mp3',
      availability: 'AVAILABLE',
    });

    const unavailable = mapDeezerTrack({
      id: 3135557,
      readable: false,
      title: 'Geo Blocked Cut',
      artist: { name: 'Justice' },
    });
    expect(unavailable?.availability).toBe('UNAVAILABLE');
    expect(unavailable?.unavailableReason).toBe('REGION_RESTRICTED');
    expect(mapDeezerTrack(null)).toBeNull();
  });

  it('handles checkAuthHealth (public_only ACTIVE, token ACTIVE, JSON code 300 EXPIRED, code 4 RATE_LIMITED)', async () => {
    const mock = await startMockDeezerServer();
    process.env.DEEZER_API_BASE = mock.url;

    const adapter = new DeezerAdapter();

    const publicAcc: AccountContext<DeezerCredentials> = {
      id: 'acc-dz-public',
      platform: 'deezer',
      displayName: 'Deezer Public',
      storefront: null,
      authMode: 'public_only',
      credentials: { mode: 'public_only' },
    };
    expect((await adapter.checkAuthHealth(publicAcc)).status).toBe('ACTIVE');

    const updatedCreds: DeezerCredentials[] = [];
    const tokenAcc: AccountContext<DeezerCredentials> = {
      id: 'acc-dz-token',
      platform: 'deezer',
      displayName: 'Deezer Token',
      storefront: null,
      authMode: 'token',
      credentials: { mode: 'token', accessToken: 'deezer-valid-token' },
      onCredentialsUpdated: async (next) => {
        updatedCreds.push(next);
      },
    };
    const ok = await adapter.checkAuthHealth(tokenAcc);
    expect(ok.status).toBe('ACTIVE');
    expect(ok.storefront).toBe('FR');
    expect(updatedCreds.at(-1)?.userId).toBe('500');

    // Deezer HTTP 200 with { error: { code: 300 } } -> EXPIRED
    const expiredAcc: AccountContext<DeezerCredentials> = {
      ...tokenAcc,
      credentials: { mode: 'token', accessToken: 'bad-deezer-token' },
    };
    expect((await adapter.checkAuthHealth(expiredAcc)).status).toBe('EXPIRED');

    // Transient Deezer quota limit (2x code 4) auto-recovers transparently
    mock.rateLimitCount = 2;
    expect((await adapter.checkAuthHealth(tokenAcc)).status).toBe('ACTIVE');
    expect(mock.rateLimitCount).toBe(0);

    // Persistent Deezer HTTP 200 with { error: { code: 4 } } -> RATE_LIMITED
    mock.rateLimitNext = true;
    expect((await adapter.checkAuthHealth(tokenAcc)).status).toBe('RATE_LIMITED');
    mock.rateLimitNext = false;
  });

  it('supports listUserPlaylists, getPlaylistTracks (readable=false & 30s previewUrl), searchByIsrc, searchTracks (structured + plain fallback), createPlaylist, addTracks, removeTracks', async () => {
    const mock = await startMockDeezerServer();
    process.env.DEEZER_API_BASE = mock.url;

    const adapter = new DeezerAdapter();
    const tokenAcc: AccountContext<DeezerCredentials> = {
      id: 'acc-dz-crud',
      platform: 'deezer',
      displayName: 'Deezer CRUD',
      storefront: 'FR',
      authMode: 'token',
      credentials: { mode: 'token', accessToken: 'deezer-valid-token' },
    };
    const publicAcc: AccountContext<DeezerCredentials> = {
      id: 'acc-dz-pub',
      platform: 'deezer',
      displayName: 'Deezer Public',
      storefront: null,
      authMode: 'public_only',
      credentials: { mode: 'public_only' },
    };

    // Paginated user playlists in token mode, empty in public_only
    const playlists = await adapter.listUserPlaylists(tokenAcc);
    expect(playlists).toHaveLength(2);
    expect(playlists[0]?.name).toBe('French Touch Essentials');
    expect(playlists[0]?.editable).toBe(true);
    expect(playlists[1]?.name).toBe('Loved Tracks');
    expect(playlists[1]?.editable).toBe(false);
    expect(await adapter.listUserPlaylists(publicAcc)).toEqual([]);

    // Paginated playlist tracks (works even in public_only mode)
    const tracks = await adapter.getPlaylistTracks(
      publicAcc,
      'https://www.deezer.com/en/playlist/908622995',
    );
    expect(tracks).toHaveLength(2);
    expect(tracks[0]?.previewUrl).toBe('https://cdns-preview.dzcdn.net/stream/3135556-30s.mp3');
    expect(tracks[0]?.availability).toBe('AVAILABLE');
    expect(tracks[1]?.availability).toBe('UNAVAILABLE');
    expect(tracks[1]?.unavailableReason).toBe('REGION_RESTRICTED');
    expect(tracks[1]?.previewUrl).toBe('https://cdns-preview.dzcdn.net/stream/3135557-30s.mp3');

    // Free ISRC lookup + graceful miss on code 800
    const isrcMap = await adapter.searchByIsrc(publicAcc, ['gb-duw-00-00059', 'NONEXISTENT00']);
    expect(isrcMap.size).toBe(1);
    expect(isrcMap.get('GBDUW0000059')?.[0]?.trackId).toBe('3135556');

    // Structured search hit
    const structuredHits = await adapter.searchTracks(publicAcc, {
      title: 'Harder, Better',
      artists: ['Daft Punk'],
    });
    expect(structuredHits).toHaveLength(1);
    expect(structuredHits[0]?.trackId).toBe('3135556');
    expect(mock.searchQueries.at(-1)).toBe('artist:"Daft Punk" track:"Harder, Better"');

    // Plain fallback when structured returns 0 hits
    const fallbackHits = await adapter.searchTracks(publicAcc, {
      title: 'Nightcall',
      artists: ['Kavinsky Feat. Lovefoxxx'],
      rawQuery: 'Nightcall',
    });
    expect(fallbackHits).toHaveLength(1);
    expect(fallbackHits[0]?.trackId).toBe('3135558');
    expect(mock.searchQueries.slice(-2)).toEqual([
      'artist:"Kavinsky Feat. Lovefoxxx" track:"Nightcall"',
      'Nightcall',
    ]);

    // Write ops blocked in public_only mode
    await expect(adapter.addTracks(publicAcc, '908622995', ['3135558'])).rejects.toThrow(/只读/);

    // createPlaylist, addTracks, removeTracks in token mode
    const created = await adapter.createPlaylist(tokenAcc, {
      name: 'Deezer New Playlist',
    });
    expect(created.name).toBe('Deezer New Playlist');

    await adapter.addTracks(tokenAcc, created.id, ['3135556', '3135558']);
    expect(mock.addedLog.at(-1)).toEqual({
      playlistId: created.id,
      songs: ['3135556', '3135558'],
    });

    await adapter.removeTracks(tokenAcc, created.id, ['3135556']);
    expect(mock.removedLog.at(-1)).toEqual({
      playlistId: created.id,
      songs: ['3135556'],
    });
    const remaining = await adapter.getPlaylistTracks(tokenAcc, created.id);
    expect(remaining.map((t) => t.trackId)).toEqual(['3135558']);
  });
});

// =============================================================================
// 3. Qobuz Adapter Tests
// =============================================================================

describe('QobuzAdapter', () => {
  it('parses playlist IDs and maps tracks accurately', () => {
    expect(extractQobuzPlaylistId('18842001')).toBe('18842001');
    expect(extractQobuzPlaylistId('https://open.qobuz.com/playlist/18842001')).toBe('18842001');
    expect(extractQobuzPlaylistId('https://play.qobuz.com/playlist/18842001?foo=bar')).toBe(
      '18842001',
    );
    expect(extractQobuzPlaylistId('   ')).toBe('');

    const mapped = mapQobuzTrack({
      id: 50101,
      title: 'So What',
      version: '24-Bit Remaster',
      duration: 562,
      isrc: 'us-sm1-59-00113',
      streamable: true,
      performer: { name: 'Miles Davis' },
      album: {
        title: 'Kind of Blue',
        release_date_original: '1959-08-17',
        image: { large: 'https://static.qobuz.com/kind-of-blue.jpg' },
      },
    });
    expect(mapped).toMatchObject({
      platform: 'qobuz',
      trackId: '50101',
      title: 'So What (24-Bit Remaster)',
      subtitle: '24-Bit Remaster',
      artists: ['Miles Davis'],
      album: 'Kind of Blue',
      durationMs: 562_000,
      isrc: 'USSM15900113',
      coverUrl: 'https://static.qobuz.com/kind-of-blue.jpg',
      availability: 'AVAILABLE',
    });

    const dead = mapQobuzTrack({
      id: 50102,
      title: 'Taken Down Hi-Res Track',
      streamable: false,
      performer: { name: 'Bill Evans Trio' },
    });
    expect(dead?.availability).toBe('UNAVAILABLE');
    expect(dead?.unavailableReason).toBe('COPYRIGHT_REMOVED');
    expect(mapQobuzTrack(null)).toBeNull();
  });

  it('loginQobuzWithPassword sends MD5 password hash (never plaintext) and returns userAuthToken', async () => {
    const mock = await startMockQobuzServer();
    process.env.QOBUZ_API_BASE = mock.url;

    const result = await loginQobuzWithPassword(
      mock.validAppId,
      mock.validEmail,
      mock.validPasswordPlain,
    );

    expect(result.userAuthToken).toBe(mock.validToken);
    expect(result.userId).toBe('777');
    expect(result.displayName).toBe('HiResFan');

    expect(mock.loginCalls).toHaveLength(1);
    const expectedMd5 = crypto
      .createHash('md5')
      .update(mock.validPasswordPlain)
      .digest('hex');
    expect(mock.loginCalls[0]?.password).toBe(expectedMd5);
    expect(mock.loginCalls[0]?.password).not.toBe(mock.validPasswordPlain);
  });

  it('supports checkAuthHealth, listUserPlaylists, getPlaylistTracks (streamable=false), searchByIsrc, searchTracks, createPlaylist, addTracks (no_duplicate=true), removeTracks (by playlist_track_id)', async () => {
    const mock = await startMockQobuzServer();
    process.env.QOBUZ_API_BASE = mock.url;

    const adapter = new QobuzAdapter();
    const account: AccountContext<QobuzCredentials> = {
      id: 'acc-qb-1',
      platform: 'qobuz',
      displayName: 'Qobuz HiRes',
      storefront: null,
      authMode: 'token',
      credentials: {
        mode: 'token',
        appId: mock.validAppId,
        userAuthToken: mock.validToken,
      },
    };

    // checkAuthHealth: ACTIVE, EXPIRED, RATE_LIMITED
    expect((await adapter.checkAuthHealth(account)).status).toBe('ACTIVE');
    const badAcc: AccountContext<QobuzCredentials> = {
      ...account,
      credentials: { mode: 'token', appId: mock.validAppId, userAuthToken: 'wrong-token' },
    };
    expect((await adapter.checkAuthHealth(badAcc)).status).toBe('EXPIRED');
    // Transient Qobuz HTTP 429 (2x) auto-recovers transparently
    mock.rateLimitCount = 2;
    expect((await adapter.checkAuthHealth(account)).status).toBe('ACTIVE');
    expect(mock.rateLimitCount).toBe(0);

    // Persistent Qobuz HTTP 429 -> RATE_LIMITED
    mock.rateLimitNext = true;
    expect((await adapter.checkAuthHealth(account)).status).toBe('RATE_LIMITED');
    mock.rateLimitNext = false;

    // Paginated listUserPlaylists
    const playlists = await adapter.listUserPlaylists(account);
    expect(playlists).toHaveLength(2);
    expect(playlists[0]?.name).toBe('Qobuz 24-Bit Jazz');
    expect(playlists[1]?.name).toBe('Reference Acoustics');

    // Paginated getPlaylistTracks with streamable=false -> UNAVAILABLE / COPYRIGHT_REMOVED
    const tracks = await adapter.getPlaylistTracks(
      account,
      'https://open.qobuz.com/playlist/18842001',
    );
    expect(tracks).toHaveLength(2);
    expect(tracks[0]).toMatchObject({
      trackId: '50101',
      title: 'So What (24-Bit Remaster)',
      availability: 'AVAILABLE',
    });
    expect(tracks[1]).toMatchObject({
      trackId: '50102',
      title: 'Taken Down Hi-Res Track',
      availability: 'UNAVAILABLE',
      unavailableReason: 'COPYRIGHT_REMOVED',
    });

    // searchByIsrc filters out non-matching ISRCs returned by Qobuz search
    const isrcMap = await adapter.searchByIsrc(account, ['US-SM1-59-00113']);
    expect(isrcMap.size).toBe(1);
    const isrcHits = isrcMap.get('USSM15900113') ?? [];
    expect(isrcHits).toHaveLength(1);
    expect(isrcHits[0]?.trackId).toBe('50101');

    // searchTracks
    const searchHits = await adapter.searchTracks(account, {
      title: 'Blue in Green',
      artists: ['Miles Davis'],
      limit: 5,
    });
    expect(searchHits).toHaveLength(1);
    expect(searchHits[0]?.trackId).toBe('50103');

    // createPlaylist + addTracks (verifying no_duplicate=true) + removeTracks (by playlist_track_id)
    const created = await adapter.createPlaylist(account, {
      name: 'Qobuz Test Playlist',
      description: 'Hi-Res test',
      isPublic: false,
    });
    expect(created.name).toBe('Qobuz Test Playlist');

    await adapter.addTracks(account, created.id, ['50101', '50103']);
    expect(mock.addTracksCalls.at(-1)).toEqual({
      playlistId: created.id,
      trackIds: ['50101', '50103'],
      noDuplicate: 'true',
    });

    // Remove track 50101 -> must pass its playlist_track_id (NOT raw track id 50101)
    await adapter.removeTracks(account, created.id, ['50101']);
    const deleteCall = mock.deleteTracksCalls.at(-1)!;
    expect(deleteCall.playlistId).toBe(created.id);
    expect(deleteCall.playlistTrackIds).toHaveLength(1);
    expect(deleteCall.playlistTrackIds[0]).not.toBe('50101');
    expect(Number(deleteCall.playlistTrackIds[0])).toBeGreaterThan(950000);

    const remaining = await adapter.getPlaylistTracks(account, created.id);
    expect(remaining.map((t) => t.trackId)).toEqual(['50103']);
  });
});

// =============================================================================
// 4. Fastify API E2E + Share Links + Backup Redaction
// =============================================================================

describe('Phase 3.3A E2E API, Share Links & Backup Redaction', () => {
  it('detects Tidal, Deezer, and Qobuz playlist share link URLs cleanly', () => {
    expect(
      detectShareLinkPlatform(
        'https://tidal.com/browse/playlist/11111111-2222-3333-4444-555555555555',
      ),
    ).toEqual({
      platform: 'tidal',
      playlistId: '11111111-2222-3333-4444-555555555555',
    });

    expect(
      detectShareLinkPlatform(
        'https://listen.tidal.com/playlist/11111111-2222-3333-4444-555555555555',
      ),
    ).toEqual({
      platform: 'tidal',
      playlistId: '11111111-2222-3333-4444-555555555555',
    });

    expect(
      detectShareLinkPlatform('https://www.deezer.com/en/playlist/908622995'),
    ).toEqual({
      platform: 'deezer',
      playlistId: '908622995',
    });

    expect(
      detectShareLinkPlatform('https://deezer.com/playlist/908622995?utm_medium=copy'),
    ).toEqual({
      platform: 'deezer',
      playlistId: '908622995',
    });

    expect(
      detectShareLinkPlatform('https://open.qobuz.com/playlist/18842001'),
    ).toEqual({
      platform: 'qobuz',
      playlistId: '18842001',
    });

    expect(
      detectShareLinkPlatform('https://play.qobuz.com/playlist/18842001'),
    ).toEqual({
      platform: 'qobuz',
      playlistId: '18842001',
    });
  });

  it('connects Tidal (token & oauth PKCE), Deezer (token & public_only), Qobuz (token & login without storing password), preserves secrets on PATCH, and redacts secrets in backup export', async () => {
    const tidalMock = await startMockTidalServer();
    const deezerMock = await startMockDeezerServer();
    const qobuzMock = await startMockQobuzServer();

    process.env.TIDAL_API_BASE = tidalMock.apiUrl;
    process.env.TIDAL_AUTH_BASE = tidalMock.authUrl;
    process.env.DEEZER_API_BASE = deezerMock.url;
    process.env.QOBUZ_API_BASE = qobuzMock.url;

    const dataDir = createTempDataDir('tunesync-hires-e2e-');
    const bundle = await buildServer({ dataDir, enableScheduler: false });
    cleanups.push(async () => {
      await bundle.app.close();
      bundle.ctx.sqlite.close();
    });

    // 1. Tidal connect (mode: token)
    const tidalTokenRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/accounts/tidal/connect',
      payload: {
        displayName: 'Tidal Token Acc',
        mode: 'token',
        accessToken: 'tidal-valid-token',
        refreshToken: 'tidal-super-secret-refresh',
        countryCode: 'US',
      },
    });
    expect(tidalTokenRes.statusCode).toBe(201);
    const tidalTokenAcc = tidalTokenRes.json<PlatformAccountDto>();
    expect(tidalTokenAcc.platform).toBe('tidal');
    expect(tidalTokenAcc.healthStatus).toBe('ACTIVE');

    // 2. Tidal connect (mode: oauth) -> generates PKCE authUrl & callback completes auth
    const tidalOauthRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/accounts/tidal/connect',
      payload: {
        displayName: 'Tidal OAuth Acc',
        mode: 'oauth',
        clientId: 'tidal-pkce-client-id',
        countryCode: 'GB',
      },
    });
    expect(tidalOauthRes.statusCode).toBe(201);
    const tidalOauthBody = tidalOauthRes.json<{
      account: PlatformAccountDto;
      accountId: string;
      authUrl: string;
    }>();
    expect(tidalOauthBody.accountId).toBe(tidalOauthBody.account.id);
    const parsedAuthUrl = new URL(tidalOauthBody.authUrl);
    expect(parsedAuthUrl.searchParams.get('client_id')).toBe('tidal-pkce-client-id');
    expect(parsedAuthUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(parsedAuthUrl.searchParams.get('code_challenge')).toBeTruthy();
    const pkceState = parsedAuthUrl.searchParams.get('state')!;
    expect(pkceState).toBeTruthy();

    // Callback exchanges PKCE code and updates account to ACTIVE
    const callbackRes = await bundle.app.inject({
      method: 'GET',
      url: `/api/auth/tidal/callback?code=test-auth-code&state=${encodeURIComponent(pkceState)}`,
    });
    expect(callbackRes.statusCode).toBe(302);
    expect(callbackRes.headers.location).toContain('tidal_connected=1');
    expect(tidalMock.tokenExchangeRequests).toHaveLength(1);
    expect(tidalMock.tokenExchangeRequests[0]?.code).toBe('test-auth-code');
    expect(tidalMock.tokenExchangeRequests[0]?.code_verifier).toBeTruthy();

    // 3. Deezer connect (token + public_only)
    const deezerTokenRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/accounts/deezer/connect',
      payload: {
        displayName: 'Deezer Token Acc',
        mode: 'token',
        accessToken: 'deezer-valid-token',
      },
    });
    expect(deezerTokenRes.statusCode).toBe(201);
    const deezerTokenAcc = deezerTokenRes.json<PlatformAccountDto>();
    expect(deezerTokenAcc.healthStatus).toBe('ACTIVE');

    const deezerPublicRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/accounts/deezer/connect',
      payload: {
        displayName: 'Deezer Public Acc',
        mode: 'public_only',
      },
    });
    expect(deezerPublicRes.statusCode).toBe(201);
    const deezerPublicAcc = deezerPublicRes.json<PlatformAccountDto>();
    expect(deezerPublicAcc.healthStatus).toBe('ACTIVE');
    expect(deezerPublicAcc.authMode).toBe('public_only');

    // 4. Qobuz connect (token + login verifying plaintext password is NOT persisted in DB)
    const qobuzTokenRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/accounts/qobuz/connect',
      payload: {
        displayName: 'Qobuz Token Acc',
        mode: 'token',
        appId: qobuzMock.validAppId,
        userAuthToken: qobuzMock.validToken,
      },
    });
    expect(qobuzTokenRes.statusCode).toBe(201);
    const qobuzTokenAcc = qobuzTokenRes.json<PlatformAccountDto>();
    expect(qobuzTokenAcc.healthStatus).toBe('ACTIVE');

    const qobuzLoginRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/accounts/qobuz/connect',
      payload: {
        displayName: 'Qobuz Login Acc',
        mode: 'login',
        appId: qobuzMock.validAppId,
        email: qobuzMock.validEmail,
        password: qobuzMock.validPasswordPlain,
      },
    });
    expect(qobuzLoginRes.statusCode).toBe(201);
    const qobuzLoginAcc = qobuzLoginRes.json<PlatformAccountDto>();
    expect(qobuzLoginAcc.healthStatus).toBe('ACTIVE');

    // Inspect encrypted credentials stored in SQLite for Qobuz login account
    const qobuzRow = bundle.ctx.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.id, qobuzLoginAcc.id))
      .get()!;
    const storedQobuzCreds = decryptJson<Record<string, unknown>>(
      qobuzRow.credentialsEncrypted,
      dataDir,
    );
    expect(storedQobuzCreds.appId).toBe(qobuzMock.validAppId);
    expect(storedQobuzCreds.userAuthToken).toBe(qobuzMock.validToken);
    expect(storedQobuzCreds).not.toHaveProperty('password');
    expect(JSON.stringify(storedQobuzCreds)).not.toContain(qobuzMock.validPasswordPlain);

    // 5. PATCH /api/accounts/:id preserves secrets when omitted
    const patchTidal = await bundle.app.inject({
      method: 'PATCH',
      url: `/api/accounts/${tidalTokenAcc.id}`,
      payload: {
        displayName: 'Tidal Renamed Without Secret',
        countryCode: 'US',
      },
    });
    expect(patchTidal.statusCode).toBe(200);
    expect(patchTidal.json<PlatformAccountDto>().displayName).toBe('Tidal Renamed Without Secret');
    expect(patchTidal.json<PlatformAccountDto>().healthStatus).toBe('ACTIVE');

    const patchDeezer = await bundle.app.inject({
      method: 'PATCH',
      url: `/api/accounts/${deezerTokenAcc.id}`,
      payload: {
        displayName: 'Deezer Renamed Without Secret',
      },
    });
    expect(patchDeezer.statusCode).toBe(200);
    expect(patchDeezer.json<PlatformAccountDto>().healthStatus).toBe('ACTIVE');

    const patchQobuz = await bundle.app.inject({
      method: 'PATCH',
      url: `/api/accounts/${qobuzTokenAcc.id}`,
      payload: {
        displayName: 'Qobuz Renamed Without Secret',
      },
    });
    expect(patchQobuz.statusCode).toBe(200);
    expect(patchQobuz.json<PlatformAccountDto>().healthStatus).toBe('ACTIVE');

    // 6. exportBackupData({ includeCredentials: false }) redacts all secrets
    const redactedBackup: TunesyncBackupPayload = exportBackupData(
      bundle.ctx,
      bundle.syncService,
      { includeCredentials: false },
    );

    const tidalExport = redactedBackup.accounts.find((a) => a.id === tidalTokenAcc.id)!;
    const tidalOauthExport = redactedBackup.accounts.find((a) => a.id === tidalOauthBody.accountId)!;
    const deezerExport = redactedBackup.accounts.find((a) => a.id === deezerTokenAcc.id)!;
    const deezerPubExport = redactedBackup.accounts.find((a) => a.id === deezerPublicAcc.id)!;
    const qobuzExport = redactedBackup.accounts.find((a) => a.id === qobuzLoginAcc.id)!;

    expect(tidalExport.hasCredentials).toBe(false);
    expect(tidalExport.credentials).not.toHaveProperty('accessToken');
    expect(tidalExport.credentials).not.toHaveProperty('refreshToken');

    expect(tidalOauthExport.hasCredentials).toBe(false);
    expect(tidalOauthExport.credentials).not.toHaveProperty('accessToken');
    expect(tidalOauthExport.credentials).not.toHaveProperty('refreshToken');

    expect(deezerExport.hasCredentials).toBe(false);
    expect(deezerExport.credentials).not.toHaveProperty('accessToken');

    expect(deezerPubExport.hasCredentials).toBe(true);
    expect(deezerPubExport.credentials?.mode).toBe('public_only');

    expect(qobuzExport.hasCredentials).toBe(false);
    expect(qobuzExport.credentials?.appId).toBe(qobuzMock.validAppId);
    expect(qobuzExport.credentials).not.toHaveProperty('userAuthToken');
    expect(qobuzExport.credentials).not.toHaveProperty('password');

    const redactedSerialized = JSON.stringify(redactedBackup);
    expect(redactedSerialized).not.toContain('tidal-valid-token');
    expect(redactedSerialized).not.toContain('tidal-super-secret-refresh');
    expect(redactedSerialized).not.toContain('tidal-pkce-access-token');
    expect(redactedSerialized).not.toContain('tidal-pkce-refresh-token');
    expect(redactedSerialized).not.toContain('deezer-valid-token');
    expect(redactedSerialized).not.toContain(qobuzMock.validToken);
    expect(redactedSerialized).not.toContain(qobuzMock.validPasswordPlain);

    // Full backup retains tokens (still never plaintext Qobuz password!)
    const fullBackup = exportBackupData(bundle.ctx, bundle.syncService, {
      includeCredentials: true,
    });
    expect(fullBackup.accounts.find((a) => a.id === tidalTokenAcc.id)?.credentials?.accessToken).toBe(
      'tidal-valid-token',
    );
    expect(fullBackup.accounts.find((a) => a.id === tidalTokenAcc.id)?.credentials?.refreshToken).toBe(
      'tidal-super-secret-refresh',
    );
    expect(fullBackup.accounts.find((a) => a.id === deezerTokenAcc.id)?.credentials?.accessToken).toBe(
      'deezer-valid-token',
    );
    expect(fullBackup.accounts.find((a) => a.id === qobuzLoginAcc.id)?.credentials?.userAuthToken).toBe(
      qobuzMock.validToken,
    );
    expect(JSON.stringify(fullBackup)).not.toContain(qobuzMock.validPasswordPlain);
  });

  it('supports Deezer ARL Cookie gateway mode (auth, playlist read/create/add/remove, token refresh retry, and backup redaction)', async () => {
    expect(extractDeezerArl('foo=bar; arl=my_super_secret_arl_value; sid=123')).toBe(
      'my_super_secret_arl_value',
    );
    expect(extractDeezerArl('  raw_arl_token_123  ')).toBe('raw_arl_token_123');

    const validArl = 'arl_valid_hex_token_9876543210';
    let tokenVersion = 1;
    let forceStaleOnce = true;
    const addedSongs: Array<{ playlistId: string; songs: unknown }> = [];
    const deletedSongs: Array<{ playlistId: string; songs: unknown }> = [];

    const gwServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const method = url.searchParams.get('method') || '';
      const apiToken = url.searchParams.get('api_token') || '';
      const cookie = req.headers.cookie || '';
      const bodyStr = await readRequestBody(req);
      const body = bodyStr ? (JSON.parse(bodyStr) as Record<string, unknown>) : {};

      const sendJson = (payload: unknown, extraHeaders?: Record<string, string | string[]>) => {
        res.writeHead(200, { 'Content-Type': 'application/json', ...extraHeaders });
        res.end(JSON.stringify(payload));
      };

      if (method === 'deezer.getUserData') {
        if (!cookie.includes(`arl=${validArl}`)) {
          sendJson({ error: [], results: { USER: { USER_ID: 0 }, checkForm: '' } });
          return;
        }
        const csrf = `csrf-token-v${tokenVersion++}`;
        sendJson(
          {
            error: [],
            results: {
              USER: { USER_ID: 778899, BLOG_NAME: 'DeezerArlListener' },
              COUNTRY: 'FR',
              checkForm: csrf,
            },
          },
          { 'Set-Cookie': ['sid=mock_sid_abc123; Path=/; HttpOnly'] },
        );
        return;
      }

      if (!cookie.includes('sid=mock_sid_abc123') || !cookie.includes(`arl=${validArl}`)) {
        sendJson({ error: { VALID_TOKEN_REQUIRED: 'Invalid session' }, results: {} });
        return;
      }

      if (method === 'deezer.pageProfile') {
        sendJson({
          error: [],
          results: {
            TAB: {
              playlists: {
                data: [
                  {
                    PLAYLIST_ID: '55001',
                    TITLE: 'Private Vinyl Mix',
                    NB_SONG: 2,
                    STATUS: 1,
                    PARENT_USERNAME: 'DeezerArlListener',
                    IS_LOVED_TRACK: false,
                  },
                ],
              },
            },
          },
        });
        return;
      }

      if (method === 'deezer.pagePlaylist') {
        if (forceStaleOnce && apiToken === 'csrf-token-v1') {
          forceStaleOnce = false;
          sendJson({ error: { VALID_TOKEN_REQUIRED: 'Invalid CSRF token' }, results: {} });
          return;
        }
        sendJson({
          error: [],
          results: {
            SONGS: {
              total: 2,
              data: [
                {
                  SNG_ID: '1001',
                  SNG_TITLE: 'Instant Crush',
                  ART_NAME: 'Daft Punk',
                  ALB_TITLE: 'Random Access Memories',
                  DURATION: '337',
                  ISRC: 'USQX91300105',
                  READABLE: true,
                },
                {
                  SNG_ID: '1002',
                  SNG_TITLE: 'Blocked Track',
                  ART_NAME: 'Test Artist',
                  DURATION: '200',
                  READABLE: false,
                },
              ],
            },
          },
        });
        return;
      }

      if (method === 'playlist.create') {
        sendJson({ error: [], results: '99001' });
        return;
      }

      if (method === 'playlist.addSongs') {
        addedSongs.push({ playlistId: String(body.playlist_id), songs: body.songs });
        sendJson({ error: [], results: true });
        return;
      }

      if (method === 'playlist.deleteSongs') {
        deletedSongs.push({ playlistId: String(body.playlist_id), songs: body.songs });
        sendJson({ error: [], results: true });
        return;
      }

      sendJson({ error: { UNKNOWN_METHOD: method }, results: {} });
    });

    const gwBase = await listenLocalServer(gwServer);
    process.env.DEEZER_GW_BASE = `${gwBase}/ajax/gw-light.php`;

    const adapter = new DeezerAdapter();
    const ctx: AccountContext<DeezerCredentials> = {
      id: 'dz-arl-1',
      platform: 'deezer',
      displayName: 'Deezer ARL',
      storefront: null,
      authMode: 'arl',
      credentials: { mode: 'arl', arl: `arl=${validArl}` },
    };

    const health = await adapter.checkAuthHealth(ctx);
    expect(health.status).toBe('ACTIVE');
    expect(health.storefront).toBe('FR');
    expect(health.message).toContain('DeezerArlListener');

    const playlists = await adapter.listUserPlaylists(ctx);
    expect(playlists).toHaveLength(1);
    expect(playlists[0]!.id).toBe('55001');
    expect(playlists[0]!.isPublic).toBe(false);

    // Triggers VALID_TOKEN_REQUIRED once and transparently refreshes CSRF token!
    const tracks = await adapter.getPlaylistTracks(ctx, '55001');
    expect(tracks).toHaveLength(2);
    expect(tracks[0]!.title).toBe('Instant Crush');
    expect(tracks[0]!.isrc).toBe('USQX91300105');
    expect(tracks[1]!.availability).toBe('UNAVAILABLE');

    const created = await adapter.createPlaylist(ctx, {
      name: 'ARL New List',
      isPublic: false,
      initialTrackIds: ['1001'],
    });
    expect(created.id).toBe('99001');
    expect(addedSongs).toEqual([{ playlistId: '99001', songs: [['1001', 0]] }]);

    await adapter.removeTracks(ctx, '99001', ['1001']);
    expect(deletedSongs).toEqual([{ playlistId: '99001', songs: [['1001', 0]] }]);

    // Fastify E2E + Backup redaction for arl
    const dataDir = createTempDataDir('tunesync-dz-arl-');
    const bundle = await buildServer({ dataDir, enableScheduler: false });
    cleanups.push(async () => {
      await bundle.app.close();
    });

    const connectRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/accounts/deezer/connect',
      payload: {
        displayName: 'My Deezer ARL',
        mode: 'arl',
        arl: validArl,
      },
    });
    expect(connectRes.statusCode).toBe(201);
    const acc = connectRes.json<PlatformAccountDto>();
    expect(acc.authMode).toBe('arl');
    expect(acc.healthStatus).toBe('ACTIVE');

    const redacted = exportBackupData(bundle.ctx, bundle.syncService, {
      includeCredentials: false,
    });
    const expAcc = redacted.accounts.find((a) => a.id === acc.id)!;
    expect(expAcc.hasCredentials).toBe(false);
    expect(expAcc.credentials).not.toHaveProperty('arl');
    expect(JSON.stringify(redacted)).not.toContain(validArl);
  });

  it('restricts upfront batch ISRC prefetch to true batch platforms and skips redundant ISRC retries on prefetched misses', async () => {
    expect(supportsTrueBatchIsrc('apple_music')).toBe(true);
    expect(supportsTrueBatchIsrc('tidal')).toBe(true);

    expect(supportsTrueBatchIsrc('deezer')).toBe(false);
    expect(supportsTrueBatchIsrc('qobuz')).toBe(false);
    expect(supportsTrueBatchIsrc('spotify')).toBe(false);
    expect(supportsTrueBatchIsrc('qqmusic')).toBe(false);
    expect(supportsTrueBatchIsrc('netease')).toBe(false);
    expect(supportsTrueBatchIsrc('youtube_music')).toBe(false);
    expect(supportsTrueBatchIsrc('youtube')).toBe(false);
    expect(supportsTrueBatchIsrc('bilibili')).toBe(false);
    expect(supportsTrueBatchIsrc('navidrome')).toBe(false);
    expect(supportsTrueBatchIsrc('jellyfin')).toBe(false);
    expect(supportsTrueBatchIsrc('plex')).toBe(false);

    let isrcCalls = 0;
    const fakeAdapter = {
      platform: 'tidal' as const,
      checkAuthHealth: async () => ({ status: 'ACTIVE' as const, message: 'ok' }),
      listUserPlaylists: async () => [],
      getPlaylistTracks: async () => [],
      getPlaylistFingerprint: async () => null,
      searchByIsrc: async () => {
        isrcCalls++;
        return new Map();
      },
      searchTracks: async () => [],
      addTracks: async () => {},
    };
    const fakeAccount = {
      id: 'acc-tidal-pref',
      platform: 'tidal' as const,
      displayName: 'Tidal Prefetch Test',
      storefront: 'US',
      authMode: 'token',
      credentials: { mode: 'token' as const, accessToken: 'tok' },
    };

    await matchTrackAcrossPlatforms({
      sourceTrack: {
        platform: 'qqmusic',
        trackId: 'qq-1',
        title: 'Some Rare Song',
        artists: ['Rare Artist'],
        isrc: 'CNTEST9900001',
        durationMs: 210_000,
      },
      targetAdapter: fakeAdapter,
      targetAccount: fakeAccount,
      policy: 'PREFER_STUDIO',
      aiSettings: {
        mode: 'disabled',
        model: 'qwen2.5:7b',
        baseUrl: 'http://127.0.0.1:11434',
        apiKey: '',
      },
      prefetchedIsrcMap: new Map([['CNTEST9900001', []]]),
    });

    expect(isrcCalls).toBe(0);
  });
});
