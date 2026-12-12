import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalTrack, PlaylistSummary } from '@tunesync/shared';
import {
  AdapterRegistry,
  type MusicPlatformAdapter,
  type PlatformCredentials,
} from './adapters/index.js';
import { buildServer } from './app.js';
import {
  encryptJson,
  platformAccounts,
  syncRules,
  syncTrackMappings,
  trackCatalogCache,
} from './db/index.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function createTempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-release-radar-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function isoDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 86_400_000);
  return d.toISOString().slice(0, 10);
}

function createFakeAdapter(
  platform: 'spotify',
  playlists: Map<string, CanonicalTrack[]>,
  catalog: CanonicalTrack[],
): MusicPlatformAdapter<PlatformCredentials> & {
  addedCalls: Array<{ playlistId: string; ids: string[] }>;
} {
  const addedCalls: Array<{ playlistId: string; ids: string[] }> = [];
  let nextCreated = 1;

  return {
    platform,
    addedCalls,
    async checkAuthHealth() {
      return { status: 'ACTIVE', message: 'ok' };
    },
    async listUserPlaylists(): Promise<PlaylistSummary[]> {
      return Array.from(playlists.entries()).map(([id, tracks]) => ({
        id,
        name: `Playlist ${id}`,
        trackCount: tracks.length,
        editable: true,
      }));
    },
    async getPlaylistFingerprint(_acc, playlistId) {
      return (playlists.get(playlistId) ?? []).map((t) => t.trackId).join(',');
    },
    async getPlaylistTracks(_acc, playlistId) {
      return [...(playlists.get(playlistId) ?? [])];
    },
    async searchByIsrc(_acc, isrcs) {
      const map = new Map<string, CanonicalTrack[]>();
      for (const isrc of isrcs) {
        const up = isrc.toUpperCase();
        const hits = catalog.filter((t) => t.isrc?.toUpperCase() === up);
        if (hits.length > 0) map.set(up, hits);
      }
      return map;
    },
    async searchTracks(_acc, query) {
      const titleLower = (query.title || '').toLowerCase();
      return catalog.filter((t) => t.title.toLowerCase().includes(titleLower));
    },
    async addTracks(_acc, playlistId, trackIds) {
      addedCalls.push({ playlistId, ids: [...trackIds] });
      const cur = playlists.get(playlistId) ?? [];
      for (const id of trackIds) {
        const hit = catalog.find((t) => t.trackId === id);
        if (hit) cur.push(hit);
      }
      playlists.set(playlistId, cur);
    },
    async removeTracks(_acc, playlistId, trackIds) {
      const removeSet = new Set(trackIds);
      const cur = playlists.get(playlistId) ?? [];
      playlists.set(
        playlistId,
        cur.filter((t) => !removeSet.has(t.trackId)),
      );
    },
    async createPlaylist(_acc, input) {
      const id = `radar-pl-${nextCreated++}`;
      playlists.set(id, []);
      return {
        id,
        name: input.name,
        trackCount: 0,
        editable: true,
      };
    },
  };
}

