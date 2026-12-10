import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { eq } from 'drizzle-orm';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type {
  CanonicalTrack,
  InsightsOverviewDto,
  LibraryAuditRemoveResultDto,
  LibraryAuditResponseDto,
  LibraryFiltersDto,
  LibraryListResponseDto,
  TrackLyricsDto,
  TrackPreviewResolveDto,
} from '@tunesync/shared';
import {
  AdapterRegistry,
  type AccountContext,
  type MusicPlatformAdapter,
  type PlatformCredentials,
} from './adapters/index.js';
import { buildServer, type ServerBundle } from './app.js';
import { analyzeTrackBucketForAudit } from './core/library-audit.js';
import { parseLrcLyrics } from './core/lyrics.js';
import {
  deadTrackFindings,
  platformAccounts,
  syncRules,
  syncRuns,
  syncTrackMappings,
  trackCatalogCache,
} from './db/index.js';

// =============================================================================
// Shared Cleanup, Env Isolation & Local Mock HTTP Server Helpers
// =============================================================================

const ORIGINAL_ENV = {
  LRCLIB_API_BASE: process.env.LRCLIB_API_BASE,
  NETEASE_LYRIC_BASE: process.env.NETEASE_LYRIC_BASE,
  QQ_LYRIC_BASE: process.env.QQ_LYRIC_BASE,
  DEEZER_API_BASE: process.env.DEEZER_API_BASE,
  ITUNES_API_BASE: process.env.ITUNES_API_BASE,
};

function restoreEnv(): void {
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
  restoreEnv();
});

afterAll(() => {
  restoreEnv();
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

async function createTestServer(prefix: string): Promise<ServerBundle> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanups.push(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const bundle = await buildServer({
    dataDir: dir,
    dbFileName: 'test.db',
    enableScheduler: false,
  });
  cleanups.push(async () => {
    await bundle.app.close();
  });
  return bundle;
}

function localTimestampDaysAgo(daysAgo: number): number {
  const now = new Date();
  if (daysAgo === 0) {
    return new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      now.getHours(),
      now.getMinutes(),
      0,
      0,
    ).getTime();
  }
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() - daysAgo,
    12,
    0,
    0,
    0,
  ).getTime();
}

// =============================================================================
// 1. LRC Parser & Multi-Source Lyrics Tests
// =============================================================================

describe('Phase 4.1: LRC Parser & Multi-Source Lyrics API', () => {
  it('parseLrcLyrics handles standard timestamps, multi-timestamp lines, metadata stripping, sorting, and bilingual alignment', () => {
    const syncedLrc = [
      '[ti:Night Drive]',
      '[ar:City Lights]',
      '[al:Midnight Sessions]',
      '[by:TunesyncTest]',
      '[offset:0]',
      '[00:30.500]Late line out of order',
      '[00:10.00][00:45.25]Repeated chorus hook',
      '[00:05.12]Opening verse line',
      '[00:15.00]   ',
      'Untimed stray comment',
    ].join('\n');

    const translatedLrc = [
      '[by:Translator]',
      '[00:05.30]开场主歌歌词',
      '[00:10.10][00:45.50]重复副歌旋律',
      '[00:30.60]//',
      '[01:20.00]Unmatched far translation',
    ].join('\n');

    const lines = parseLrcLyrics(syncedLrc, translatedLrc);

    expect(lines).toEqual([
      {
        timeMs: 5_120,
        text: 'Opening verse line',
        translation: '开场主歌歌词',
      },
      {
        timeMs: 10_000,
        text: 'Repeated chorus hook',
        translation: '重复副歌旋律',
      },
      {
        timeMs: 30_500,
        text: 'Late line out of order',
      },
      {
        timeMs: 45_250,
        text: 'Repeated chorus hook',
        translation: '重复副歌旋律',
      },
    ]);

    expect(parseLrcLyrics('')).toEqual([]);
  });

  it('GET /api/library/lyrics fetches from LRCLIB, caches in SQLite lyrics_cache, and supports refresh=true', async () => {
    let lrclibHits = 0;
    let neteaseHits = 0;

    const lrclibServer = http.createServer((req, res) => {
      lrclibHits += 1;
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const trackName = url.searchParams.get('track_name');
      res.setHeader('Content-Type', 'application/json');

      if (url.pathname === '/api/get' && trackName === 'Starlight Echo') {
        res.end(
          JSON.stringify({
            id: 101,
            trackName: 'Starlight Echo',
            artistName: 'Nova Band',
            duration: 215,
            instrumental: false,
            syncedLyrics:
              '[00:04.20]Hold on to the starlight\n[00:12.80]Echoes in the midnight sky',
            plainLyrics: 'Hold on to the starlight\nEchoes in the midnight sky',
          }),
        );
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'Not found' }));
    });

    const neteaseServer = http.createServer((_req, res) => {
      neteaseHits += 1;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ result: { songs: [] } }));
    });

    process.env.LRCLIB_API_BASE = await listenLocalServer(lrclibServer);
    process.env.NETEASE_LYRIC_BASE = await listenLocalServer(neteaseServer);

    const { app } = await createTestServer('tunesync-phase4-lyrics-cache-');

    // First call: live fetch from mock LRCLIB
    const firstRes = await app.inject({
      method: 'GET',
      url: '/api/library/lyrics?title=Starlight%20Echo&artist=Nova%20Band&durationMs=215000',
    });
    expect(firstRes.statusCode).toBe(200);
    const firstBody = firstRes.json<TrackLyricsDto>();
    expect(firstBody.found).toBe(true);
    expect(firstBody.synced).toBe(true);
    expect(firstBody.source).toBe('LRCLIB');
    expect(firstBody.cached).toBe(false);
    expect(firstBody.lines).toHaveLength(2);
    expect(firstBody.lines[0]).toEqual({
      timeMs: 4_200,
      text: 'Hold on to the starlight',
    });
    expect(lrclibHits).toBe(1);
    expect(neteaseHits).toBe(0);

    // Second call: served from SQLite lyrics_cache, mock hit count unchanged
    const secondRes = await app.inject({
      method: 'GET',
      url: '/api/library/lyrics?title=Starlight%20Echo&artist=Nova%20Band&durationMs=215000',
    });
    expect(secondRes.statusCode).toBe(200);
    const secondBody = secondRes.json<TrackLyricsDto>();
    expect(secondBody.found).toBe(true);
    expect(secondBody.synced).toBe(true);
    expect(secondBody.source).toBe('LRCLIB');
    expect(secondBody.cached).toBe(true);
    expect(secondBody.lines).toHaveLength(2);
    expect(lrclibHits).toBe(1);

    // Third call with refresh=true: bypasses cache and hits mock LRCLIB again
    const refreshRes = await app.inject({
      method: 'GET',
      url: '/api/library/lyrics?title=Starlight%20Echo&artist=Nova%20Band&durationMs=215000&refresh=true',
    });
    expect(refreshRes.statusCode).toBe(200);
    const refreshBody = refreshRes.json<TrackLyricsDto>();
    expect(refreshBody.found).toBe(true);
    expect(refreshBody.source).toBe('LRCLIB');
    expect(refreshBody.cached).toBe(false);
    expect(lrclibHits).toBe(2);
  });

  it('GET /api/library/lyrics falls back to NetEase with bilingual tlyric translation and handles instrumental & missing tracks', async () => {
    const lrclibServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const trackName = url.searchParams.get('track_name');
      res.setHeader('Content-Type', 'application/json');

      if (url.pathname === '/api/get' && trackName === 'Quiet Piano Suite') {
        res.end(
          JSON.stringify({
            id: 202,
            trackName: 'Quiet Piano Suite',
            artistName: 'Ambient Solo',
            duration: 180,
            instrumental: true,
            syncedLyrics: null,
            plainLyrics: null,
          }),
        );
        return;
      }

      if (url.pathname === '/api/search') {
        res.end(JSON.stringify([]));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'Not found' }));
    });

    const neteaseServer = http.createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');

      if (url.pathname === '/api/search/get/web') {
        const keyword = url.searchParams.get('s') ?? '';
        if (keyword.includes('Yoru ni Kakeru')) {
          res.end(
            JSON.stringify({
              result: {
                songs: [
                  {
                    id: 1407551413,
                    name: 'Yoru ni Kakeru',
                    duration: 261000,
                    artists: [{ name: 'YOASOBI' }],
                  },
                ],
              },
            }),
          );
          return;
        }
        res.end(JSON.stringify({ result: { songs: [] } }));
        return;
      }

      if (url.pathname === '/api/song/lyric') {
        const id = url.searchParams.get('id');
        if (id === '1407551413') {
          res.end(
            JSON.stringify({
              lrc: {
                lyric:
                  '[00:01.00]沈むように溶けてゆくように\n[00:08.50]二人だけの空が広がる夜に',
              },
              tlyric: {
                lyric:
                  '[00:01.20]仿佛沉沦般仿佛融化般\n[00:08.60]在只属于两人的夜空展开之时',
              },
            }),
          );
          return;
        }
        res.end(JSON.stringify({ uncollected: true }));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({}));
    });

    process.env.LRCLIB_API_BASE = await listenLocalServer(lrclibServer);
    process.env.NETEASE_LYRIC_BASE = await listenLocalServer(neteaseServer);

    const { app } = await createTestServer('tunesync-phase4-lyrics-fallback-');

    // 1) NetEase fallback with bilingual tlyric translation
    const neteaseRes = await app.inject({
      method: 'GET',
      url: '/api/library/lyrics?title=Yoru%20ni%20Kakeru&artist=YOASOBI&durationMs=261000',
    });
    expect(neteaseRes.statusCode).toBe(200);
    const neteaseBody = neteaseRes.json<TrackLyricsDto>();
    expect(neteaseBody.found).toBe(true);
    expect(neteaseBody.source).toBe('NETEASE');
    expect(neteaseBody.synced).toBe(true);
    expect(neteaseBody.cached).toBe(false);
    expect(neteaseBody.lines).toHaveLength(2);
    expect(neteaseBody.lines[0]).toEqual({
      timeMs: 1_000,
      text: '沈むように溶けてゆくように',
      translation: '仿佛沉沦般仿佛融化般',
    });
    expect(neteaseBody.lines[1]?.translation).toBe('在只属于两人的夜空展开之时');

    // 2) Instrumental track
    const instRes = await app.inject({
      method: 'GET',
      url: '/api/library/lyrics?title=Quiet%20Piano%20Suite&artist=Ambient%20Solo&durationMs=180000',
    });
    expect(instRes.statusCode).toBe(200);
    const instBody = instRes.json<TrackLyricsDto>();
    expect(instBody.found).toBe(true);
    expect(instBody.instrumental).toBe(true);
    expect(instBody.source).toBe('LRCLIB');
    expect(instBody.lines).toEqual([]);

    // 3) Missing track across all providers
    const missingRes = await app.inject({
      method: 'GET',
      url: '/api/library/lyrics?title=Nonexistent%20Mystery%20Track&artist=Nobody',
    });
    expect(missingRes.statusCode).toBe(200);
    const missingBody = missingRes.json<TrackLyricsDto>();
    expect(missingBody.found).toBe(false);
    expect(missingBody.source).toBe('NONE');
    expect(missingBody.synced).toBe(false);
    expect(missingBody.lines).toEqual([]);

    // Validation check: missing required title
    const invalidRes = await app.inject({
      method: 'GET',
      url: '/api/library/lyrics',
    });
    expect(invalidRes.statusCode).toBe(400);
  });
});

