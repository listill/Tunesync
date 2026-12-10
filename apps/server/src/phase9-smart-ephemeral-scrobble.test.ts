import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  CanonicalTrack,
  Platform,
  PlaylistSummary,
} from '@tunesync/shared';
import { buildServer } from './app.js';
import {
  AdapterRegistry,
  type AccountContext,
  type MusicPlatformAdapter,
  type PlatformCredentials,
  type SearchQuery,
} from './adapters/index.js';
import {
  libraryTrackAnnotations,
  platformAccounts,
  syncRules,
  syncTrackMappings,
  trackCatalogCache,
} from './db/index.js';
import { encryptJson } from './db/crypto.js';
import { classifyEphemeralPlaylist } from './core/ephemeral-archive.js';
import { exportBackupData, importBackupData } from './core/backup.js';
import { MCP_TOOL_COUNT } from './core/mcp-server.js';

class InMemoryAdapter implements MusicPlatformAdapter<PlatformCredentials> {
  readonly playlists = new Map<string, { meta: PlaylistSummary; tracks: CanonicalTrack[] }>();
  readonly catalog: CanonicalTrack[] = [];

  constructor(readonly platform: Platform) {}

  async checkAuthHealth() {
    return { status: 'ACTIVE' as const, message: 'OK' };
  }

  async listUserPlaylists(): Promise<PlaylistSummary[]> {
    return Array.from(this.playlists.values()).map((p) => ({
      ...p.meta,
      trackCount: p.tracks.length,
    }));
  }

  async getPlaylistFingerprint(_account: AccountContext, playlistId: string): Promise<string | null> {
    const tracks = this.playlists.get(playlistId)?.tracks ?? [];
    return tracks.map((t) => t.trackId).join('|');
  }

  async getPlaylistTracks(_account: AccountContext, playlistId: string): Promise<CanonicalTrack[]> {
    return [...(this.playlists.get(playlistId)?.tracks ?? [])];
  }

  async createPlaylist(
    _account: AccountContext,
    params: { name: string; description?: string },
  ): Promise<PlaylistSummary> {
    const id = `pl_${this.platform}_${this.playlists.size + 1}`;
    const meta: PlaylistSummary = {
      id,
      name: params.name,
      description: params.description,
      trackCount: 0,
      editable: true,
    };
    this.playlists.set(id, { meta, tracks: [] });
    return meta;
  }

  async searchByIsrc(
    _account: AccountContext,
    isrcs: string[],
  ): Promise<Map<string, CanonicalTrack[]>> {
    const out = new Map<string, CanonicalTrack[]>();
    for (const isrc of isrcs) {
      const hits = this.catalog.filter(
        (c) => c.isrc && c.isrc.toUpperCase() === isrc.toUpperCase(),
      );
      if (hits.length > 0) out.set(isrc, hits);
    }
    return out;
  }

  async searchTracks(_account: AccountContext, query: SearchQuery): Promise<CanonicalTrack[]> {
    const qTitle = query.title.toLowerCase();
    const qArtists = query.artists.map((a) => a.toLowerCase());
    return this.catalog.filter((c) => {
      const tHit =
        c.title.toLowerCase().includes(qTitle) || qTitle.includes(c.title.toLowerCase());
      const aHit =
        qArtists.length === 0 ||
        qArtists.some((qa) =>
          c.artists.some((ca) => ca.toLowerCase().includes(qa) || qa.includes(ca.toLowerCase())),
        );
      return tHit && aHit;
    });
  }

  async addTracks(
    _account: AccountContext,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    let bucket = this.playlists.get(playlistId);
    if (!bucket) {
      bucket = {
        meta: { id: playlistId, name: playlistId, editable: true },
        tracks: [],
      };
      this.playlists.set(playlistId, bucket);
    }
    const existingIds = new Set(bucket.tracks.map((t) => t.trackId));
    for (const tid of trackIds) {
      if (existingIds.has(tid)) continue;
      const found = this.catalog.find((c) => c.trackId === tid);
      bucket.tracks.push(
        found ?? {
          platform: this.platform,
          trackId: tid,
          title: tid,
          artists: ['Unknown'],
        },
      );
      existingIds.add(tid);
    }
  }