describe('Release Radar feature', () => {
  it('scans followed artists, filters by window, deduplicates album over single, marks inLibrary, pushes and saves tracks', async () => {
    const dataDir = createTempDataDir();
    const recentDate = isoDaysAgo(5);
    const oldDate = isoDaysAgo(120);

    const spotifyCatalog: CanonicalTrack[] = [
      {
        platform: 'spotify',
        trackId: 'sp-new-1',
        title: 'Midnight Echo',
        artists: ['Taylor Swift'],
        album: 'New Horizon',
        durationMs: 210_000,
        isrc: 'USNEW0000001',
      },
      {
        platform: 'spotify',
        trackId: 'sp-new-2',
        title: 'Existing Hit',
        artists: ['Taylor Swift'],
        album: 'New Horizon',
        durationMs: 195_000,
        isrc: 'USNEW0000002',
      },
    ];
    const spotifyPlaylists = new Map<string, CanonicalTrack[]>([
      ['fav-save-pl', []],
    ]);
    const fakeSpotify = createFakeAdapter('spotify', spotifyPlaylists, spotifyCatalog);
    const adapters = new AdapterRegistry({ spotify: fakeSpotify });

    const bundle = await buildServer({
      dataDir,
      adapters,
      enableScheduler: false,
    });
    cleanups.push(async () => {
      await bundle.app.close();
    });

    // Seed account, sync rule, and library mappings for Taylor Swift (including Existing Hit)
    const now = Date.now();
    bundle.ctx.db
      .insert(platformAccounts)
      .values({
        id: 'acc-sp-1',
        platform: 'spotify',
        displayName: 'My Spotify',
        authMode: 'oauth',
        credentialsEncrypted: encryptJson({ accessToken: 'tok' }, dataDir),
        healthStatus: 'ACTIVE',
        createdAt: now,
      })
      .run();

    bundle.ctx.db
      .insert(syncRules)
      .values({
        id: 'rule-1',
        name: 'Main Sync',
        sourceAccountId: 'acc-sp-1',
        sourcePlaylistId: 'src-1',
        sourcePlaylistName: 'My Library',
        targetAccountId: 'acc-sp-1',
        targetPlaylistId: 'fav-save-pl',
        targetPlaylistName: 'Playlist fav-save-pl',
        syncMode: 'APPEND_ONLY',
        versionPolicy: 'PREFER_STUDIO',
        pollIntervalMinutes: 60,
        enabled: true,
        createdAt: now,
      })
      .run();

    const seedTracks = [
      { id: 't1', title: 'Existing Hit', artist: 'Taylor Swift', album: '1989' },
      { id: 't2', title: 'Blank Space', artist: 'Taylor Swift', album: '1989' },
      { id: 't3', title: 'Fresh Collected', artist: 'Taylor Swift', album: 'New Horizon' },
      // 1-song artist must be excluded by commitment gate
      { id: 't4', title: 'One Hit Viral', artist: 'OneHitSinger', album: 'Viral' },
    ];
    for (const st of seedTracks) {
      const cacheKey = `spotify:${st.id}`;
      bundle.ctx.db
        .insert(trackCatalogCache)
        .values({
          cacheKey,
          platform: 'spotify',
          trackId: st.id,
          title: st.title,
          artistsJson: JSON.stringify([st.artist]),
          album: st.album,
          durationMs: 210_000,
          versionType: 'STUDIO',
          versionConfidence: 0.95,
          classifierSource: 'RULE',
          updatedAt: now,
        })
        .run();
      bundle.ctx.db
        .insert(syncTrackMappings)
        .values({
          id: `map-${st.id}`,
          ruleId: 'rule-1',
          sourceTrackKey: cacheKey,
          targetTrackKey: cacheKey,
          status: 'SYNCED',
          matchScore: 1,
          lastSyncedAt: now,
          direction: 'FORWARD',
        })
        .run();
    }

    // Mock Deezer API for artist search, albums (1 album + 1 duplicate single + 1 old album), and album tracks
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('api.deezer.com/search/artist')) {
        return new Response(
          JSON.stringify({ data: [{ id: 12246, name: 'Taylor Swift' }] }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('api.deezer.com/artist/12246/albums')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 9001,
                title: 'New Horizon',
                record_type: 'album',
                release_date: recentDate,
                cover_medium: 'https://img.example/album.jpg',
              },
              {
                id: 9002,
                title: 'Midnight Echo',
                record_type: 'single',
                release_date: recentDate,
                cover_medium: 'https://img.example/single.jpg',
              },
              {
                id: 9003,
                title: 'Ancient Album',
                record_type: 'album',
                release_date: oldDate,
                cover_medium: 'https://img.example/old.jpg',
              },
              {
                id: 9004,
                title: 'Big Movie Original Motion Picture Soundtrack',
                record_type: 'album',
                release_date: recentDate,
              },
              {
                id: 9005,
                title: 'Summer Festival Live At Stadium',
                record_type: 'album',
                release_date: recentDate,
              },
              {
                id: 9006,
                title: 'Shared Drama Album',
                record_type: 'album',
                release_date: recentDate,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('api.deezer.com/album/9001/tracks')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 50001,
                title: 'Midnight Echo',
                duration: 210,
                isrc: 'USNEW0000001',
                link: 'https://www.deezer.com/track/50001',
                preview: 'https://cdn.example/50001.mp3',
                artist: { name: 'Taylor Swift' },
              },
              {
                id: 50002,
                title: 'Existing Hit',
                duration: 195,
                isrc: 'USNEW0000002',
                link: 'https://www.deezer.com/track/50002',
                preview: 'https://cdn.example/50002.mp3',
                artist: { name: 'Taylor Swift' },
              },
              {
                id: 50004,
                title: 'Fresh Collected',
                duration: 205,
                isrc: 'USNEW0000004',
                link: 'https://www.deezer.com/track/50004',
                artist: { name: 'Taylor Swift' },
              },
              {
                id: 50005,
                title: 'Midnight Echo (Live)',
                duration: 220,
                artist: { name: 'Taylor Swift' },
              },
              {
                id: 50006,
                title: 'Blank Space - 2026 Remaster',
                duration: 210,
                artist: { name: 'Taylor Swift' },
              },
              {
                id: 50003,
                title: 'Midnight Echo (Instrumental)',
                duration: 210,
                artist: { name: 'Taylor Swift' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('api.deezer.com/album/9006/tracks')) {
        return new Response(
          JSON.stringify({
            data: [
              { id: 60001, title: 'Guest Song', duration: 200, artist: { name: 'Taylor Swift' } },
              { id: 60002, title: 'Random A', duration: 200, artist: { name: 'Random Singer A' } },
              { id: 60003, title: 'Random B', duration: 200, artist: { name: 'Random Singer B' } },
              { id: 60004, title: 'Random C', duration: 200, artist: { name: 'Random Singer C' } },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('api.deezer.com/album/9002/tracks')) {
        return new Response(
          JSON.stringify({
            data: [
              {
                id: 50009,
                title: 'Midnight Echo',
                duration: 210,
                isrc: 'USNEW0000001',
                link: 'https://www.deezer.com/track/50009',
                artist: { name: 'Taylor Swift' },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 404 });
    });

    // 1. Update schedule config
    const cfgRes = await bundle.app.inject({
      method: 'PUT',
      url: '/api/release-radar/config',
      payload: {
        enabled: true,
        frequency: 'weekly',
        dayOfWeek: 5,
        timeOfDay: '09:30',
        windowDays: 30,
        artistLimit: 15,
      },
    });
    expect(cfgRes.statusCode).toBe(200);
    const cfgBody = cfgRes.json();
    expect(cfgBody.enabled).toBe(true);
    expect(cfgBody.nextRunAt).toBeTypeOf('number');

    // 2. Create managed target playlist
    const createTargetRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/release-radar/targets/create-playlist',
      payload: { accountId: 'acc-sp-1', name: 'Tunesync 新歌雷达', mode: 'replace' },
    });
    expect(createTargetRes.statusCode).toBe(201);
    const targetPlaylistId = createTargetRes.json().target.playlistId;

    // 3. Run scan & push
    const scanRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/release-radar/scan',
      payload: { windowDays: 30, pushToTargets: true, notify: false },
    });
    expect(scanRes.statusCode).toBe(200);
    const run = scanRes.json();
    // Should exclude: Ancient Album, OST, Live album, Shared compilation (<60% ownership),
    // Instrumental, Live track, Remaster track, and old-song reissue (Existing Hit from 1989);
    // Should exclude 1-song artist OneHitSinger (scannedArtists === 1)
    expect(run.scannedArtists).toBe(1);
    expect(run.trackCount).toBe(2);
    const midnight = run.tracks.find((t: { title: string }) => t.title === 'Midnight Echo');
    const freshCollected = run.tracks.find((t: { title: string }) => t.title === 'Fresh Collected');
    expect(midnight).toBeDefined();
    expect(midnight.releaseType).toBe('album');
    expect(midnight.inLibrary).toBe(false);
    expect(freshCollected).toBeDefined();
    expect(freshCollected.inLibrary).toBe(true);

    // Pushed to target playlist (only uncollected track pushed; inLibrary track skipped)
    expect(run.pushedTargets).toHaveLength(1);
    expect(run.pushedTargets[0].playlistId).toBe(targetPlaylistId);
    expect(run.pushedTargets[0].addedCount).toBe(1);

    // 4. Save individual track to another playlist
    const saveRes = await bundle.app.inject({
      method: 'POST',
      url: `/api/release-radar/tracks/${encodeURIComponent(midnight.id)}/save`,
      payload: {
        runId: run.id,
        accountId: 'acc-sp-1',
        playlistId: 'fav-save-pl',
        playlistName: 'My Favorites',
      },
    });
    expect(saveRes.statusCode).toBe(200);
    expect(saveRes.json().matchedPlatformTrackId).toBe('sp-new-1');
    expect(saveRes.json().track.savedToPlaylists).toHaveLength(1);

    // 5. Verify latest history endpoint returns persisted saved record
    const latestRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/release-radar/latest',
    });
    expect(latestRes.statusCode).toBe(200);
    expect(latestRes.json().latest.id).toBe(run.id);
    const persistedMidnight = latestRes
      .json()
      .latest.tracks.find((t: { id: string }) => t.id === midnight.id);
    expect(persistedMidnight.savedToPlaylists).toHaveLength(1);

    // 6. Delete individual track from radar run, then delete the run
    const delTrackRes = await bundle.app.inject({
      method: 'DELETE',
      url: `/api/release-radar/runs/${encodeURIComponent(run.id)}/tracks/${encodeURIComponent(midnight.id)}`,
    });
    expect(delTrackRes.statusCode).toBe(200);
    expect(delTrackRes.json().trackCount).toBe(1);

    const delRunRes = await bundle.app.inject({
      method: 'DELETE',
      url: `/api/release-radar/runs/${encodeURIComponent(run.id)}`,
    });
    expect(delRunRes.statusCode).toBe(200);

    const afterDelLatest = await bundle.app.inject({
      method: 'GET',
      url: '/api/release-radar/latest',
    });
    expect(afterDelLatest.json().latest).toBeNull();
  });
});