// =============================================================================
// 2. My Library Query, Filters & Audio Preview Tests
// =============================================================================

describe('Phase 4.1: My Library Query, Filters & Preview API', () => {
  async function seedLibraryData(bundle: ServerBundle): Promise<void> {
    const { db } = bundle.ctx;
    const now = Date.now();

    db.insert(platformAccounts)
      .values([
        {
          id: 'acc-ne',
          platform: 'netease',
          displayName: 'NetEase Main',
          authMode: 'cookie',
          credentialsEncrypted: 'enc',
          healthStatus: 'ACTIVE',
          createdAt: now - 10_000,
        },
        {
          id: 'acc-sp',
          platform: 'spotify',
          displayName: 'Spotify Main',
          authMode: 'oauth',
          credentialsEncrypted: 'enc',
          healthStatus: 'ACTIVE',
          createdAt: now - 9_000,
        },
        {
          id: 'acc-qq',
          platform: 'qqmusic',
          displayName: 'QQ Main',
          authMode: 'cookie',
          credentialsEncrypted: 'enc',
          healthStatus: 'ACTIVE',
          createdAt: now - 8_000,
        },
      ])
      .run();

    db.insert(syncRules)
      .values([
        {
          id: 'rule-ne-sp',
          name: 'NetEase to Spotify Favorites',
          sourceAccountId: 'acc-ne',
          sourcePlaylistId: 'pl-ne-1',
          sourcePlaylistName: 'My NetEase Likes',
          targetAccountId: 'acc-sp',
          targetPlaylistId: 'pl-sp-1',
          targetPlaylistName: 'Spotify Mirror',
          syncMode: 'APPEND_ONLY',
          versionPolicy: 'PREFER_STUDIO',
          enabled: true,
          createdAt: now - 7_000,
        },
        {
          id: 'rule-qq-sp',
          name: 'QQ to Spotify Roadtrip',
          sourceAccountId: 'acc-qq',
          sourcePlaylistId: 'pl-qq-1',
          sourcePlaylistName: 'QQ Roadtrip',
          targetAccountId: 'acc-sp',
          targetPlaylistId: 'pl-sp-2',
          targetPlaylistName: 'Spotify Roadtrip',
          syncMode: 'APPEND_ONLY',
          versionPolicy: 'PREFER_STUDIO',
          enabled: true,
          createdAt: now - 6_000,
        },
      ])
      .run();

    db.insert(trackCatalogCache)
      .values([
        {
          cacheKey: 'netease:1001',
          platform: 'netease',
          trackId: '1001',
          title: 'Alpha Horizon',
          artistsJson: JSON.stringify(['Aurora Band']),
          album: 'First Light',
          releaseDate: '2024-03-01',
          durationMs: 240_000,
          isrc: 'USAAA2400001',
          previewUrl: 'https://cdn.example.com/cached-alpha.mp3',
          coverUrl: 'https://cdn.example.com/cover-alpha.jpg',
          versionType: 'STUDIO',
          classifierSource: 'RULE',
          versionConfidence: 0.95,
          updatedAt: now - 1_000,
        },
        {
          cacheKey: 'netease:1002',
          platform: 'netease',
          trackId: '1002',
          title: 'Bravo Concert (Live)',
          artistsJson: JSON.stringify(['Beta Quartet']),
          album: 'Tokyo Dome Live',
          releaseDate: '2023-11-12',
          durationMs: 310_000,
          isrc: 'JPBBB2300002',
          previewUrl: null,
          coverUrl: null,
          versionType: 'LIVE',
          classifierSource: 'RULE',
          versionConfidence: 0.92,
          updatedAt: now - 2_000,
        },
        {
          cacheKey: 'spotify:sp-2001',
          platform: 'spotify',
          trackId: 'sp-2001',
          title: 'Alpha Horizon',
          artistsJson: JSON.stringify(['Aurora Band']),
          album: 'First Light',
          releaseDate: '2024-03-01',
          durationMs: 241_000,
          isrc: 'USAAA2400001',
          previewUrl: null,
          coverUrl: 'https://cdn.example.com/cover-sp-alpha.jpg',
          versionType: 'STUDIO',
          classifierSource: 'RULE',
          versionConfidence: 0.96,
          updatedAt: now - 3_000,
        },
        {
          cacheKey: 'qqmusic:qq-3001',
          platform: 'qqmusic',
          trackId: 'qq-3001',
          title: 'Charlie Club Remix',
          artistsJson: JSON.stringify(['Charlie DJ', 'Aurora Band']),
          album: 'Night Mixes',
          releaseDate: '2025-01-15',
          durationMs: 185_000,
          isrc: 'CNCCC2500003',
          previewUrl: null,
          coverUrl: null,
          versionType: 'REMIX',
          classifierSource: 'RULE',
          versionConfidence: 0.9,
          updatedAt: now - 4_000,
        },
      ])
      .run();

    db.insert(syncTrackMappings)
      .values([
        {
          id: 'map-1',
          ruleId: 'rule-ne-sp',
          sourceTrackKey: 'netease:1001',
          targetTrackKey: 'spotify:sp-2001',
          direction: 'FORWARD',
          status: 'SYNCED',
          matchScore: 0.99,
          lastSyncedAt: now - 1_000,
        },
        {
          id: 'map-2',
          ruleId: 'rule-ne-sp',
          sourceTrackKey: 'netease:1002',
          targetTrackKey: null,
          direction: 'FORWARD',
          status: 'NOT_FOUND',
          matchScore: 0,
          lastSyncedAt: now - 2_000,
        },
        {
          id: 'map-3',
          ruleId: 'rule-qq-sp',
          sourceTrackKey: 'qqmusic:qq-3001',
          targetTrackKey: null,
          direction: 'FORWARD',
          status: 'DEGRADED',
          matchScore: 0.72,
          lastSyncedAt: now - 3_000,
        },
      ])
      .run();

    db.insert(deadTrackFindings)
      .values([
        {
          id: 'dead-open-1',
          accountId: 'acc-ne',
          platform: 'netease',
          playlistId: 'pl-ne-1',
          playlistName: 'My NetEase Likes',
          trackId: '1002',
          trackJson: JSON.stringify({ title: 'Bravo Concert (Live)' }),
          reason: 'NO_COPYRIGHT',
          status: 'OPEN',
          firstDetectedAt: now - 5_000,
          lastDetectedAt: now - 1_000,
        },
        {
          id: 'dead-resolved-1',
          accountId: 'acc-qq',
          platform: 'qqmusic',
          playlistId: 'pl-qq-1',
          playlistName: 'QQ Roadtrip',
          trackId: 'qq-3001',
          trackJson: JSON.stringify({ title: 'Charlie Club Remix' }),
          reason: 'UNAVAILABLE',
          status: 'RESOLVED',
          firstDetectedAt: now - 8_000,
          lastDetectedAt: now - 4_000,
          resolvedAt: now - 2_000,
        },
      ])
      .run();
  }

  it('GET /api/library/filters returns accurate platform, account, rule, and version counts', async () => {
    const bundle = await createTestServer('tunesync-phase4-lib-filters-');
    await seedLibraryData(bundle);

    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/filters',
    });
    expect(res.statusCode).toBe(200);
    const filters = res.json<LibraryFiltersDto>();

    expect(filters.totalTracks).toBe(3);
    expect(filters.platforms).toEqual(
      expect.arrayContaining([
        { platform: 'netease', count: 2 },
        { platform: 'spotify', count: 2 },
        { platform: 'qqmusic', count: 1 },
      ]),
    );
    expect(filters.versions).toEqual(
      expect.arrayContaining([
        { versionType: 'STUDIO', count: 1 },
        { versionType: 'LIVE', count: 1 },
        { versionType: 'REMIX', count: 1 },
      ]),
    );

    const accCounts = Object.fromEntries(filters.accounts.map((a) => [a.id, a.trackCount]));
    expect(accCounts).toEqual({
      'acc-ne': 2, // merged netease:1001+spotify:sp-2001, netease:1002
      'acc-sp': 3, // all 3 canonical tracks belong to rules targeting acc-sp
      'acc-qq': 1, // qqmusic:qq-3001
    });

    const ruleCounts = Object.fromEntries(filters.rules.map((r) => [r.id, r.trackCount]));
    expect(ruleCounts).toEqual({
      'rule-ne-sp': 2, // merged Alpha Horizon + Bravo Concert
      'rule-qq-sp': 1, // Charlie Club Remix
    });
  });

  it('GET /api/library/tracks deduplicates cross-platform copies, groups alternate versions, and supports all filters/sorting/pagination', async () => {
    const bundle = await createTestServer('tunesync-phase4-lib-tracks-');
    await seedLibraryData(bundle);

    // Add a synced alternate Live version of Alpha Horizon, plus NEEDS_REVIEW, IGNORED, and unreferenced tracks
    bundle.ctx.db
      .insert(platformAccounts)
      .values({
        id: 'acc-am',
        platform: 'apple_music',
        displayName: 'Apple Music Main',
        authMode: 'web_token',
        credentialsEncrypted: 'enc',
        healthStatus: 'ACTIVE',
        createdAt: Date.now() - 8_000,
      })
      .run();
    bundle.ctx.db
      .insert(syncRules)
      .values({
        id: 'rule-ne-am',
        name: 'NetEase to Apple Music',
        sourceAccountId: 'acc-ne',
        sourcePlaylistId: 'pl-ne-1',
        sourcePlaylistName: 'My NetEase Likes',
        targetAccountId: 'acc-am',
        targetPlaylistId: 'pl-am-1',
        targetPlaylistName: 'Apple Mirror',
        syncMode: 'APPEND_ONLY',
        versionPolicy: 'PREFER_STUDIO',
        enabled: true,
        createdAt: Date.now() - 7_000,
      })
      .run();
    bundle.ctx.db
      .insert(trackCatalogCache)
      .values([
        {
          cacheKey: 'apple_music:am-live-1',
          platform: 'apple_music',
          trackId: 'am-live-1',
          title: 'Alpha Horizon (Live)',
          artistsJson: JSON.stringify(['Aurora Band']),
          album: 'Live in Seoul',
          durationMs: 265_000,
          isrc: 'USAAA2499999',
          versionType: 'LIVE',
          classifierSource: 'RULE',
          versionConfidence: 0.94,
          updatedAt: Date.now() - 500,
        },
        {
          cacheKey: 'netease:pending-9001',
          platform: 'netease',
          trackId: 'pending-9001',
          title: 'Pending Review Track',
          artistsJson: JSON.stringify(['Review Artist']),
          durationMs: 200_000,
          versionType: 'STUDIO',
          classifierSource: 'RULE',
          versionConfidence: 0.9,
          updatedAt: Date.now() - 400,
        },
        {
          cacheKey: 'netease:ignored-9002',
          platform: 'netease',
          trackId: 'ignored-9002',
          title: 'Ignored Track',
          artistsJson: JSON.stringify(['Ignored Artist']),
          durationMs: 210_000,
          versionType: 'STUDIO',
          classifierSource: 'RULE',
          versionConfidence: 0.9,
          updatedAt: Date.now() - 300,
        },
        {
          cacheKey: 'spotify:orphan-9003',
          platform: 'spotify',
          trackId: 'orphan-9003',
          title: 'Unreferenced Search Candidate',
          artistsJson: JSON.stringify(['Orphan Artist']),
          durationMs: 195_000,
          versionType: 'STUDIO',
          classifierSource: 'RULE',
          versionConfidence: 0.9,
          updatedAt: Date.now() - 200,
        },
      ])
      .run();
    bundle.ctx.db
      .insert(syncTrackMappings)
      .values([
        {
          id: 'map-am-live',
          ruleId: 'rule-ne-am',
          sourceTrackKey: 'netease:1001',
          targetTrackKey: 'apple_music:am-live-1',
          direction: 'FORWARD',
          status: 'DEGRADED',
          matchScore: 0.85,
          lastSyncedAt: Date.now() - 500,
        },
        {
          id: 'map-pending-review',
          ruleId: 'rule-ne-sp',
          sourceTrackKey: 'netease:pending-9001',
          targetTrackKey: null,
          direction: 'FORWARD',
          status: 'NEEDS_REVIEW',
          matchScore: 0.6,
          lastSyncedAt: Date.now() - 400,
        },
        {
          id: 'map-ignored',
          ruleId: 'rule-ne-sp',
          sourceTrackKey: 'netease:ignored-9002',
          targetTrackKey: null,
          direction: 'FORWARD',
          status: 'IGNORED',
          matchScore: 0.5,
          lastSyncedAt: Date.now() - 300,
        },
      ])
      .run();

    // 1) Default listing (sort=recent) merges netease:1001 + spotify:sp-2001 + apple_music:am-live-1 into 1 canonical song
    //    and strictly excludes NEEDS_REVIEW, IGNORED, and unreferenced search candidates!
    const allRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks',
    });
    expect(allRes.statusCode).toBe(200);
    const allData = allRes.json<LibraryListResponseDto>();
    expect(allData.total).toBe(3);
    expect(allData.items.map((i) => i.cacheKey)).toEqual([
      'netease:1001',
      'netease:1002',
      'qqmusic:qq-3001',
    ]);

    const alphaMerged = allData.items.find((i) => i.cacheKey === 'netease:1001')!;
    expect(alphaMerged.mappedPlatforms).toEqual(
      expect.arrayContaining(['netease', 'spotify', 'apple_music']),
    );
    expect(alphaMerged.isDead).toBe(false);
    expect(alphaMerged.otherVersions).toHaveLength(1);
    expect(alphaMerged.otherVersions[0]?.cacheKey).toBe('apple_music:am-live-1');
    expect(alphaMerged.otherVersions[0]?.versionType).toBe('LIVE');

    const bravoLive = allData.items.find((i) => i.cacheKey === 'netease:1002')!;
    expect(bravoLive.isDead).toBe(true);
    expect(bravoLive.deadReason).toBe('NO_COPYRIGHT');

    const charlieRemix = allData.items.find((i) => i.cacheKey === 'qqmusic:qq-3001')!;
    expect(charlieRemix.isDead).toBe(false); // RESOLVED dead finding should not mark isDead
    expect(charlieRemix.mappedPlatforms).toEqual(expect.arrayContaining(['qqmusic', 'spotify']));

    // 2) Filter by platform=netease and platform=spotify (cross-platform lookup works on merged songs!)
    const platRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks?platform=netease',
    });
    expect(platRes.json<LibraryListResponseDto>().items.map((i) => i.cacheKey)).toEqual([
      'netease:1001',
      'netease:1002',
    ]);

    const spotifyRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks?platform=spotify',
    });
    expect(spotifyRes.json<LibraryListResponseDto>().items.map((i) => i.cacheKey)).toEqual([
      'netease:1001',
      'qqmusic:qq-3001',
    ]);

    // 3) Filter by accountId=acc-qq
    const accRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks?accountId=acc-qq',
    });
    expect(accRes.json<LibraryListResponseDto>().items.map((i) => i.cacheKey)).toEqual([
      'qqmusic:qq-3001',
    ]);

    // 4) Filter by ruleId=rule-ne-sp
    const ruleRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks?ruleId=rule-ne-sp',
    });
    expect(ruleRes.json<LibraryListResponseDto>().total).toBe(2);

    // 5) Filter by versionType=REMIX and LIVE (matches merged song carrying a LIVE alternate version)
    const verRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks?versionType=REMIX',
    });
    expect(verRes.json<LibraryListResponseDto>().items.map((i) => i.cacheKey)).toEqual([
      'qqmusic:qq-3001',
    ]);

    const liveRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks?versionType=LIVE',
    });
    expect(liveRes.json<LibraryListResponseDto>().items.map((i) => i.cacheKey)).toEqual([
      'netease:1001',
      'netease:1002',
    ]);

    // 6) Filter by onlyDead=true
    const deadRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks?onlyDead=true',
    });
    const deadData = deadRes.json<LibraryListResponseDto>();
    expect(deadData.total).toBe(1);
    expect(deadData.items[0]?.cacheKey).toBe('netease:1002');
    expect(deadData.items[0]?.isDead).toBe(true);

    // 7) Filter by keyword q (ISRC / alternate version ISRC / artist case-insensitive)
    const qIsrcRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks?q=jpbbb2300002',
    });
    expect(qIsrcRes.json<LibraryListResponseDto>().items.map((i) => i.cacheKey)).toEqual([
      'netease:1002',
    ]);

    const qAltIsrcRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks?q=usaaa2499999',
    });
    expect(qAltIsrcRes.json<LibraryListResponseDto>().items.map((i) => i.cacheKey)).toEqual([
      'netease:1001',
    ]);

    const qArtistRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks?q=aurora%20band',
    });
    expect(qArtistRes.json<LibraryListResponseDto>().total).toBe(2);

    // 8) Sort by duration desc & artist asc + pagination
    const durRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks?sort=duration&page=1&pageSize=2',
    });
    const durPage1 = durRes.json<LibraryListResponseDto>();
    expect(durPage1.total).toBe(3);
    expect(durPage1.totalPages).toBe(2);
    expect(durPage1.page).toBe(1);
    expect(durPage1.items.map((i) => i.cacheKey)).toEqual(['netease:1002', 'netease:1001']);

    const durPage2Res = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks?sort=duration&page=2&pageSize=2',
    });
    const durPage2 = durPage2Res.json<LibraryListResponseDto>();
    expect(durPage2.page).toBe(2);
    expect(durPage2.items.map((i) => i.cacheKey)).toEqual(['qqmusic:qq-3001']);

    const artistSortRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/tracks?sort=artist',
    });
    expect(artistSortRes.json<LibraryListResponseDto>().items.map((i) => i.artists[0])).toEqual([
      'Aurora Band',
      'Beta Quartet',
      'Charlie DJ',
    ]);
  });

  it('GET /api/library/preview returns cached previewUrl first, falls back to mock Deezer API, and backfills track_catalog_cache', async () => {
    let deezerHits = 0;

    const deezerServer = http.createServer((req, res) => {
      deezerHits += 1;
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');

      if (url.pathname === '/track/isrc:JPBBB2300002') {
        res.end(
          JSON.stringify({
            id: 9001,
            title: 'Bravo Concert (Live)',
            preview: 'https://cdns-preview.deezer.test/bravo-isrc.mp3',
            artist: { name: 'Beta Quartet' },
            album: {
              cover_xl: 'https://cdn.deezer.test/cover-bravo-xl.jpg',
            },
          }),
        );
        return;
      }

      if (url.pathname === '/search') {
        const q = url.searchParams.get('q') ?? '';
        if (q.includes('Charlie Club Remix')) {
          res.end(
            JSON.stringify({
              data: [
                {
                  id: 9002,
                  title: 'Charlie Club Remix',
                  preview: 'https://cdns-preview.deezer.test/charlie-search.mp3',
                  artist: { name: 'Charlie DJ' },
                  album: {
                    cover_big: 'https://cdn.deezer.test/cover-charlie-big.jpg',
                  },
                },
              ],
            }),
          );
          return;
        }
        res.end(JSON.stringify({ data: [] }));
        return;
      }

      res.end(JSON.stringify({ error: { type: 'DataException', message: 'no data' } }));
    });

    process.env.DEEZER_API_BASE = await listenLocalServer(deezerServer);

    const bundle = await createTestServer('tunesync-phase4-lib-preview-');
    await seedLibraryData(bundle);

    // 1) Cache hit on netease:1001 -> zero Deezer requests
    const cachedRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/preview?cacheKey=netease:1001&title=Alpha%20Horizon&artist=Aurora%20Band',
    });
    expect(cachedRes.statusCode).toBe(200);
    const cachedBody = cachedRes.json<TrackPreviewResolveDto>();
    expect(cachedBody).toEqual({
      found: true,
      previewUrl: 'https://cdn.example.com/cached-alpha.mp3',
      source: 'CACHE',
      coverUrl: 'https://cdn.example.com/cover-alpha.jpg',
    });
    expect(deezerHits).toBe(0);

    // 2) Missing previewUrl on netease:1002 -> falls back to Deezer ISRC & backfills SQLite
    const isrcRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/preview?cacheKey=netease:1002&title=Bravo%20Concert%20(Live)&artist=Beta%20Quartet',
    });
    expect(isrcRes.statusCode).toBe(200);
    const isrcBody = isrcRes.json<TrackPreviewResolveDto>();
    expect(isrcBody).toEqual({
      found: true,
      previewUrl: 'https://cdns-preview.deezer.test/bravo-isrc.mp3',
      source: 'DEEZER',
      coverUrl: 'https://cdn.deezer.test/cover-bravo-xl.jpg',
    });
    expect(deezerHits).toBe(1);

    // Verify SQLite track_catalog_cache was backfilled with both previewUrl and coverUrl
    const backfilledRow = bundle.ctx.db
      .select()
      .from(trackCatalogCache)
      .where(eq(trackCatalogCache.cacheKey, 'netease:1002'))
      .get();
    expect(backfilledRow?.previewUrl).toBe('https://cdns-preview.deezer.test/bravo-isrc.mp3');
    expect(backfilledRow?.coverUrl).toBe('https://cdn.deezer.test/cover-bravo-xl.jpg');

    // Re-querying netease:1002 now hits CACHE without calling Deezer
    const reQueryRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/preview?cacheKey=netease:1002&title=Bravo%20Concert%20(Live)&artist=Beta%20Quartet',
    });
    expect(reQueryRes.json<TrackPreviewResolveDto>().source).toBe('CACHE');
    expect(deezerHits).toBe(1);

    // 3) Deezer search fallback when ISRC lookup returns error (qqmusic:qq-3001)
    const searchRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/preview?cacheKey=qqmusic:qq-3001&title=Charlie%20Club%20Remix&artist=Charlie%20DJ',
    });
    expect(searchRes.statusCode).toBe(200);
    const searchBody = searchRes.json<TrackPreviewResolveDto>();
    expect(searchBody.found).toBe(true);
    expect(searchBody.source).toBe('DEEZER');
    expect(searchBody.previewUrl).toBe('https://cdns-preview.deezer.test/charlie-search.mp3');

    // 4) No match anywhere returns NONE
    const missRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/library/preview?title=Unknown%20Ghost%20Track&artist=Nobody',
    });
    expect(missRes.statusCode).toBe(200);
    expect(missRes.json<TrackPreviewResolveDto>()).toEqual({
      found: false,
      previewUrl: null,
      source: 'NONE',
      coverUrl: null,
    });
  });

  it('GET /api/library/preview/stream enforces host allowlist and streams audio with Range support', async () => {
    const fakeAudio = Buffer.from('ID3-MOCK-PREVIEW-AUDIO-BYTES-0123456789');
    const audioServer = http.createServer((req, res) => {
      const range = req.headers.range;
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Accept-Ranges', 'bytes');
      if (range === 'bytes=0-9') {
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes 0-9/${fakeAudio.byteLength}`);
        res.end(fakeAudio.subarray(0, 10));
        return;
      }
      res.statusCode = 200;
      res.end(fakeAudio);
    });
    const audioBase = await listenLocalServer(audioServer);

    const bundle = await createTestServer('tunesync-phase4-lib-stream-');

    // Disallowed arbitrary host must be rejected with 400
    const blockedRes = await bundle.app.inject({
      method: 'GET',
      url: `/api/library/preview/stream?url=${encodeURIComponent('https://evil.example.com/clip.mp3')}`,
    });
    expect(blockedRes.statusCode).toBe(400);

    // Allowed mock loopback upstream streams full audio cleanly
    const fullRes = await bundle.app.inject({
      method: 'GET',
      url: `/api/library/preview/stream?url=${encodeURIComponent(`${audioBase}/clip.mp3`)}`,
    });
    expect(fullRes.statusCode).toBe(200);
    expect(fullRes.headers['content-type']).toContain('audio/mpeg');
    expect(fullRes.rawPayload.equals(fakeAudio)).toBe(true);

    // Range request forwards 206 Partial Content
    const rangeRes = await bundle.app.inject({
      method: 'GET',
      url: `/api/library/preview/stream?url=${encodeURIComponent(`${audioBase}/clip.mp3`)}`,
      headers: { range: 'bytes=0-9' },
    });
    expect(rangeRes.statusCode).toBe(206);
    expect(rangeRes.headers['content-range']).toBe(`bytes 0-9/${fakeAudio.byteLength}`);
    expect(rangeRes.rawPayload.equals(fakeAudio.subarray(0, 10))).toBe(true);
  });
});

// =============================================================================
// 3. Library Insights Aggregation Tests
// =============================================================================

describe('Phase 4.3: Library Insights Overview API', () => {
  async function seedInsightsData(bundle: ServerBundle): Promise<void> {
    const { db } = bundle.ctx;
    const now = Date.now();

    // 3 accounts: 2 ACTIVE, 1 EXPIRED
    db.insert(platformAccounts)
      .values([
        {
          id: 'ins-ne',
          platform: 'netease',
          displayName: 'NetEase Account',
          authMode: 'cookie',
          credentialsEncrypted: 'enc',
          healthStatus: 'ACTIVE',
          createdAt: now - 100_000,
        },
        {
          id: 'ins-sp',
          platform: 'spotify',
          displayName: 'Spotify Account',
          authMode: 'oauth',
          credentialsEncrypted: 'enc',
          healthStatus: 'ACTIVE',
          createdAt: now - 90_000,
        },
        {
          id: 'ins-am',
          platform: 'apple_music',
          displayName: 'Apple Music Account',
          authMode: 'token',
          credentialsEncrypted: 'enc',
          healthStatus: 'EXPIRED',
          createdAt: now - 80_000,
        },
      ])
      .run();

    // 2 rules: 1 enabled (netease -> spotify), 1 disabled (netease -> apple_music)
    db.insert(syncRules)
      .values([
        {
          id: 'ins-rule-1',
          name: 'NE -> SP',
          sourceAccountId: 'ins-ne',
          sourcePlaylistId: 'p1',
          targetAccountId: 'ins-sp',
          targetPlaylistId: 'p2',
          enabled: true,
          createdAt: now - 70_000,
        },
        {
          id: 'ins-rule-2',
          name: 'NE -> AM',
          sourceAccountId: 'ins-ne',
          sourcePlaylistId: 'p1',
          targetAccountId: 'ins-am',
          targetPlaylistId: 'p3',
          enabled: false,
          createdAt: now - 60_000,
        },
      ])
      .run();

    // 8 cached tracks across netease (4), spotify (3), apple_music (1)
    // Versions: 4 STUDIO, 2 LIVE, 1 REMIX, 1 INSTRUMENTAL (total 8 -> 50%, 25%, 12.5%, 12.5%, 0%, 0%)
    // Artists (deduped by title|primaryArtist):
    //   "Jay Chou": Song A (ne + sp -> 1 unique track across 2 platforms), Song B (ne), Song C (am) => 3 unique tracks, 3 platforms
    //   "YOASOBI": Track X (ne + sp -> 1 unique track across 2 platforms), Track Y (sp) => 2 unique tracks, 2 platforms
    //   "Solo Singer": Solo 1 (ne) => 1 unique track, 1 platform
    db.insert(trackCatalogCache)
      .values([
        {
          cacheKey: 'netease:t1',
          platform: 'netease',
          trackId: 't1',
          title: 'Song A',
          artistsJson: JSON.stringify(['Jay Chou']),
          versionType: 'STUDIO',
          updatedAt: now - 10_000,
        },
        {
          cacheKey: 'spotify:t1',
          platform: 'spotify',
          trackId: 't1',
          title: 'Song A',
          artistsJson: JSON.stringify(['jay chou']),
          versionType: 'STUDIO',
          updatedAt: now - 9_000,
        },
        {
          cacheKey: 'netease:t2',
          platform: 'netease',
          trackId: 't2',
          title: 'Song B',
          artistsJson: JSON.stringify(['Jay Chou']),
          versionType: 'LIVE',
          updatedAt: now - 8_000,
        },
        {
          cacheKey: 'apple_music:t3',
          platform: 'apple_music',
          trackId: 't3',
          title: 'Song C',
          artistsJson: JSON.stringify(['Jay Chou']),
          versionType: 'STUDIO',
          updatedAt: now - 7_000,
        },
        {
          cacheKey: 'netease:t4',
          platform: 'netease',
          trackId: 't4',
          title: 'Track X',
          artistsJson: JSON.stringify(['YOASOBI']),
          versionType: 'STUDIO',
          updatedAt: now - 6_000,
        },
        {
          cacheKey: 'spotify:t4',
          platform: 'spotify',
          trackId: 't4',
          title: 'Track X',
          artistsJson: JSON.stringify(['YOASOBI']),
          versionType: 'REMIX',
          updatedAt: now - 5_000,
        },
        {
          cacheKey: 'spotify:t5',
          platform: 'spotify',
          trackId: 't5',
          title: 'Track Y',
          artistsJson: JSON.stringify(['YOASOBI']),
          versionType: 'LIVE',
          updatedAt: now - 4_000,
        },
        {
          cacheKey: 'netease:t6',
          platform: 'netease',
          trackId: 't6',
          title: 'Solo 1',
          artistsJson: JSON.stringify(['Solo Singer']),
          versionType: 'INSTRUMENTAL',
          updatedAt: now - 3_000,
        },
      ])
      .run();

    // 7 mappings total (6 effective + 1 IGNORED):
    // Target spotify (rule-1 FORWARD): 2 SYNCED, 1 DEGRADED, 1 NEEDS_REVIEW => effective 4, matchRate = (3/4)*100 = 75.0
    // Target apple_music (rule-2 FORWARD): 1 SYNCED, 1 NOT_FOUND => effective 2, matchRate = (1/2)*100 = 50.0
    // IGNORED on rule-1: excluded from effectiveMappings -> overallMatchRate = (4/6)*100 = 66.7
    db.insert(syncTrackMappings)
      .values([
        {
          id: 'im-1',
          ruleId: 'ins-rule-1',
          sourceTrackKey: 'netease:t1',
          targetTrackKey: 'spotify:t1',
          direction: 'FORWARD',
          status: 'SYNCED',
          matchScore: 0.98,
          lastSyncedAt: now - 5_000,
        },
        {
          id: 'im-2',
          ruleId: 'ins-rule-1',
          sourceTrackKey: 'netease:t4',
          targetTrackKey: 'spotify:t4',
          direction: 'FORWARD',
          status: 'SYNCED',
          matchScore: 0.96,
          lastSyncedAt: now - 4_000,
        },
        {
          id: 'im-3',
          ruleId: 'ins-rule-1',
          sourceTrackKey: 'netease:t2',
          targetTrackKey: 'spotify:t5',
          direction: 'FORWARD',
          status: 'DEGRADED',
          matchScore: 0.72,
          lastSyncedAt: now - 3_000,
        },
        {
          id: 'im-4',
          ruleId: 'ins-rule-1',
          sourceTrackKey: 'netease:t6',
          targetTrackKey: null,
          direction: 'FORWARD',
          status: 'NEEDS_REVIEW',
          matchScore: 0.55,
          lastSyncedAt: now - 2_000,
        },
        {
          id: 'im-5',
          ruleId: 'ins-rule-2',
          sourceTrackKey: 'netease:t1',
          targetTrackKey: 'apple_music:t3',
          direction: 'FORWARD',
          status: 'SYNCED',
          matchScore: 0.94,
          lastSyncedAt: now - 2_000,
        },
        {
          id: 'im-6',
          ruleId: 'ins-rule-2',
          sourceTrackKey: 'netease:t2',
          targetTrackKey: null,
          direction: 'FORWARD',
          status: 'NOT_FOUND',
          matchScore: 0,
          lastSyncedAt: now - 1_000,
        },
        {
          id: 'im-7',
          ruleId: 'ins-rule-1',
          sourceTrackKey: 'netease:ignored',
          targetTrackKey: null,
          direction: 'FORWARD',
          status: 'IGNORED',
          matchScore: 0,
          lastSyncedAt: now - 1_000,
        },
      ])
      .run();

    // Dead track findings: 2 OPEN (1 netease, 1 apple_music), 1 RESOLVED (spotify)
    db.insert(deadTrackFindings)
      .values([
        {
          id: 'id-1',
          accountId: 'ins-ne',
          platform: 'netease',
          playlistId: 'p1',
          playlistName: 'PL1',
          trackId: 't2',
          trackJson: '{}',
          reason: 'NO_COPYRIGHT',
          status: 'OPEN',
          firstDetectedAt: now - 10_000,
          lastDetectedAt: now - 5_000,
        },
        {
          id: 'id-2',
          accountId: 'ins-am',
          platform: 'apple_music',
          playlistId: 'p3',
          playlistName: 'PL3',
          trackId: 't9',
          trackJson: '{}',
          reason: 'REMOVED',
          status: 'OPEN',
          firstDetectedAt: now - 10_000,
          lastDetectedAt: now - 5_000,
        },
        {
          id: 'id-3',
          accountId: 'ins-sp',
          platform: 'spotify',
          playlistId: 'p2',
          playlistName: 'PL2',
          trackId: 't1',
          trackJson: '{}',
          reason: 'UNAVAILABLE',
          status: 'RESOLVED',
          firstDetectedAt: now - 20_000,
          lastDetectedAt: now - 15_000,
          resolvedAt: now - 10_000,
        },
      ])
      .run();

    // Sync runs across ranges:
    // - run-today: 0 days ago, SUCCESS, added 5, duration 2000ms
    // - run-3d: 3 days ago, FAILED, added 1, duration 4000ms
    // - run-15d: 15 days ago, SUCCESS, added 8, duration 6000ms
    // - run-45d: 45 days ago, SUCCESS, added 12, duration 8000ms
    // In 7d: 2 runs, added = 6, avgDuration = (2000+4000)/2 = 3000
    // In 30d: 3 runs, added = 14, avgDuration = (2000+4000+6000)/3 = 4000
    // In all: 4 runs, added = 26, avgDuration = (2000+4000+6000+8000)/4 = 5000
    const t0 = localTimestampDaysAgo(0);
    const t3 = localTimestampDaysAgo(3);
    const t15 = localTimestampDaysAgo(15);
    const t45 = localTimestampDaysAgo(45);

    db.insert(syncRuns)
      .values([
        {
          id: 'run-today',
          ruleId: 'ins-rule-1',
          status: 'SUCCESS',
          addedCount: 5,
          startedAt: t0,
          finishedAt: t0 + 2_000,
        },
        {
          id: 'run-3d',
          ruleId: 'ins-rule-1',
          status: 'FAILED',
          addedCount: 1,
          startedAt: t3,
          finishedAt: t3 + 4_000,
        },
        {
          id: 'run-15d',
          ruleId: 'ins-rule-1',
          status: 'SUCCESS',
          addedCount: 8,
          startedAt: t15,
          finishedAt: t15 + 6_000,
        },
        {
          id: 'run-45d',
          ruleId: 'ins-rule-2',
          status: 'SUCCESS',
          addedCount: 12,
          startedAt: t45,
          finishedAt: t45 + 8_000,
        },
      ])
      .run();
  }

  it('GET /api/insights/overview computes exact summary, platformCoverage, topArtists, versionDistribution, copyrightGaps, and activityTrend across 7d, 30d, and all', async () => {
    const bundle = await createTestServer('tunesync-phase4-insights-');
    await seedInsightsData(bundle);

    const res7d = await bundle.app.inject({
      method: 'GET',
      url: '/api/insights/overview?range=7d',
    });
    expect(res7d.statusCode).toBe(200);
    const data7d = res7d.json<InsightsOverviewDto>();

    // Summary math (7d)
    expect(data7d.range).toBe('7d');
    expect(data7d.summary).toEqual({
      totalCachedTracks: 8,
      totalAccounts: 3,
      activeAccounts: 2,
      totalRules: 2,
      enabledRules: 1,
      totalMappings: 7,
      syncedMappings: 3,
      degradedMappings: 1,
      reviewMappings: 1,
      notFoundMappings: 1,
      overallMatchRate: 66.7,
      openDeadTracks: 2,
      totalRunsInRange: 2,
      totalAddedInRange: 6,
      avgRunDurationMs: 3_000,
    });

    // Platform coverage per-platform match rates & counts
    const spCov = data7d.platformCoverage.find((p) => p.platform === 'spotify');
    expect(spCov).toEqual({
      platform: 'spotify',
      cachedTracks: 3,
      totalMappings: 5, // 4 effective + 1 IGNORED
      synced: 2,
      degraded: 1,
      needsReview: 1,
      notFound: 0,
      matchRate: 75,
      openDeadTracks: 0,
    });

    const amCov = data7d.platformCoverage.find((p) => p.platform === 'apple_music');
    expect(amCov).toEqual({
      platform: 'apple_music',
      cachedTracks: 1,
      totalMappings: 2,
      synced: 1,
      degraded: 0,
      needsReview: 0,
      notFound: 1,
      matchRate: 50,
      openDeadTracks: 1,
    });

    const neCov = data7d.platformCoverage.find((p) => p.platform === 'netease');
    expect(neCov).toEqual({
      platform: 'netease',
      cachedTracks: 4,
      totalMappings: 0,
      synced: 0,
      degraded: 0,
      needsReview: 0,
      notFound: 0,
      matchRate: 0,
      openDeadTracks: 1,
    });

    // Top artists ordering, casing & cross-platform presence
    expect(data7d.topArtists).toEqual([
      {
        artist: 'Jay Chou',
        trackCount: 3,
        platforms: ['apple_music', 'netease', 'spotify'],
      },
      {
        artist: 'YOASOBI',
        trackCount: 2,
        platforms: ['netease', 'spotify'],
      },
      {
        artist: 'Solo Singer',
        trackCount: 1,
        platforms: ['netease'],
      },
    ]);

    // Version distribution counts & percentages summing cleanly to 100
    expect(data7d.versionDistribution).toEqual([
      { versionType: 'STUDIO', count: 4, percentage: 50 },
      { versionType: 'LIVE', count: 2, percentage: 25 },
      { versionType: 'ACOUSTIC', count: 0, percentage: 0 },
      { versionType: 'REMIX', count: 1, percentage: 12.5 },
      { versionType: 'INSTRUMENTAL', count: 1, percentage: 12.5 },
      { versionType: 'UNKNOWN', count: 0, percentage: 0 },
    ]);
    const pctSum = data7d.versionDistribution.reduce((acc, v) => acc + v.percentage, 0);
    expect(pctSum).toBe(100);

    // Copyright gaps: notFoundCount + openDeadCount + degradedCount
    expect(data7d.copyrightGaps).toEqual([
      {
        platform: 'apple_music',
        notFoundCount: 1,
        openDeadCount: 1,
        degradedCount: 0,
        totalGap: 2,
      },
      {
        platform: 'netease',
        notFoundCount: 0,
        openDeadCount: 1,
        degradedCount: 0,
        totalGap: 1,
      },
      {
        platform: 'spotify',
        notFoundCount: 0,
        openDeadCount: 0,
        degradedCount: 1,
        totalGap: 1,
      },
    ]);
    for (const gap of data7d.copyrightGaps) {
      expect(gap.totalGap).toBe(gap.notFoundCount + gap.openDeadCount + gap.degradedCount);
    }

    // Activity trend for 7d: 7 daily buckets, totals match range summary
    expect(data7d.activityTrend).toHaveLength(7);
    expect(data7d.activityTrend.reduce((acc, b) => acc + b.runs, 0)).toBe(2);
    expect(data7d.activityTrend.reduce((acc, b) => acc + b.addedTracks, 0)).toBe(6);
    expect(data7d.activityTrend.reduce((acc, b) => acc + b.successRuns, 0)).toBe(1);
    expect(data7d.activityTrend.reduce((acc, b) => acc + b.failedRuns, 0)).toBe(1);

    // 30d range
    const res30d = await bundle.app.inject({
      method: 'GET',
      url: '/api/insights/overview?range=30d',
    });
    expect(res30d.statusCode).toBe(200);
    const data30d = res30d.json<InsightsOverviewDto>();
    expect(data30d.range).toBe('30d');
    expect(data30d.summary.totalRunsInRange).toBe(3);
    expect(data30d.summary.totalAddedInRange).toBe(14);
    expect(data30d.summary.avgRunDurationMs).toBe(4_000);
    expect(data30d.activityTrend).toHaveLength(30);
    expect(data30d.activityTrend.reduce((acc, b) => acc + b.runs, 0)).toBe(3);
    expect(data30d.activityTrend.reduce((acc, b) => acc + b.addedTracks, 0)).toBe(14);

    // all range
    const resAll = await bundle.app.inject({
      method: 'GET',
      url: '/api/insights/overview?range=all',
    });
    expect(resAll.statusCode).toBe(200);
    const dataAll = resAll.json<InsightsOverviewDto>();
    expect(dataAll.range).toBe('all');
    expect(dataAll.summary.totalRunsInRange).toBe(4);
    expect(dataAll.summary.totalAddedInRange).toBe(26);
    expect(dataAll.summary.avgRunDurationMs).toBe(5_000);
    expect(dataAll.activityTrend).toHaveLength(4);
    expect(dataAll.activityTrend.reduce((acc, b) => acc + b.runs, 0)).toBe(4);
    expect(dataAll.activityTrend.reduce((acc, b) => acc + b.addedTracks, 0)).toBe(26);

    // Invalid range parameter returns 400
    const badRangeRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/insights/overview?range=90d',
    });
    expect(badRangeRes.statusCode).toBe(400);
  });
});

// =============================================================================
// 4. Library Duplicate, Similar & Low-Quality Cover Audit Tests
// =============================================================================

describe('Library Audit: Duplicate, Similar, Low-Quality Cover & Batch Removal', () => {
  it('detects exact duplicates, multi-version similar tracks, suspect covers, and mapping mismatches with KEEP/REMOVE recommendations', () => {
    const groups = analyzeTrackBucketForAudit([
      // Exact duplicate pair (same song + same artist + STUDIO)
      {
        key: 'sp:pl1:dup1',
        platform: 'spotify',
        trackId: 'dup1',
        title: '晴天',
        artists: ['Jay Chou'],
        album: '叶惠美',
        isrc: 'TWK970300101',
        durationMs: 269_000,
        versionType: 'STUDIO',
        accountId: 'acc-sp',
        playlistId: 'pl1',
        playlistName: 'My Fav',
        canRemove: true,
      },
      {
        key: 'sp:pl1:dup2',
        platform: 'spotify',
        trackId: 'dup2',
        title: '晴天 (Remastered)',
        artists: ['周杰伦'],
        durationMs: 269_000,
        versionType: 'STUDIO',
        accountId: 'acc-sp',
        playlistId: 'pl1',
        playlistName: 'My Fav',
        canRemove: true,
      },
      // Similar variant pair (Studio + Live)
      {
        key: 'sp:pl1:sim1',
        platform: 'spotify',
        trackId: 'sim1',
        title: '修炼爱情',
        artists: ['林俊杰'],
        durationMs: 287_000,
        versionType: 'STUDIO',
        accountId: 'acc-sp',
        playlistId: 'pl1',
        playlistName: 'My Fav',
        canRemove: true,
      },
      {
        key: 'sp:pl1:sim2',
        platform: 'spotify',
        trackId: 'sim2',
        title: '修炼爱情 (Live)',
        artists: ['JJ Lin'],
        durationMs: 295_000,
        versionType: 'LIVE',
        accountId: 'acc-sp',
        playlistId: 'pl1',
        playlistName: 'My Fav',
        canRemove: true,
      },
      // Standalone suspect low-quality cover / DJ
      {
        key: 'sp:pl1:cov1',
        platform: 'spotify',
        trackId: 'cov1',
        title: '稻香 (女声翻唱 DJ版)',
        artists: ['网红翻唱歌手'],
        durationMs: 210_000,
        versionType: 'REMIX',
        accountId: 'acc-sp',
        playlistId: 'pl1',
        playlistName: 'My Fav',
        canRemove: true,
      },
      // Mapping mismatch (wrong artist cover synced for original studio track)
      {
        key: 'sp:pl1:mis1',
        platform: 'spotify',
        trackId: 'mis1',
        title: '十年',
        artists: ['Random Piano Cover Band'],
        durationMs: 200_000,
        versionType: 'STUDIO',
        accountId: 'acc-sp',
        playlistId: 'pl1',
        playlistName: 'My Fav',
        canRemove: true,
        pairedSource: {
          platform: 'qqmusic',
          trackId: 'qq-10y',
          title: '十年',
          artists: ['陈奕迅'],
          durationMs: 205_000,
          versionType: 'STUDIO',
        },
      },
    ]);

    const exact = groups.find((g) => g.category === 'EXACT_DUPLICATE');
    expect(exact).toBeDefined();
    expect(exact!.tracks).toHaveLength(2);
    expect(exact!.tracks.find((t) => t.trackId === 'dup1')?.recommendedAction).toBe('KEEP');
    expect(exact!.tracks.find((t) => t.trackId === 'dup2')?.recommendedAction).toBe('REMOVE');

    const similar = groups.find((g) => g.category === 'SIMILAR_VARIANT');
    expect(similar).toBeDefined();
    expect(similar!.tracks).toHaveLength(2);
    expect(similar!.tracks.find((t) => t.trackId === 'sim1')?.recommendedAction).toBe('KEEP');
    expect(similar!.tracks.find((t) => t.trackId === 'sim2')?.recommendedAction).toBe('REVIEW');

    const suspect = groups.find((g) => g.category === 'SUSPECT_COVER_SPAM');
    expect(suspect).toBeDefined();
    expect(suspect!.tracks[0]?.trackId).toBe('cov1');
    expect(suspect!.tracks[0]?.recommendedAction).toBe('REMOVE');

    const mismatch = groups.find((g) => g.category === 'MAPPING_MISMATCH');
    expect(mismatch).toBeDefined();
    expect(mismatch!.tracks[0]?.trackId).toBe('mis1');
    expect(mismatch!.tracks[0]?.recommendedAction).toBe('REMOVE');
    expect(mismatch!.tracks[0]?.pairedSource?.artists).toEqual(['陈奕迅']);
  });

  it('supports GET /api/library/audit (live_playlist + library_cache) and POST /api/library/audit/remove with mapping reset', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-audit-e2e-'));
    const removedCalls: Array<{ playlistId: string; trackIds: string[] }> = [];

    const mockSpotify: MusicPlatformAdapter<PlatformCredentials> = {
      platform: 'spotify',
      checkAuthHealth: async () => ({ status: 'ACTIVE', message: 'ok' }),
      listUserPlaylists: async () => [
        { id: 'sp-pl-1', name: 'My Spotify Fav', trackCount: 3, isPublic: false, editable: true },
      ],
      getPlaylistFingerprint: async () => 'fp-sp',
      getPlaylistTracks: async () => [
        {
          platform: 'spotify',
          trackId: 'sp-orig',
          title: '晴天',
          artists: ['Jay Chou'],
          durationMs: 269_000,
          isrc: 'TWK970300101',
        },
        {
          platform: 'spotify',
          trackId: 'sp-dup',
          title: '晴天',
          artists: ['Jay Chou'],
          durationMs: 269_000,
          isrc: 'TWK970300101',
        },
        {
          platform: 'spotify',
          trackId: 'sp-cov',
          title: '七里香 (吉他弹唱翻唱)',
          artists: ['某翻唱UP'],
          durationMs: 290_000,
        },
      ],
      searchByIsrc: async () => new Map(),
      searchTracks: async () => [],
      addTracks: async () => {},
      removeTracks: async (_acc, playlistId, trackIds) => {
        removedCalls.push({ playlistId, trackIds });
      },
    };

    const bundle = await buildServer({
      dataDir: tmpDir,
      logger: false,
      adapters: new AdapterRegistry({ spotify: mockSpotify }),
    });

    try {
      const now = Date.now();
      const { db } = bundle.ctx;
      const { encryptJson } = await import('./db/crypto.js');
      const spCreds = encryptJson({ accessToken: 'tok', refreshToken: 'ref', expiresAt: now + 3600_000 }, tmpDir);

      db.insert(platformAccounts)
        .values([
          {
            id: 'aud-qq',
            platform: 'qqmusic',
            displayName: 'QQ',
            authMode: 'public_only',
            credentialsEncrypted: encryptJson({ mode: 'public_only' }, tmpDir),
            healthStatus: 'ACTIVE',
            createdAt: now,
          },
          {
            id: 'aud-sp',
            platform: 'spotify',
            displayName: 'Spotify',
            authMode: 'oauth',
            credentialsEncrypted: spCreds,
            healthStatus: 'ACTIVE',
            createdAt: now,
          },
        ])
        .run();

      db.insert(syncRules)
        .values({
          id: 'aud-rule-1',
          name: 'QQ -> Spotify',
          sourceAccountId: 'aud-qq',
          sourcePlaylistId: 'qq-1',
          sourcePlaylistName: 'QQ Fav',
          targetAccountId: 'aud-sp',
          targetPlaylistId: 'sp-pl-1',
          targetPlaylistName: 'My Spotify Fav',
          versionPolicy: 'PREFER_STUDIO',
          syncMode: 'APPEND_ONLY',
          enabled: true,
          createdAt: now,
        })
        .run();

      db.insert(trackCatalogCache)
        .values([
          {
            cacheKey: 'qqmusic:qq-qlx',
            platform: 'qqmusic',
            trackId: 'qq-qlx',
            title: '七里香',
            artistsJson: JSON.stringify(['周杰伦']),
            durationMs: 299_000,
            versionType: 'STUDIO',
            classifierSource: 'RULE',
            versionConfidence: 0.95,
            updatedAt: now,
          },
          {
            cacheKey: 'spotify:sp-cov',
            platform: 'spotify',
            trackId: 'sp-cov',
            title: '七里香 (吉他弹唱翻唱)',
            artistsJson: JSON.stringify(['某翻唱UP']),
            durationMs: 290_000,
            versionType: 'ACOUSTIC',
            classifierSource: 'RULE',
            versionConfidence: 0.9,
            updatedAt: now,
          },
        ])
        .run();

      db.insert(syncTrackMappings)
        .values({
          id: 'aud-map-1',
          ruleId: 'aud-rule-1',
          sourceTrackKey: 'qqmusic:qq-qlx',
          targetTrackKey: 'spotify:sp-cov',
          status: 'SYNCED',
          matchScore: 0.85,
          lastSyncedAt: now,
        })
        .run();

      // 1) Fast cache audit detects the mismatched cover mapping
      const cacheRes = await bundle.app.inject({
        method: 'GET',
        url: '/api/library/audit?scope=library_cache',
      });
      expect(cacheRes.statusCode).toBe(200);
      const cacheAudit = cacheRes.json<LibraryAuditResponseDto>();
      expect(cacheAudit.counts.mappingMismatch).toBe(1);

      // 2) Live playlist deep scan detects BOTH the exact duplicate and the cover
      const liveRes = await bundle.app.inject({
        method: 'GET',
        url: '/api/library/audit?scope=live_playlist&accountId=aud-sp&playlistId=sp-pl-1',
      });
      expect(liveRes.statusCode).toBe(200);
      const liveAudit = liveRes.json<LibraryAuditResponseDto>();
      expect(liveAudit.scannedTrackCount).toBe(3);
      expect(liveAudit.counts.exactDuplicate).toBe(1);
      expect(liveAudit.counts.mappingMismatch).toBe(1);

      // 3) Batch remove removes both from Spotify AND resets the bad sync mapping
      const removeRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/library/audit/remove',
        payload: {
          items: [
            {
              accountId: 'aud-sp',
              playlistId: 'sp-pl-1',
              platform: 'spotify',
              trackId: 'sp-dup',
            },
            {
              accountId: 'aud-sp',
              playlistId: 'sp-pl-1',
              platform: 'spotify',
              trackId: 'sp-cov',
              ruleId: 'aud-rule-1',
              mappingId: 'aud-map-1',
            },
          ],
          resetMappings: true,
        },
      });
      expect(removeRes.statusCode).toBe(200);
      const removeBody = removeRes.json<LibraryAuditRemoveResultDto>();
      expect(removeBody.ok).toBe(true);
      expect(removeBody.removedCount).toBe(2);
      expect(removeBody.resetMappingsCount).toBeGreaterThanOrEqual(1);
      expect(removedCalls).toHaveLength(1);
      expect(removedCalls[0]?.trackIds).toEqual(['sp-dup', 'sp-cov']);

      const remainingMap = db
        .select()
        .from(syncTrackMappings)
        .where(eq(syncTrackMappings.id, 'aud-map-1'))
        .get();
      expect(remainingMap).toBeUndefined();
    } finally {
      await bundle.app.close();
      bundle.ctx.sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('does not false-positive MAPPING_MISMATCH on cross-script English stage names while still catching real bad covers', async () => {
    const { analyzeTrackBucketForAudit } = await import('./core/library-audit.js');
    const { buildArtistAliasLookup } = await import('./core/matcher.js');

    const customLookup = buildArtistAliasLookup({
      某小众中文歌手: ['Indie English Alias'],
    });

    const groups = analyzeTrackBucketForAudit(
      [
        // 1) Built-in alias table: 万芳 <-> Wanfang
        {
          key: 'sp:1',
          platform: 'spotify',
          trackId: 'sp-1',
          title: '夜照亮了夜',
          artists: ['Wanfang'],
          album: 'ONE 芳新歌+精選',
          durationMs: 226_600,
          versionType: 'STUDIO',
          canRemove: true,
          pairedSource: {
            platform: 'qqmusic',
            trackId: 'qq-1',
            title: '夜照亮了夜',
            artists: ['万芳'],
            durationMs: 226_000,
            versionType: 'STUDIO',
          },
        },
        // 2) Built-in alias table: 孙盛希 <-> Shi Shi
        {
          key: 'sp:2',
          platform: 'spotify',
          trackId: 'sp-2',
          title: 'Don’t Panic',
          artists: ['Shi Shi'],
          album: 'Between',
          durationMs: 261_653,
          versionType: 'STUDIO',
          canRemove: true,
          pairedSource: {
            platform: 'qqmusic',
            trackId: 'qq-2',
            title: "Don't Panic",
            artists: ['孙盛希'],
            durationMs: 261_000,
            versionType: 'STUDIO',
          },
        },
        // 3) Built-in alias table: 王心凌 <-> Cyndi Wang
        {
          key: 'sp:3',
          platform: 'spotify',
          trackId: 'sp-3',
          title: '如果月亮會說話',
          artists: ['Cyndi Wang'],
          album: '如果月亮會說話',
          durationMs: 182_150,
          versionType: 'STUDIO',
          canRemove: true,
          pairedSource: {
            platform: 'qqmusic',
            trackId: 'qq-3',
            title: '如果月亮会说话',
            artists: ['王心凌'],
            durationMs: 182_000,
            versionType: 'STUDIO',
          },
        },
        // 4) Unlisted CJK <-> Latin artist with exact core title + tight duration match (within 4.5s)
        {
          key: 'sp:4',
          platform: 'spotify',
          trackId: 'sp-4',
          title: '微光中的星海',
          artists: ['Mysterious Romanized Singer'],
          durationMs: 241_200,
          versionType: 'STUDIO',
          canRemove: true,
          pairedSource: {
            platform: 'qqmusic',
            trackId: 'qq-4',
            title: '微光中的星海',
            artists: ['未收录中文原唱'],
            durationMs: 240_000,
            versionType: 'STUDIO',
          },
        },
        // 5) Persisted custom alias lookup match even without duration
        {
          key: 'sp:5',
          platform: 'spotify',
          trackId: 'sp-5',
          title: '风与海',
          artists: ['Indie English Alias'],
          versionType: 'STUDIO',
          canRemove: true,
          pairedSource: {
            platform: 'qqmusic',
            trackId: 'qq-5',
            title: '风与海',
            artists: ['某小众中文歌手'],
            versionType: 'STUDIO',
          },
        },
        // 6) Bilingual parenthesized title + cross-script artist ("不可阻挡 (Burn It All Down)" vs "Burn It All Down")
        {
          key: 'sp:6b',
          platform: 'spotify',
          trackId: 'sp-6b',
          title: 'Burn It All Down',
          artists: ['League of Legends', 'PVRIS'],
          durationMs: 201_840,
          versionType: 'STUDIO',
          canRemove: true,
          pairedSource: {
            platform: 'qqmusic',
            trackId: 'qq-6b',
            title: '不可阻挡 (Burn It All Down)',
            artists: ['英雄联盟'],
            durationMs: 201_000,
            versionType: 'STUDIO',
          },
        },
        // 7) Legitimate Live -> Studio cross-version sync (same artist, same title, 82s duration diff)
        {
          key: 'sp:7',
          platform: 'spotify',
          trackId: 'sp-7',
          title: '消愁',
          artists: ['Mao Buyi'],
          durationMs: 261_346,
          versionType: 'STUDIO',
          canRemove: true,
          pairedSource: {
            platform: 'qqmusic',
            trackId: 'qq-7',
            title: '消愁 (Live)',
            artists: ['毛不易'],
            durationMs: 179_000,
            versionType: 'LIVE',
          },
        },
        // 8) Same artist & exact studio title album vs radio edit (39s diff)
        {
          key: 'sp:8',
          platform: 'spotify',
          trackId: 'sp-8',
          title: '完美生活',
          artists: ['許巍'],
          durationMs: 336_550,
          versionType: 'STUDIO',
          canRemove: true,
          pairedSource: {
            platform: 'qqmusic',
            trackId: 'qq-8',
            title: '完美生活',
            artists: ['许巍'],
            durationMs: 298_000,
            versionType: 'STUDIO',
          },
        },
        // 9) Real bad cover (same-script wrong artist + 105s duration mismatch) MUST still be flagged!
        {
          key: 'sp:6',
          platform: 'spotify',
          trackId: 'sp-6',
          title: '茶汤（伤感版）',
          artists: ['郁可', '杨间'],
          durationMs: 200_500,
          versionType: 'STUDIO',
          canRemove: true,
          pairedSource: {
            platform: 'qqmusic',
            trackId: 'qq-6',
            title: '茶汤',
            artists: ['郁可唯'],
            durationMs: 306_000,
            versionType: 'STUDIO',
          },
        },
        // 10) Pirate upload on Spotify putting "- 原唱" in title under random uploader MUST be flagged!
        {
          key: 'sp:10',
          platform: 'spotify',
          trackId: 'sp-10',
          title: '起风了 - 林俊杰',
          artists: ['Kevin Ceon'],
          durationMs: 189_133,
          versionType: 'STUDIO',
          canRemove: true,
          pairedSource: {
            platform: 'qqmusic',
            trackId: 'qq-10',
            title: '起风了 (Live)',
            artists: ['林俊杰'],
            durationMs: 315_000,
            versionType: 'LIVE',
          },
        },
        // 11) Slowed-down 0.8x spam version MUST be flagged!
        {
          key: 'sp:11',
          platform: 'spotify',
          trackId: 'sp-11',
          title: '下完这场雨 - 0.8x降速版',
          artists: ['後弦'],
          durationMs: 320_053,
          versionType: 'STUDIO',
          canRemove: true,
          pairedSource: {
            platform: 'qqmusic',
            trackId: 'qq-11',
            title: '下完这场雨',
            artists: ['后弦'],
            durationMs: 271_000,
            versionType: 'STUDIO',
          },
        },
      ],
      customLookup,
    );

    expect(groups.map((g) => g.tracks[0]?.trackId).sort()).toEqual(['sp-10', 'sp-11', 'sp-6']);
    expect(groups.every((g) => g.category === 'MAPPING_MISMATCH')).toBe(true);
    expect(groups.find((g) => g.tracks[0]?.trackId === 'sp-11')?.tracks[0]?.flags).toContain(
      '疑似变速 / DJ / 混剪版',
    );
  });

  it('supports dismissing audit groups with artist alias learning and restoring dismissed groups', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-audit-dismiss-'));
    const bundle = await buildServer({ dataDir: tmpDir, logger: false });
    try {
      const now = Date.now();
      const { db } = bundle.ctx;
      const { encryptJson } = await import('./db/crypto.js');
      const cred = encryptJson({ mode: 'public_only' }, tmpDir);

      db.insert(platformAccounts)
        .values([
          { id: 'd-qq', platform: 'qqmusic', displayName: 'QQ', authMode: 'public_only', credentialsEncrypted: cred, healthStatus: 'ACTIVE', createdAt: now },
          { id: 'd-sp', platform: 'spotify', displayName: 'SP', authMode: 'oauth', credentialsEncrypted: cred, healthStatus: 'ACTIVE', createdAt: now },
        ])
        .run();

      db.insert(syncRules)
        .values({
          id: 'd-rule',
          name: 'QQ -> SP',
          sourceAccountId: 'd-qq',
          sourcePlaylistId: 'qq-1',
          sourcePlaylistName: 'QQ',
          targetAccountId: 'd-sp',
          targetPlaylistId: 'sp-1',
          targetPlaylistName: 'SP',
          versionPolicy: 'PREFER_STUDIO',
          syncMode: 'APPEND_ONLY',
          enabled: true,
          createdAt: now,
        })
        .run();

      db.insert(trackCatalogCache)
        .values([
          {
            cacheKey: 'qqmusic:d-src-1',
            platform: 'qqmusic',
            trackId: 'd-src-1',
            title: '星海',
            artistsJson: JSON.stringify(['艺名甲']),
            durationMs: 210_000,
            versionType: 'STUDIO',
            classifierSource: 'RULE',
            versionConfidence: 0.95,
            updatedAt: now,
          },
          {
            cacheKey: 'spotify:d-tgt-1',
            platform: 'spotify',
            trackId: 'd-tgt-1',
            title: '星海',
            artistsJson: JSON.stringify(['原名乙']),
            durationMs: 210_500,
            versionType: 'STUDIO',
            classifierSource: 'RULE',
            versionConfidence: 0.95,
            updatedAt: now,
          },
        ])
        .run();

      db.insert(syncTrackMappings)
        .values({
          id: 'd-map-1',
          ruleId: 'd-rule',
          sourceTrackKey: 'qqmusic:d-src-1',
          targetTrackKey: 'spotify:d-tgt-1',
          status: 'SYNCED',
          matchScore: 0.9,
          lastSyncedAt: now,
        })
        .run();

      // 1) Initial audit flags artist mismatch
      const initialRes = await bundle.app.inject({
        method: 'GET',
        url: '/api/library/audit?scope=library_cache',
      });
      expect(initialRes.statusCode).toBe(200);
      const initialAudit = initialRes.json<LibraryAuditResponseDto>();
      expect(initialAudit.counts.mappingMismatch).toBe(1);
      const groupId = initialAudit.groups[0]!.id;

      // 2) Confirm No Issue + learn artist alias
      const dismissRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/library/audit/dismiss',
        payload: {
          groupIds: [groupId],
          learnArtistAlias: { sourceArtist: '艺名甲', targetArtist: '原名乙' },
        },
      });
      expect(dismissRes.statusCode).toBe(200);
      const dismissBody = dismissRes.json<{ ok: boolean; dismissedCount: number; learnedAlias: boolean }>();
      expect(dismissBody.ok).toBe(true);
      expect(dismissBody.dismissedCount).toBe(1);
      expect(dismissBody.learnedAlias).toBe(true);

      // 3) Re-scan shows 0 groups & dismissedCount=1
      const afterDismissRes = await bundle.app.inject({
        method: 'GET',
        url: '/api/library/audit?scope=library_cache',
      });
      const afterDismiss = afterDismissRes.json<LibraryAuditResponseDto>();
      expect(afterDismiss.groups).toHaveLength(0);
      expect(afterDismiss.dismissedCount).toBe(1);

      // 4) Even after restoring dismissed list, the learned artist alias keeps it clean!
      const restoreRes = await bundle.app.inject({
        method: 'DELETE',
        url: '/api/library/audit/dismiss',
      });
      expect(restoreRes.statusCode).toBe(200);
      expect(restoreRes.json<{ dismissedCount: number }>().dismissedCount).toBe(0);

      const afterRestoreRes = await bundle.app.inject({
        method: 'GET',
        url: '/api/library/audit?scope=library_cache',
      });
      const afterRestore = afterRestoreRes.json<LibraryAuditResponseDto>();
      expect(afterRestore.counts.mappingMismatch).toBe(0);
      expect(afterRestore.dismissedCount).toBe(0);
    } finally {
      await bundle.app.close();
      bundle.ctx.sqlite.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('prevents cover-mill spam, wrong-artist mismatches, and severe duration drifts at sync time while allowing valid cross-script and Live->Studio matches', async () => {
    const { matchTrackAcrossPlatforms, buildArtistAliasLookup } = await import('./core/matcher.js');

    const makeFakeAdapter = (results: CanonicalTrack[]) =>
      ({
        platform: 'spotify',
        searchByIsrc: async () => new Map(),
        searchTracks: async () => results,
      }) as unknown as MusicPlatformAdapter<PlatformCredentials>;

    const targetAccount: AccountContext<PlatformCredentials> = {
      id: 'sp-guard',
      platform: 'spotify',
      displayName: 'Spotify',
      storefront: 'US',
      authMode: 'oauth',
      credentials: { clientId: 'cid', redirectUri: 'http://127.0.0.1:3000/cb', accessToken: 'tok', refreshToken: 'ref', expiresAt: Date.now() + 3600_000 },
    };
    const disabledAi = { mode: 'disabled' as const, baseUrl: '', model: '' };

    // 1) Cover-mill / slowed / parody / DJ candidates are filtered out completely
    const spamOutcome = await matchTrackAcrossPlatforms({
      sourceTrack: {
        platform: 'qqmusic',
        trackId: 'q-spam',
        title: '下完这场雨',
        artists: ['后弦'],
        durationMs: 271_000,
      },
      targetAdapter: makeFakeAdapter([
        {
          platform: 'spotify',
          trackId: 'sp-slowed',
          title: '下完这场雨 - 0.8x降速版',
          artists: ['後弦'],
          durationMs: 320_053,
        },
        {
          platform: 'spotify',
          trackId: 'sp-piano',
          title: '下完这场雨',
          artists: ['Piano Dreamland'],
          durationMs: 270_000,
        },
      ]),
      targetAccount,
      policy: 'PREFER_STUDIO',
      aiSettings: disabledAi,
    });
    expect(spamOutcome.status).toBe('NOT_FOUND');

    // 2) Severe duration mismatch on same artist (285s vs 531s) is intercepted into NEEDS_REVIEW
    const durDriftOutcome = await matchTrackAcrossPlatforms({
      sourceTrack: {
        platform: 'qqmusic',
        trackId: 'q-taotai',
        title: '淘汰',
        artists: ['陈奕迅'],
        durationMs: 285_000,
      },
      targetAdapter: makeFakeAdapter([
        {
          platform: 'spotify',
          trackId: 'sp-taotai-long',
          title: '淘汰',
          artists: ['陳奕迅'],
          durationMs: 531_066,
        },
      ]),
      targetAccount,
      policy: 'PREFER_STUDIO',
      aiSettings: disabledAi,
    });
    expect(durDriftOutcome.status).toBe('NEEDS_REVIEW');
    expect(durDriftOutcome.reason).toContain('防偏差拦截');

    // 3) Valid Live -> Studio cross-version sync (same artist, 82s diff) still auto-syncs cleanly
    const liveToStudioOutcome = await matchTrackAcrossPlatforms({
      sourceTrack: {
        platform: 'qqmusic',
        trackId: 'q-xiaochou',
        title: '消愁 (Live)',
        artists: ['毛不易'],
        durationMs: 179_000,
      },
      targetAdapter: makeFakeAdapter([
        {
          platform: 'spotify',
          trackId: 'sp-xiaochou',
          title: '消愁',
          artists: ['Mao Buyi'],
          durationMs: 261_346,
        },
      ]),
      targetAccount,
      policy: 'PREFER_STUDIO',
      aiSettings: disabledAi,
    });
    expect(liveToStudioOutcome.status).toBe('SYNCED');
    expect(liveToStudioOutcome.selectedCandidate?.track.trackId).toBe('sp-xiaochou');

    // 4) User-confirmed customAliasLookup enables clean SYNCED match
    const learnedAliasOutcome = await matchTrackAcrossPlatforms({
      sourceTrack: {
        platform: 'qqmusic',
        trackId: 'q-custom',
        title: '星海',
        artists: ['艺名甲'],
        durationMs: 210_000,
      },
      targetAdapter: makeFakeAdapter([
        {
          platform: 'spotify',
          trackId: 'sp-custom',
          title: '星海',
          artists: ['原名乙'],
          durationMs: 210_500,
        },
      ]),
      targetAccount,
      policy: 'PREFER_STUDIO',
      aiSettings: disabledAi,
      customAliasLookup: buildArtistAliasLookup({ 艺名甲: ['原名乙'] }),
    });
    expect(learnedAliasOutcome.status).toBe('SYNCED');
    expect(learnedAliasOutcome.selectedCandidate?.track.trackId).toBe('sp-custom');
  });

  it('does not mis-group Title-Artist Bilibili videos or YouTube parenthesized 《project》 titles in library audit', async () => {
    const { analyzeTrackBucketForAudit } = await import('./core/library-audit.js');

    // Scenario 1: Bilibili "Title - Artist" format (Big Girls Cry / Chandelier / Move Your Body / Elastic Heart - Sia)
    const biliGroups = analyzeTrackBucketForAudit([
      {
        key: 'bili:1',
        platform: 'bilibili',
        trackId: 'BV1SIA01',
        title: 'Big Girls Cry - Sia',
        artists: ['索尼音乐中国'],
        durationMs: 218_000,
        versionType: 'STUDIO',
        canRemove: true,
        pairedSource: {
          platform: 'qqmusic',
          trackId: 'qq-sia-1',
          title: 'Big Girls Cry',
          artists: ['Sia'],
          durationMs: 211_000,
          versionType: 'STUDIO',
        },
      },
      {
        key: 'bili:2',
        platform: 'bilibili',
        trackId: 'BV1SIA02',
        title: 'Chandelier - Sia',
        artists: ['索尼音乐中国'],
        durationMs: 216_000,
        versionType: 'STUDIO',
        canRemove: true,
        pairedSource: {
          platform: 'qqmusic',
          trackId: 'qq-sia-2',
          title: 'Chandelier',
          artists: ['Sia'],
          durationMs: 216_000,
          versionType: 'STUDIO',
        },
      },
      {
        key: 'bili:3',
        platform: 'bilibili',
        trackId: 'BV1SIA03',
        title: 'Move Your Body - Sia',
        artists: ['索尼音乐中国'],
        durationMs: 250_000,
        versionType: 'STUDIO',
        canRemove: true,
        pairedSource: {
          platform: 'qqmusic',
          trackId: 'qq-sia-3',
          title: 'Move Your Body (Alan Walker Remix)',
          artists: ['Sia', 'Alan Walker'],
          durationMs: 217_000,
          versionType: 'REMIX',
        },
      },
      {
        key: 'bili:4',
        platform: 'bilibili',
        trackId: 'BV1SIA04',
        title: 'Elastic Heart - Sia',
        artists: ['索尼音乐中国'],
        durationMs: 308_000,
        versionType: 'STUDIO',
        canRemove: true,
        pairedSource: {
          platform: 'qqmusic',
          trackId: 'qq-sia-4',
          title: 'Elastic Heart (From "The Hunger Games: Catching Fire" Soundtrack)',
          artists: ['Sia', 'The Weeknd', 'Diplo'],
          durationMs: 257_000,
          versionType: 'STUDIO',
        },
      },
    ]);
    expect(biliGroups).toHaveLength(0);

    // Scenario 2: YouTube titles with parenthesized project book-quotes "(汪苏泷概念创作集《联名》作品)"
    const ytGroups = analyzeTrackBucketForAudit([
      {
        key: 'yt:1',
        platform: 'youtube',
        trackId: 'yt-lala-1',
        title: '行走的鱼 (汪苏泷概念创作集《联名》作品)',
        artists: ['LaLa 徐佳瑩'],
        durationMs: 246_000,
        versionType: 'STUDIO',
        canRemove: true,
        pairedSource: {
          platform: 'qqmusic',
          trackId: 'qq-lala-1',
          title: '行走的鱼',
          artists: ['徐佳莹'],
          durationMs: 245_000,
          versionType: 'STUDIO',
        },
      },
      {
        key: 'yt:2',
        platform: 'youtube',
        trackId: 'yt-joey-1',
        title: '就让这大雨全都落下 (汪苏泷概念创作集《联名》作品)',
        artists: ['容祖兒 Joey Yung'],
        durationMs: 255_000,
        versionType: 'STUDIO',
        canRemove: true,
        pairedSource: {
          platform: 'qqmusic',
          trackId: 'qq-joey-1',
          title: '就让这大雨全都落下',
          artists: ['容祖儿'],
          durationMs: 254_000,
          versionType: 'STUDIO',
        },
      },
    ]);
    expect(ytGroups).toHaveLength(0);

    // 4) Duet vs Solo distinction in library audit:
    // - Same playlist holding both a duet ("蔡依林 / 五月天 - 玫瑰少年 (Live)") and a solo ("五月天 - 玫瑰少年")
    //   must NOT be merged as duplicate / similar variant.
    // - Explicit solo edition ("千里之外 (独唱版)") vs duet ("千里之外") must NOT be merged as duplicate.
    // - However, a duet source track that was previously synced into a solo target track MUST be flagged as MAPPING_MISMATCH!
    const duetCoexistGroups = analyzeTrackBucketForAudit([
      {
        key: 'sp:rose-duet',
        platform: 'spotify',
        trackId: 'rose-duet',
        title: '玫瑰少年 (Live)',
        artists: ['蔡依林', '五月天'],
        durationMs: 235_000,
        versionType: 'LIVE',
        canRemove: true,
      },
      {
        key: 'sp:rose-solo',
        platform: 'spotify',
        trackId: 'rose-solo',
        title: '玫瑰少年',
        artists: ['五月天'],
        durationMs: 235_000,
        versionType: 'STUDIO',
        canRemove: true,
      },
      {
        key: 'sp:qlzw-duet',
        platform: 'spotify',
        trackId: 'qlzw-duet',
        title: '千里之外',
        artists: ['周杰伦', '费玉清'],
        durationMs: 256_000,
        versionType: 'STUDIO',
        canRemove: true,
      },
      {
        key: 'sp:qlzw-solo',
        platform: 'spotify',
        trackId: 'qlzw-solo',
        title: '千里之外 (独唱版)',
        artists: ['周杰伦'],
        durationMs: 256_000,
        versionType: 'STUDIO',
        canRemove: true,
      },
    ]);
    expect(duetCoexistGroups).toHaveLength(0);

    // Same-lineup solo Studio vs solo Live SHOULD still be detected as SIMILAR_VARIANT
    const sameSoloGroups = analyzeTrackBucketForAudit([
      {
        key: 'sp:rose-solo-1',
        platform: 'spotify',
        trackId: 'rose-solo-1',
        title: '玫瑰少年',
        artists: ['五月天'],
        durationMs: 235_000,
        versionType: 'STUDIO',
        canRemove: true,
      },
      {
        key: 'sp:rose-solo-2',
        platform: 'spotify',
        trackId: 'rose-solo-2',
        title: '玫瑰少年 (Live)',
        artists: ['五月天'],
        durationMs: 245_000,
        versionType: 'LIVE',
        canRemove: true,
      },
    ]);
    expect(sameSoloGroups).toHaveLength(1);
    expect(sameSoloGroups[0]!.category).toBe('SIMILAR_VARIANT');

    // Synced mapping mismatch: duet source synced to solo target is flagged as MAPPING_MISMATCH
    const duetDowngradeGroups = analyzeTrackBucketForAudit([
      {
        key: 'sp:rose-downgraded',
        platform: 'spotify',
        trackId: 'rose-downgraded',
        title: '玫瑰少年',
        artists: ['五月天'],
        durationMs: 235_000,
        versionType: 'STUDIO',
        canRemove: true,
        pairedSource: {
          platform: 'qqmusic',
          trackId: 'qq-rose-duet',
          title: '玫瑰少年 (Live)',
          artists: ['蔡依林', '五月天'],
          durationMs: 235_000,
          versionType: 'LIVE',
        },
      },
    ]);
    expect(duetDowngradeGroups).toHaveLength(1);
    expect(duetDowngradeGroups[0]!.category).toBe('MAPPING_MISMATCH');
    expect(duetDowngradeGroups[0]!.summary).toContain('合唱阵容缺失');
    expect(duetDowngradeGroups[0]!.summary).toContain('蔡依林');

    // False-positive checks for duet mismatch:
    // - Large all-star chorus truncated by Spotify (e.g. 15+ source artists -> 10 matching target artists) is NOT a mismatch
    // - Same-count duet where a partner uses a stage name ("黄铃凯 / 吴青峰" -> "铃凯 / 吴青峰") is NOT a mismatch
    const nonMismatchDuetGroups = analyzeTrackBucketForAudit([
      {
        key: 'sp:ensemble-1',
        platform: 'spotify',
        trackId: 'ensemble-1',
        title: '时间的答案 - 《披荆斩棘第四季》主题曲',
        artists: ['李克勤', '林依轮', '梁龙', '王铮亮', '严屹宽', 'EXILE-AKIRA', 'MIYAVI', '袁成杰', '徐海乔', '沈震轩'],
        durationMs: 257_000,
        versionType: 'LIVE',
        canRemove: true,
        pairedSource: {
          platform: 'qqmusic',
          trackId: 'qq-ensemble-1',
          title: '时间的答案',
          artists: ['李克勤', '林依轮', '梁龙', '王铮亮', '严屹宽', 'EXILE-AKIRA', '雅MIYAVI', '袁成杰', '徐海乔', '沈震轩', '李泽锋', '向佐', '胡夏', '早安', '石凯'],
          durationMs: 257_000,
          versionType: 'LIVE',
        },
      },
      {
        key: 'sp:duet-stage-1',
        platform: 'spotify',
        trackId: 'duet-stage-1',
        title: '一个人 - Live',
        artists: ['铃凯', '吴青峰'],
        durationMs: 218_000,
        versionType: 'LIVE',
        canRemove: true,
        pairedSource: {
          platform: 'qqmusic',
          trackId: 'qq-duet-stage-1',
          title: '一个人 (Live)',
          artists: ['黄铃凯', '吴青峰'],
          durationMs: 218_000,
          versionType: 'LIVE',
        },
      },
    ]);
    expect(nonMismatchDuetGroups).toHaveLength(0);
  });
});