  async removeTracks(
    _account: AccountContext,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    const bucket = this.playlists.get(playlistId);
    if (!bucket) return;
    const drop = new Set(trackIds);
    bucket.tracks = bucket.tracks.filter((t) => !drop.has(t.trackId));
  }
}

const tempDirs: string[] = [];
const activeHttpServers: http.Server[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-phase9-'));
  tempDirs.push(dir);
  return dir;
}

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<string> {
  const server = http.createServer(handler);
  activeHttpServers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed to bind mock HTTP server');
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  delete process.env.LASTFM_API_BASE;
  delete process.env.LISTENBRAINZ_API_BASE;
  while (activeHttpServers.length > 0) {
    const srv = activeHttpServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Phase 9: Smart Dynamic Playlists, Ephemeral Archives & Scrobble Integration', () => {
  it('9.1 filters library tracks, creates a Smart Playlist rule, dry-runs, syncs, and mirrors removals', async () => {
    const dataDir = makeTempDir();
    const spotify = new InMemoryAdapter('spotify');
    const bilibili = new InMemoryAdapter('bilibili');
    bilibili.catalog.push(
      {
        platform: 'bilibili',
        trackId: 'BV1live000001',
        title: '晴天 (Live)',
        artists: ['周杰伦'],
        durationMs: 270_000,
      },
      {
        platform: 'bilibili',
        trackId: 'BV1studio0002',
        title: '七里香',
        artists: ['周杰伦'],
        durationMs: 299_000,
      },
    );

    const adapters = new AdapterRegistry({ spotify, bilibili });

    const bundle = await buildServer({ dataDir, adapters, enableScheduler: false });
    const { app, ctx } = bundle;

    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values([
        {
          id: 'acc_sp',
          platform: 'spotify',
          displayName: 'Spotify Main',
          authMode: 'oauth',
          credentialsEncrypted: encryptJson({ accessToken: 'tok' }, dataDir),
          healthStatus: 'ACTIVE',
          createdAt: now,
        },
        {
          id: 'acc_bili',
          platform: 'bilibili',
          displayName: 'Bilibili Main',
          authMode: 'cookie',
          credentialsEncrypted: encryptJson({ mode: 'cookie', cookie: 'SESSDATA=ok' }, dataDir),
          healthStatus: 'ACTIVE',
          createdAt: now,
        },
      ])
      .run();

    ctx.db
      .insert(syncRules)
      .values({
        id: 'rule_seed',
        name: 'Seed Rule',
        sourceAccountId: 'acc_sp',
        sourcePlaylistId: 'sp_main',
        sourcePlaylistName: 'Main',
        targetAccountId: 'acc_bili',
        targetPlaylistId: 'bili_seed',
        targetPlaylistName: 'Seed',
        syncMode: 'APPEND_ONLY',
        versionPolicy: 'PREFER_STUDIO',
        pollIntervalMinutes: 60,
        enabled: true,
        createdAt: now,
      })
      .run();

    ctx.db
      .insert(trackCatalogCache)
      .values([
        {
          cacheKey: 'spotify:t_live',
          platform: 'spotify',
          trackId: 't_live',
          title: '晴天 (Live)',
          artistsJson: JSON.stringify(['周杰伦']),
          album: 'The Era World Tour Live',
          releaseDate: '2011-01-25',
          durationMs: 270_000,
          versionType: 'LIVE',
          classifierSource: 'RULE',
          versionConfidence: 0.95,
          updatedAt: now,
        },
        {
          cacheKey: 'spotify:t_studio',
          platform: 'spotify',
          trackId: 't_studio',
          title: '七里香',
          artistsJson: JSON.stringify(['周杰伦']),
          album: '七里香',
          releaseDate: '2004-08-03',
          durationMs: 299_000,
          versionType: 'STUDIO',
          classifierSource: 'RULE',
          versionConfidence: 0.95,
          updatedAt: now - 1000,
        },
      ])
      .run();

    ctx.db
      .insert(syncTrackMappings)
      .values([
        {
          id: 'map_1',
          ruleId: 'rule_seed',
          sourceTrackKey: 'spotify:t_live',
          targetTrackKey: null,
          status: 'SYNCED',
          matchScore: 1,
          lastSyncedAt: now,
        },
        {
          id: 'map_2',
          ruleId: 'rule_seed',
          sourceTrackKey: 'spotify:t_studio',
          targetTrackKey: null,
          status: 'SYNCED',
          matchScore: 1,
          lastSyncedAt: now,
        },
      ])
      .run();

    ctx.db
      .insert(libraryTrackAnnotations)
      .values({
        cacheKey: 'spotify:t_live',
        tagsJson: JSON.stringify(['演唱会神现场']),
        starred: true,
        archived: false,
        updatedAt: now,
      })
      .run();

    // Preview LIVE + tag filter
    const previewRes = await app.inject({
      method: 'POST',
      url: '/api/smart-playlists/preview',
      payload: {
        filters: {
          versionTypes: ['LIVE'],
          tags: ['演唱会神现场'],
          onlyStarred: true,
        },
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const previewBody = previewRes.json();
    expect(previewBody.totalMatched).toBe(1);
    expect(previewBody.tracks[0].title).toBe('晴天 (Live)');

    // Create Smart Playlist rule targeting Bilibili with auto-created playlist
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/smart-playlists',
      payload: {
        name: 'Live 演唱会精选',
        filters: { versionTypes: ['LIVE'], onlyStarred: true },
        targetAccountId: 'acc_bili',
        createPlaylistName: '演唱会收藏夹',
        syncMode: 'MIRROR',
        versionPolicy: 'PREFER_LIVE',
        pollIntervalMinutes: 360,
      },
    });
    expect(createRes.statusCode).toBe(201);
    const createdRule = createRes.json();
    expect(createdRule.targetPlaylistName).toBe('演唱会收藏夹');
    expect(createdRule.matchedCountPreview).toBe(1);

    // Dry run first -> does not write
    const dryRes = await app.inject({
      method: 'POST',
      url: `/api/smart-playlists/${createdRule.id}/run`,
      payload: { dryRun: true },
    });
    expect(dryRes.statusCode).toBe(200);
    const dryBody = dryRes.json();
    expect(dryBody.addedCount).toBe(1);
    expect(bilibili.playlists.get(createdRule.targetPlaylistId)?.tracks.length).toBe(0);

    // Real sync -> writes BV1live000001
    const runRes = await app.inject({
      method: 'POST',
      url: `/api/smart-playlists/${createdRule.id}/run`,
      payload: { dryRun: false },
    });
    expect(runRes.statusCode).toBe(200);
    expect(runRes.json().addedCount).toBe(1);
    expect(bilibili.playlists.get(createdRule.targetPlaylistId)?.tracks.map((t) => t.trackId)).toEqual([
      'BV1live000001',
    ]);

    // Unstar the track -> MIRROR mode removes it on next run
    ctx.db
      .delete(libraryTrackAnnotations)
      .run();
    const mirrorRes = await app.inject({
      method: 'POST',
      url: `/api/smart-playlists/${createdRule.id}/run`,
      payload: { dryRun: false },
    });
    expect(mirrorRes.statusCode).toBe(200);
    expect(mirrorRes.json().removedCount).toBe(1);
    expect(bilibili.playlists.get(createdRule.targetPlaylistId)?.tracks.length).toBe(0);

    // Backup export + import preserves smartPlaylistRules
    const backup = exportBackupData(ctx, bundle.syncService, { includeCredentials: false });
    expect(backup.smartPlaylistRules?.length).toBe(1);
    expect(backup.smartPlaylistRules?.[0]?.name).toBe('Live 演唱会精选');

    await app.close();
  });

  it('9.2 discovers Spotify Discover Weekly & NetEase Daily Recommend and incrementally archives without data loss', async () => {
    const dataDir = makeTempDir();
    const spotify = new InMemoryAdapter('spotify');
    const netease = new InMemoryAdapter('netease');

    const week1Track: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'sp_w1',
      title: 'Midnight City',
      artists: ['M83'],
      isrc: 'FR1234500001',
      durationMs: 243_000,
    };
    const week2Track: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'sp_w2',
      title: 'Instant Crush',
      artists: ['Daft Punk'],
      isrc: 'US1234500002',
      durationMs: 337_000,
    };
    spotify.catalog.push(week1Track, week2Track);
    spotify.playlists.set('sp_dw', {
      meta: {
        id: 'sp_dw',
        name: 'Discover Weekly',
        ownerName: 'Spotify',
        trackCount: 1,
        editable: false,
      },
      tracks: [week1Track],
    });
    spotify.playlists.set('sp_rr', {
      meta: {
        id: 'sp_rr',
        name: 'Release Radar',
        ownerName: 'Spotify',
        trackCount: 1,
        editable: false,
      },
      tracks: [week2Track],
    });

    const adapters = new AdapterRegistry({ spotify, netease });

    const bundle = await buildServer({ dataDir, adapters, enableScheduler: false });
    const { app, ctx } = bundle;
    const now = Date.now();

    ctx.db
      .insert(platformAccounts)
      .values([
        {
          id: 'acc_sp',
          platform: 'spotify',
          displayName: 'Spotify Personal',
          authMode: 'oauth',
          credentialsEncrypted: encryptJson({ accessToken: 'tok' }, dataDir),
          healthStatus: 'ACTIVE',
          createdAt: now,
        },
        {
          id: 'acc_ne',
          platform: 'netease',
          displayName: 'NetEase Personal',
          authMode: 'cookie',
          credentialsEncrypted: encryptJson({ mode: 'cookie', cookie: 'MUSIC_U=ok' }, dataDir),
          healthStatus: 'ACTIVE',
          createdAt: now,
        },
      ])
      .run();

    // Unit-check classifier across other platforms too
    expect(
      classifyEphemeralPlaylist('qqmusic', { id: '1', name: '每日30首' })?.kind,
    ).toBe('DAILY_RECOMMEND');
    expect(
      classifyEphemeralPlaylist('apple_music', { id: '2', name: 'New Music Mix' })?.kind,
    ).toBe('RELEASE_RADAR');

    // Discover ephemeral playlists
    const discoverRes = await app.inject({
      method: 'GET',
      url: '/api/ephemeral-archives',
    });
    expect(discoverRes.statusCode).toBe(200);
    const overview = discoverRes.json();
    const ids = overview.candidates.map((c: { playlistId: string }) => c.playlistId);
    expect(ids).toContain('ephemeral:daily_recommend');
    expect(ids).toContain('sp_dw');
    expect(ids).toContain('sp_rr');

    // Enable permanent archive for Discover Weekly
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/ephemeral-archives',
      payload: {
        sourceAccountId: 'acc_sp',
        sourcePlaylistId: 'sp_dw',
        sourcePlaylistName: 'Discover Weekly',
        ephemeralKind: 'DISCOVER_WEEKLY',
        targetAccountId: 'acc_sp',
        createTargetPlaylistName: 'Discover Weekly Archive',
      },
    });
    expect(createRes.statusCode).toBe(201);
    const archiveRule = createRes.json();

    // Run Week 1 archive
    const run1 = await bundle.syncService.runSyncRule(archiveRule.ruleId);
    expect(run1.addedCount).toBe(1);

    // Simulate Monday refresh: Discover Weekly is completely overwritten with Week 2 track
    spotify.playlists.get('sp_dw')!.tracks = [week2Track];

    // Run Week 2 archive -> Week 1 track stays intact AND Week 2 track is appended!
    const run2 = await bundle.syncService.runSyncRule(archiveRule.ruleId);
    expect(run2.addedCount).toBe(1);
    const archivedIds = spotify.playlists
      .get(archiveRule.targetPlaylistId)
      ?.tracks.map((t) => t.trackId);
    expect(archivedIds).toEqual(['sp_w1', 'sp_w2']);

    await app.close();
  });

  it('9.3 integrates ListenBrainz & Last.fm scrobble insights, computes library overlap, syncs chart playlists, and redacts backup secrets', async () => {
    const dataDir = makeTempDir();

    // Mock ListenBrainz API
    const lbBase = await startMockServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      const url = req.url ?? '';
      if (url.includes('/listen-count')) {
        res.end(JSON.stringify({ payload: { count: 4321 } }));
        return;
      }
      if (url.includes('/stats/user/alice/recordings')) {
        res.end(
          JSON.stringify({
            payload: {
              recordings: [
                {
                  track_name: '晴天',
                  artist_name: '周杰伦',
                  release_name: '叶惠美',
                  listen_count: 88,
                  recording_mbid: 'mbid-1',
                },
                {
                  track_name: '夜曲',
                  artist_name: '周杰伦',
                  release_name: '十一月的萧邦',
                  listen_count: 42,
                },
              ],
            },
          }),
        );
        return;
      }
      if (url.includes('/stats/user/alice/artists')) {
        res.end(
          JSON.stringify({
            payload: {
              artists: [{ artist_name: '周杰伦', listen_count: 250 }],
            },
          }),
        );
        return;
      }
      if (url.includes('/stats/user/alice/listening-activity')) {
        res.end(
          JSON.stringify({
            payload: {
              listening_activity: [
                { time_range: 'Week 1', listen_count: 65 },
                { time_range: 'Week 2', listen_count: 92 },
              ],
            },
          }),
        );
        return;
      }
      if (url.includes('/listens')) {
        res.end(
          JSON.stringify({
            payload: {
              listens: [
                {
                  listened_at: Math.floor(Date.now() / 1000) - 60,
                  track_metadata: {
                    track_name: '晴天',
                    artist_name: '周杰伦',
                    release_name: '叶惠美',
                  },
                },
              ],
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: 'Not found' }));
    });
    process.env.LISTENBRAINZ_API_BASE = lbBase;

    // Mock Last.fm API
    const lfmBase = await startMockServer((req, res) => {
      res.setHeader('Content-Type', 'application/json');
      const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
      const method = parsed.searchParams.get('method');
      if (method === 'user.getinfo') {
        res.end(JSON.stringify({ user: { name: 'bob', playcount: '1200', url: 'https://last.fm/user/bob' } }));
        return;
      }
      if (method === 'user.gettoptracks') {
        res.end(
          JSON.stringify({
            toptracks: {
              track: [{ name: '晴天', playcount: '55', artist: { name: '周杰伦' } }],
            },
          }),
        );
        return;
      }
      if (method === 'user.gettopartists') {
        res.end(
          JSON.stringify({
            topartists: {
              artist: [{ name: '周杰伦', playcount: '120' }],
            },
          }),
        );
        return;
      }
      if (method === 'user.getrecenttracks') {
        res.end(
          JSON.stringify({
            recenttracks: {
              track: [
                {
                  name: '晴天',
                  artist: { '#text': '周杰伦' },
                  album: { '#text': '叶惠美' },
                  '@attr': { nowplaying: 'true' },
                },
              ],
            },
          }),
        );
        return;
      }
      res.statusCode = 400;
      res.end(JSON.stringify({ error: 3, message: 'Invalid method' }));
    });
    process.env.LASTFM_API_BASE = lfmBase;

    const spotify = new InMemoryAdapter('spotify');
    spotify.catalog.push(
      {
        platform: 'spotify',
        trackId: 'sp_qt',
        title: '晴天',
        artists: ['周杰伦'],
        album: '叶惠美',
        durationMs: 269_000,
      },
      {
        platform: 'spotify',
        trackId: 'sp_yq',
        title: '夜曲',
        artists: ['周杰伦'],
        album: '十一月的萧邦',
        durationMs: 226_000,
      },
    );

    const adapters = new AdapterRegistry({ spotify });

    const bundle = await buildServer({ dataDir, adapters, enableScheduler: false });
    const { app, ctx } = bundle;
    const now = Date.now();

    // Seed account + 1 cached library track ('晴天') to verify overlap = 50% (1/2)
    ctx.db
      .insert(platformAccounts)
      .values({
        id: 'acc_sp',
        platform: 'spotify',
        displayName: 'Spotify Main',
        authMode: 'oauth',
        credentialsEncrypted: encryptJson({ accessToken: 'tok' }, dataDir),
        healthStatus: 'ACTIVE',
        createdAt: now,
      })
      .run();
    ctx.db
      .insert(syncRules)
      .values({
        id: 'rule_seed',
        name: 'Seed',
        sourceAccountId: 'acc_sp',
        sourcePlaylistId: 'sp_src',
        targetAccountId: 'acc_sp',
        targetPlaylistId: 'sp_tgt',
        syncMode: 'APPEND_ONLY',
        versionPolicy: 'PREFER_STUDIO',
        pollIntervalMinutes: 60,
        enabled: true,
        createdAt: now,
      })
      .run();
    ctx.db
      .insert(trackCatalogCache)
      .values({
        cacheKey: 'spotify:sp_qt',
        platform: 'spotify',
        trackId: 'sp_qt',
        title: '晴天',
        artistsJson: JSON.stringify(['周杰伦']),
        album: '叶惠美',
        versionType: 'STUDIO',
        classifierSource: 'RULE',
        versionConfidence: 0.9,
        updatedAt: now,
      })
      .run();
    ctx.db
      .insert(syncTrackMappings)
      .values({
        id: 'm1',
        ruleId: 'rule_seed',
        sourceTrackKey: 'spotify:sp_qt',
        targetTrackKey: 'spotify:sp_qt',
        status: 'SYNCED',
        matchScore: 1,
        lastSyncedAt: now,
      })
      .run();

    // Configure ListenBrainz (zero token required!)
    const saveLbRes = await app.inject({
      method: 'PUT',
      url: '/api/insights/scrobble/settings',
      payload: {
        provider: 'listenbrainz',
        listenbrainzUsername: 'alice',
      },
    });
    expect(saveLbRes.statusCode).toBe(200);
    expect(saveLbRes.json().configured).toBe(true);

    // Fetch ListenBrainz overview
    const ovRes = await app.inject({
      method: 'GET',
      url: '/api/insights/scrobble?range=1month&limit=30',
    });
    expect(ovRes.statusCode).toBe(200);
    const ov = ovRes.json();
    expect(ov.totalScrobbles).toBe(4321);
    expect(ov.topTracks).toHaveLength(2);
    expect(ov.topTracks[0].inLibrary).toBe(true);
    expect(ov.topTracks[1].inLibrary).toBe(false);
    expect(ov.libraryOverlap.overlapRate).toBe(50);
    expect(ov.activitySeries).toHaveLength(2);

    // Generate & sync Monthly Heavy Rotation playlist to Spotify
    const syncRes = await app.inject({
      method: 'POST',
      url: '/api/insights/scrobble/sync-playlist',
      payload: {
        range: '1month',
        limit: 30,
        targetAccountId: 'acc_sp',
        createPlaylistName: '月度高频循环',
        dryRun: false,
      },
    });
    expect(syncRes.statusCode).toBe(200);
    const syncBody = syncRes.json();
    expect(syncBody.addedCount).toBe(2);
    expect(syncBody.createdPlaylist).toBe(true);
    expect(spotify.playlists.get(syncBody.targetPlaylistId)?.tracks.map((t) => t.trackId)).toEqual([
      'sp_qt',
      'sp_yq',
    ]);

    // Switch to Last.fm + verify test connection & backup secret redaction
    const testLfm = await app.inject({
      method: 'POST',
      url: '/api/insights/scrobble/test',
      payload: {
        provider: 'lastfm',
        lastfmUsername: 'bob',
        lastfmApiKey: 'secret-lfm-key-999',
      },
    });
    expect(testLfm.statusCode).toBe(200);
    expect(testLfm.json().totalScrobbles).toBe(1200);

    await app.inject({
      method: 'PUT',
      url: '/api/insights/scrobble/settings',
      payload: {
        provider: 'lastfm',
        lastfmUsername: 'bob',
        lastfmApiKey: 'secret-lfm-key-999',
      },
    });

    const redactedBackup = exportBackupData(ctx, bundle.syncService, { includeCredentials: false });
    expect(redactedBackup.settings?.scrobble?.lastfmUsername).toBe('bob');
    expect(redactedBackup.settings?.scrobble?.lastfmApiKey).toBeUndefined();

    // Importing redacted backup in merge mode keeps local API key intact
    importBackupData(ctx, bundle.syncService, bundle.scheduler, {
      mode: 'merge',
      backup: redactedBackup,
    });
    const settingsAfter = await app.inject({
      method: 'GET',
      url: '/api/insights/scrobble/settings',
    });
    expect(settingsAfter.json().hasLastfmApiKey).toBe(true);

    // MCP tool count sanity check
    expect(MCP_TOOL_COUNT).toBeGreaterThanOrEqual(55);

    await app.close();
  });
});
