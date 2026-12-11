import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CanonicalTrack, PlaylistSummary } from '@tunesync/shared';
import {
  AdapterRegistry,
  QQMusicAdapter,
  type MusicPlatformAdapter,
  type PlatformCredentials,
} from './adapters/index.js';
import { buildServer } from './app.js';
import {
  encryptJson,
  libraryTrackAnnotations,
  platformAccounts,
  syncRules,
  syncTrackMappings,
  trackCatalogCache,
} from './db/index.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function createTempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-daily-discovery-'));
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

function createFakeAdapter(
  platform: 'qqmusic' | 'spotify',
  playlists: Map<string, CanonicalTrack[]>,
  catalog: CanonicalTrack[],
): MusicPlatformAdapter<PlatformCredentials> & {
  addedCalls: Array<{ playlistId: string; ids: string[] }>;
  removedCalls: Array<{ playlistId: string; ids: string[] }>;
} {
  const addedCalls: Array<{ playlistId: string; ids: string[] }> = [];
  const removedCalls: Array<{ playlistId: string; ids: string[] }> = [];
  let nextCreated = 1;

  return {
    platform,
    addedCalls,
    removedCalls,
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
      const list = playlists.get(playlistId) ?? [];
      for (const id of trackIds) {
        const found = catalog.find((t) => t.trackId === id);
        if (found) list.push(found);
      }
      playlists.set(playlistId, list);
    },
    async removeTracks(_acc, playlistId, trackIds) {
      removedCalls.push({ playlistId, ids: [...trackIds] });
      const removeSet = new Set(trackIds);
      playlists.set(
        playlistId,
        (playlists.get(playlistId) ?? []).filter((t) => !removeSet.has(t.trackId)),
      );
    },
    async createPlaylist(_acc, params) {
      const id = `${platform}-managed-${nextCreated++}`;
      playlists.set(id, []);
      if (params.initialTrackIds?.length) {
        await this.addTracks(_acc, id, params.initialTrackIds);
      }
      return {
        id,
        name: params.name,
        description: params.description,
        trackCount: params.initialTrackIds?.length ?? 0,
        editable: true,
      };
    },
  };
}

describe('Daily Discovery (每日发现)', () => {
  it('ranks library artists, mines uncollected popular hits with cooldown & blacklist, pushes to QQ + Spotify, archives history, and saves tracks to playlists', async () => {
    const dataDir = createTempDataDir();
    const qqPlaylists = new Map<string, CanonicalTrack[]>([
      ['qq-fav', []],
    ]);
    const spPlaylists = new Map<string, CanonicalTrack[]>([
      ['sp-liked', []],
    ]);

    const spCatalog: CanonicalTrack[] = [
      {
        platform: 'spotify',
        trackId: 'sp-track-qilixiang',
        title: '七里香',
        artists: ['周杰伦'],
        album: '七里香',
        durationMs: 299_000,
        isrc: 'TWK970400201',
        externalUrl: 'https://open.spotify.com/track/sp-track-qilixiang',
      },
      {
        platform: 'spotify',
        trackId: 'sp-track-geqian',
        title: '搁浅',
        artists: ['周杰伦'],
        album: '七里香',
        durationMs: 240_000,
        isrc: 'TWK970400202',
        externalUrl: 'https://open.spotify.com/track/sp-track-geqian',
      },
      {
        platform: 'spotify',
        trackId: 'sp-track-jiangnan',
        title: '江南',
        artists: ['林俊杰'],
        album: '第二天堂',
        durationMs: 267_000,
        isrc: 'TWB510400101',
        externalUrl: 'https://open.spotify.com/track/sp-track-jiangnan',
      },
      {
        platform: 'spotify',
        trackId: 'sp-track-taohua',
        title: '温柔',
        artists: ['五月天'],
        album: '爱情万岁',
        durationMs: 270_000,
        isrc: 'TWA450000101',
        externalUrl: 'https://open.spotify.com/track/sp-track-taohua',
      },
    ];

    const qqAdapter = createFakeAdapter('qqmusic', qqPlaylists, []);
    const spAdapter = createFakeAdapter('spotify', spPlaylists, spCatalog);
    const registry = new AdapterRegistry({
      qqmusic: qqAdapter,
      spotify: spAdapter,
    });

    // Mock QQ Music & Deezer public artist APIs (zero Last.fm!)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;

      if (url.includes('smartbox_new.fcg')) {
        const key = new URL(url).searchParams.get('key') ?? '';
        const midMap: Record<string, string> = {
          周杰伦: 'mid-jay',
          林俊杰: 'mid-jj',
          五月天: 'mid-mayday',
          屏蔽歌手: 'mid-blocked',
        };
        const mid = midMap[key];
        return new Response(
          JSON.stringify({
            data: { singer: { itemlist: mid ? [{ mid, name: key }] : [] } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('musicu.fcg')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          req_0?: { param?: { singerMid?: string } };
        };
        const sMid = body.req_0?.param?.singerMid ?? '';
        const songsByMid: Record<string, Array<Record<string, unknown>>> = {
          'mid-jay': [
            // Already owned in library -> MUST be excluded!
            {
              songInfo: {
                mid: 'qq-mid-qingtian',
                name: '晴天',
                singer: [{ name: '周杰伦' }],
                album: { name: '叶惠美', mid: 'alb1' },
                interval: 269,
              },
            },
            // Instrumental junk -> MUST be excluded!
            {
              songInfo: {
                mid: 'qq-mid-qilixiang-inst',
                name: '七里香 (伴奏)',
                singer: [{ name: '周杰伦' }],
                album: { name: '七里香', mid: 'alb2' },
                interval: 299,
              },
            },
            // Uncollected hit #1
            {
              songInfo: {
                mid: 'qq-mid-qilixiang',
                name: '七里香',
                singer: [{ name: '周杰伦' }],
                album: { name: '七里香', mid: 'alb2' },
                interval: 299,
                isrc: 'TWK970400201',
              },
            },
            // Uncollected hit #2
            {
              songInfo: {
                mid: 'qq-mid-geqian',
                name: '搁浅',
                singer: [{ name: '周杰伦' }],
                album: { name: '七里香', mid: 'alb2' },
                interval: 240,
                isrc: 'TWK970400202',
              },
            },
          ],
          'mid-jj': [
            {
              songInfo: {
                mid: 'qq-mid-gala',
                name: '中国梦·我的梦',
                singer: [
                  { name: '廖昌永' },
                  { name: '谭维维' },
                  { name: '周深' },
                  { name: '王心凌' },
                  { name: '林俊杰' },
                  { name: '杨丞琳' },
                ],
                album: { name: '中国梦·我的梦', mid: 'alb-gala' },
                interval: 362,
              },
            },
            {
              songInfo: {
                mid: 'qq-mid-jiangnan',
                name: '江南',
                singer: [{ name: '林俊杰' }],
                album: { name: '第二天堂', mid: 'alb3' },
                interval: 267,
                isrc: 'TWB510400101',
              },
            },
          ],
          'mid-mayday': [
            {
              songInfo: {
                mid: 'qq-mid-wenrou',
                name: '温柔',
                singer: [{ name: '五月天' }],
                album: { name: '爱情万岁', mid: 'alb4' },
                interval: 270,
                isrc: 'TWA450000101',
              },
            },
          ],
        };
        return new Response(
          JSON.stringify({
            req_0: { code: 0, data: { songList: songsByMid[sMid] ?? [] } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('fcg_v8_simsinger.fcg')) {
        return new Response(
          JSON.stringify({
            singers: {
              items: [
                { mid: 'mid-mayday', name: '五月天' },
                { mid: 'mid-blocked', name: '屏蔽歌手' },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const bundle = await buildServer({
      dataDir,
      adapters: registry,
      enableScheduler: false,
    });
    cleanups.push(async () => {
      await bundle.app.close();
    });

    const now = Date.now();
    // Seed QQ + Spotify accounts
    bundle.ctx.db
      .insert(platformAccounts)
      .values([
        {
          id: 'acc-qq',
          platform: 'qqmusic',
          displayName: 'My QQ',
          authMode: 'cookie',
          credentialsEncrypted: encryptJson({ mode: 'cookie', cookie: 'uin=1; qm_keyst=k' }, dataDir),
          healthStatus: 'ACTIVE',
          createdAt: now,
        },
        {
          id: 'acc-sp',
          platform: 'spotify',
          displayName: 'My Spotify',
          authMode: 'oauth',
          credentialsEncrypted: encryptJson(
            { clientId: 'cid', redirectUri: 'http://127.0.0.1/cb', refreshToken: 'rt', accessToken: 'at' },
            dataDir,
          ),
          healthStatus: 'ACTIVE',
          createdAt: now,
        },
      ])
      .run();

    // Seed library tracks: 3 tracks by 周杰伦 (including 晴天), 2 tracks by 林俊杰
    bundle.ctx.db
      .insert(syncRules)
      .values({
        id: 'rule-1',
        name: 'QQ -> Spotify',
        sourceAccountId: 'acc-qq',
        sourcePlaylistId: 'qq-fav',
        sourcePlaylistName: '我喜欢',
        targetAccountId: 'acc-sp',
        targetPlaylistId: 'sp-liked',
        targetPlaylistName: 'Liked Songs',
        syncMode: 'APPEND_ONLY',
        versionPolicy: 'PREFER_STUDIO',
        pollIntervalMinutes: 60,
        enabled: true,
        createdAt: now,
      })
      .run();

    const seedTracks = [
      { key: 'qqmusic:qq-mid-qingtian', id: 'qq-mid-qingtian', title: '晴天', artist: '周杰伦' },
      { key: 'qqmusic:qq-mid-daoxiang', id: 'qq-mid-daoxiang', title: '稻香', artist: '周杰伦' },
      { key: 'qqmusic:qq-mid-yequ', id: 'qq-mid-yequ', title: '夜曲', artist: '周杰伦' },
      { key: 'qqmusic:qq-mid-caocao', id: 'qq-mid-caocao', title: '曹操', artist: '林俊杰' },
      { key: 'qqmusic:qq-mid-kexi', id: 'qq-mid-kexi', title: '可惜没如果', artist: '林俊杰' },
    ];
    for (const s of seedTracks) {
      bundle.ctx.db
        .insert(trackCatalogCache)
        .values({
          cacheKey: s.key,
          platform: 'qqmusic',
          trackId: s.id,
          title: s.title,
          artistsJson: JSON.stringify([s.artist]),
          versionType: 'STUDIO',
          versionConfidence: 0.95,
          classifierSource: 'RULE',
          updatedAt: now,
        })
        .run();
      bundle.ctx.db
        .insert(syncTrackMappings)
        .values({
          id: `map-${s.id}`,
          ruleId: 'rule-1',
          sourceTrackKey: s.key,
          targetTrackKey: s.key,
          status: 'SYNCED',
          matchScore: 1,
          lastSyncedAt: now,
          direction: 'FORWARD',
        })
        .run();
    }
    // Star one 周杰伦 track to verify starred weighting
    bundle.ctx.db
      .insert(libraryTrackAnnotations)
      .values({
        cacheKey: 'qqmusic:qq-mid-qingtian',
        starred: true,
        tagsJson: '[]',
        updatedAt: now,
      })
      .run();

    // 1. Check artist affinity API
    const artRes = await bundle.app.inject({ method: 'GET', url: '/api/daily-discovery/artists' });
    expect(artRes.statusCode).toBe(200);
    const artBody = artRes.json<{ artists: Array<{ name: string; trackCount: number }> }>();
    expect(artBody.artists[0]?.name).toBe('周杰伦');
    expect(artBody.artists[0]?.trackCount).toBe(3);

    // 2. Create 1-click managed Daily Discovery playlists on QQ Music AND Spotify
    const createQQ = await bundle.app.inject({
      method: 'POST',
      url: '/api/daily-discovery/targets/create-playlist',
      payload: { accountId: 'acc-qq', name: 'Tunesync 每日发现', mode: 'replace' },
    });
    expect(createQQ.statusCode).toBe(201);
    const createSp = await bundle.app.inject({
      method: 'POST',
      url: '/api/daily-discovery/targets/create-playlist',
      payload: { accountId: 'acc-sp', name: 'Tunesync Daily Discovery', mode: 'replace' },
    });
    expect(createSp.statusCode).toBe(201);

    // 3. Block an artist + configure exploration ratio & schedule
    const blockRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/daily-discovery/artists/block',
      payload: { artist: '屏蔽歌手', active: true },
    });
    expect(blockRes.statusCode).toBe(200);

    const putCfg = await bundle.app.inject({
      method: 'PUT',
      url: '/api/daily-discovery/config',
      payload: {
        enabled: true,
        scheduleTime: '08:00',
        trackCount: 10,
        maxPerArtist: 2,
        cooldownDays: 30,
        exploreRatio: 30,
        useAiExplore: false,
        preferStudioOnly: true,
      },
    });
    expect(putCfg.statusCode).toBe(200);
    expect(putCfg.json().nextRunAt).toBeTypeOf('number');

    // 4. Generate Day 1 Daily Discovery & verify multi-target push + exclusions
    const gen1 = await bundle.app.inject({
      method: 'POST',
      url: '/api/daily-discovery/generate',
      payload: { pushToTargets: true, runDate: '2026-12-10' },
    });
    expect(gen1.statusCode).toBe(200);
    const run1 = gen1.json<{
      id: string;
      trackCount: number;
      tracks: Array<{ id: string; title: string; artists: string[]; sourceKind: string }>;
      pushedTargets: Array<{ platform: string; addedCount: number; status: string }>;
    }>();

    const titles1 = run1.tracks.map((t) => t.title);
    expect(titles1).toContain('七里香');
    expect(titles1).toContain('江南');
    expect(titles1).toContain('温柔'); // from similar-artist graph (五月天)
    expect(titles1).not.toContain('晴天'); // already in library
    expect(titles1).not.toContain('七里香 (伴奏)'); // instrumental junk filtered
    expect(titles1).not.toContain('中国梦·我的梦'); // 5+ singer ensemble chorus filtered
    expect(run1.tracks.every((t) => !t.artists.includes('屏蔽歌手'))).toBe(true);

    // Both QQ Music and Spotify received the pushed tracks!
    expect(run1.pushedTargets).toHaveLength(2);
    expect(qqAdapter.addedCalls.length).toBeGreaterThan(0);
    expect(spAdapter.addedCalls.length).toBeGreaterThan(0);

    // 5. Historical search ("时光机反查")
    const histSearch = await bundle.app.inject({
      method: 'GET',
      url: `/api/daily-discovery/history?search=${encodeURIComponent('七里香')}`,
    });
    expect(histSearch.statusCode).toBe(200);
    const histBody = histSearch.json<{ matchedTracks: Array<{ id: string; title: string; runDate: string }> }>();
    const qilixiangHist = histBody.matchedTracks.find((t) => t.title === '七里香');
    expect(qilixiangHist).toBeDefined();
    expect(qilixiangHist?.runDate).toBe('2026-12-10');

    // 6. One-click save a historical recommended track into Spotify Liked Songs
    const targetTrackId = qilixiangHist!.id;
    const saveRes = await bundle.app.inject({
      method: 'POST',
      url: `/api/daily-discovery/tracks/${encodeURIComponent(targetTrackId)}/save`,
      payload: { accountId: 'acc-sp', playlistId: 'sp-liked', playlistName: 'Liked Songs' },
    });
    expect(saveRes.statusCode).toBe(200);
    expect(saveRes.json().matchedPlatformTrackId).toBe('sp-track-qilixiang');
    expect(saveRes.json().track.savedToPlaylists[0]?.playlistName).toBe('Liked Songs');

    // 7. Cooldown enforcement: generating Day 2 immediately does NOT repeat any Day 1 track!
    const gen2 = await bundle.app.inject({
      method: 'POST',
      url: '/api/daily-discovery/generate',
      payload: { pushToTargets: false, runDate: '2026-12-11' },
    });
    expect(gen2.statusCode).toBe(200);
    const run2 = gen2.json<{ tracks: Array<{ title: string }> }>();
    const overlap = run2.tracks.filter((t) => titles1.includes(t.title));
    expect(overlap).toHaveLength(0);

    // 8. Safety guardrails on /api/daily-discovery/targets/bind-empty:
    // 8a. Reject system Favorites / Liked Songs even when empty
    const bindFav = await bundle.app.inject({
      method: 'POST',
      url: '/api/daily-discovery/targets/bind-empty',
      payload: {
        accountId: 'acc-sp',
        playlistId: 'loved',
        playlistName: 'Favorite tracks',
        mode: 'replace',
      },
    });
    expect(bindFav.statusCode).toBe(400);
    expect(bindFav.json().error).toContain('系统收藏夹');

    // 8b. Reject non-empty playlist (acc-sp's created daily playlist already has tracks from Day 1!)
    const spCreatedId = createSp.json<{ target: { playlistId: string } }>().target.playlistId;
    const bindNonEmpty = await bundle.app.inject({
      method: 'POST',
      url: '/api/daily-discovery/targets/bind-empty',
      payload: {
        accountId: 'acc-sp',
        playlistId: spCreatedId,
        playlistName: 'My Curated List',
        mode: 'replace',
      },
    });
    expect(bindNonEmpty.statusCode).toBe(400);
    expect(bindNonEmpty.json().error).toContain('仅支持绑定空歌单');

    // 8c. Allow a genuinely empty custom playlist and mark it managedByTunesync=true
    const bindEmptyOk = await bundle.app.inject({
      method: 'POST',
      url: '/api/daily-discovery/targets/bind-empty',
      payload: {
        accountId: 'acc-sp',
        playlistId: 'sp-brand-new-empty',
        playlistName: '我的空白日推歌单',
        mode: 'replace',
      },
    });
    expect(bindEmptyOk.statusCode).toBe(201);
    expect(bindEmptyOk.json().target.managedByTunesync).toBe(true);

    // 9. Delete a local Daily Discovery archive run cleanly (and verify 404 on refetch)
    const delRunRes = await bundle.app.inject({
      method: 'DELETE',
      url: `/api/daily-discovery/runs/${encodeURIComponent(run1.id)}`,
    });
    expect(delRunRes.statusCode).toBe(200);
    const getDeleted = await bundle.app.inject({
      method: 'GET',
      url: `/api/daily-discovery/runs/${encodeURIComponent(run1.id)}`,
    });
    expect(getDeleted.statusCode).toBe(404);
  });

  it('QQMusicAdapter.createPlaylist parses nested data.result, handles code=80081 safely, and reports code=1000 Cookie expiry', async () => {
    const adapter = new QQMusicAdapter();
    const qqAccount = {
      id: 'acc-qq-real',
      platform: 'qqmusic' as const,
      displayName: 'QQ',
      storefront: null,
      authMode: 'cookie',
      credentials: {
        mode: 'cookie' as const,
        cookie: 'uin=123456; qm_keyst=Q_H_L_test; tmeLoginType=2',
      },
    };

    const capturedPayloads: Array<{ url: string; body: Record<string, unknown> }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      capturedPayloads.push({ url, body: parsedBody });
      const req0 = parsedBody.req_0 as { module?: string; method?: string; param?: { dirName?: string } } | undefined;
      if (req0?.method === 'AddPlaylist' && req0.param?.dirName === 'Expired Test') {
        return new Response(JSON.stringify({ code: 0, req_0: { code: 1000 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (req0?.method === 'AddPlaylist' && req0.param?.dirName === 'Existing Empty') {
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: {
              code: 80081,
              data: { retCode: 0, result: { dirId: 22, tid: 9820769487 } },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (req0?.method === 'AddPlaylist' && req0.param?.dirName === 'Existing NonEmpty') {
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: {
              code: 80081,
              data: { retCode: 0, result: { dirId: 23, tid: 9820769488 } },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (req0?.method === 'GetPlaylistByUin') {
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: {
              code: 0,
              data: {
                v_playlist: [
                  { dirId: 22, tid: 9820769487, dirName: 'Existing Empty', songNum: 0 },
                  { dirId: 23, tid: 9820769488, dirName: 'Existing NonEmpty', songNum: 42 },
                ],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (req0?.method === 'AddPlaylist') {
        return new Response(
          JSON.stringify({
            code: 0,
            req_0: {
              code: 0,
              data: {
                retCode: 0,
                result: { dirId: 18, tid: 9876543210, dirName: 'Tunesync 每日发现' },
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ code: 0, req_0: { code: 0, data: { retCode: 0 } } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const created = await adapter.createPlaylist(qqAccount, {
      name: 'Tunesync 每日发现',
      description: 'Daily Mix',
      isPublic: false,
    });
    expect(created.id).toBe('9876543210');
    expect(created.name).toBe('Tunesync 每日发现');
    expect(capturedPayloads[0]?.url).toContain('u.y.qq.com/cgi-bin/musicu.fcg');
    const firstReq = capturedPayloads[0]?.body.req_0 as {
      module: string;
      method: string;
      param: { bFmtUtf8: boolean; dirName: string };
    };
    expect(firstReq.module).toBe('music.musicasset.PlaylistBaseWrite');
    expect(firstReq.method).toBe('AddPlaylist');
    expect(firstReq.param.bFmtUtf8).toBe(true);
    expect(firstReq.param.dirName).toBe('Tunesync 每日发现');

    // Subsequent addTracks should reuse cached dirId=18 directly without calling fcg_user_created_diss
    await adapter.addTracks(qqAccount, '9876543210', ['100001']);
    const addCall = capturedPayloads.find(
      (c) => (c.body.req_0 as { method?: string } | undefined)?.method === 'AddSonglist',
    );
    expect((addCall?.body.req_0 as { param?: { dirId?: number } } | undefined)?.param?.dirId).toBe(18);

    // code=80081 on an empty same-name playlist safely reuses it
    const reused = await adapter.createPlaylist(qqAccount, { name: 'Existing Empty' });
    expect(reused.id).toBe('9820769487');

    // code=80081 on a non-empty same-name playlist refuses to overwrite
    await expect(
      adapter.createPlaylist(qqAccount, { name: 'Existing NonEmpty' }),
    ).rejects.toThrow(/已存在同名歌单.*42.*80081/);

    // Expired Cookie (code=1000) throws a clear actionable message
    await expect(
      adapter.createPlaylist(qqAccount, { name: 'Expired Test' }),
    ).rejects.toThrow(/登录态已过期.*code=1000/);

    expect(fetchSpy).toHaveBeenCalled();
  });

  it('supports coexisting Ollama + Cloud LLM scope routing and prevents QQ subtitle/Live tracks from hijacking Studio trackIds', async () => {
    const dataDir = createTempDataDir();
    const bundle = await buildServer({ dataDir, adapters: new AdapterRegistry() });
    cleanups.push(async () => {
      await bundle.app.close();
      bundle.ctx.sqlite.close();
    });

    // 1. Configure BOTH local Ollama (syncMatching) AND Cloud LLM (discovery) simultaneously
    const putDual = await bundle.app.inject({
      method: 'PUT',
      url: '/api/settings/ai',
      payload: {
        mode: 'ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        model: 'qwen2.5:3b',
        ollama: {
          enabled: true,
          baseUrl: 'http://127.0.0.1:11434/v1',
          model: 'qwen2.5:3b',
        },
        cloud: {
          enabled: true,
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'deepseek-chat',
          apiKey: 'sk-deepseek-secret-key',
        },
        routing: {
          syncMatching: 'ollama',
          discovery: 'openai_compatible',
        },
      },
    });
    expect(putDual.statusCode).toBe(200);
    const body = putDual.json<{
      mode: string;
      hasApiKey: boolean;
      ollama: { enabled: boolean; model: string };
      cloud: { enabled: boolean; model: string; hasApiKey: boolean; apiKey?: string };
      routing: { syncMatching: string; discovery: string };
    }>();
    expect(body.mode).toBe('ollama');
    expect(body.hasApiKey).toBe(true);
    expect(body.ollama.enabled).toBe(true);
    expect(body.cloud.enabled).toBe(true);
    expect(body.cloud.hasApiKey).toBe(true);
    expect(body.cloud.apiKey).toBeUndefined(); // API key must never leak in GET/PUT responses
    expect(body.routing).toEqual({ syncMatching: 'ollama', discovery: 'openai_compatible' });

    // Verify scope resolution returns Ollama for sync_matching and Cloud with API key for discovery
    const syncAi = bundle.syncService.getAiSettingsForScope('sync_matching');
    expect(syncAi.mode).toBe('ollama');
    expect(syncAi.model).toBe('qwen2.5:3b');

    const discAi = bundle.syncService.getAiSettingsForScope('discovery');
    expect(discAi.mode).toBe('openai_compatible');
    expect(discAi.model).toBe('deepseek-chat');
    expect(discAi.apiKey).toBe('sk-deepseek-secret-key');

    // Re-saving without cloud.apiKey preserves existing encrypted cloud API key
    const putUpdate = await bundle.app.inject({
      method: 'PUT',
      url: '/api/settings/ai',
      payload: {
        mode: 'ollama',
        ollama: { enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:7b' },
        cloud: { enabled: true, baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner', apiKey: '' },
        routing: { syncMatching: 'ollama', discovery: 'openai_compatible' },
      },
    });
    expect(putUpdate.statusCode).toBe(200);
    expect(bundle.syncService.getAiSettingsForScope('discovery').apiKey).toBe('sk-deepseek-secret-key');
    expect(bundle.syncService.getAiSettingsForScope('discovery').model).toBe('deepseek-reasoner');
    expect(bundle.syncService.getAiSettingsForScope('sync_matching').model).toBe('qwen2.5:7b');

    // 2. Verify QQ Music subtitle/Live/伴奏 filtering & Studio mid preservation
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('smartbox_new.fcg')) {
        return new Response(
          JSON.stringify({
            data: { singer: { itemlist: [{ mid: 'singer-fan', name: '范玮琪' }] } },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('musicu.fcg')) {
        return new Response(
          JSON.stringify({
            req_0: {
              data: {
                songList: [
                  {
                    songInfo: {
                      mid: 'mid-studio-dream',
                      name: '最初的梦想',
                      title: '最初的梦想',
                      subtitle: '',
                      interval: 296,
                      singer: [{ name: '范玮琪' }],
                      album: { name: '最初的梦想', mid: 'alb1' },
                    },
                  },
                  {
                    songInfo: {
                      mid: 'mid-live-dream',
                      name: '最初的梦想',
                      title: '最初的梦想',
                      subtitle: '上海尊享会 Live',
                      interval: 310,
                      singer: [{ name: '范玮琪' }],
                      album: { name: '范玮琪上海尊享会', mid: 'alb2' },
                    },
                  },
                  {
                    songInfo: {
                      mid: 'mid-acc-wait',
                      name: '再等一等',
                      title: '再等一等',
                      subtitle: '伴奏',
                      interval: 233,
                      singer: [{ name: '范玮琪' }],
                      album: { name: '再等一等', mid: 'alb3' },
                    },
                  },
                ],
              },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ data: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const tracks = await bundle.dailyDiscoveryService.fetchArtistTopTracks('范玮琪', true);
    const dream = tracks.find((t) => t.title === '最初的梦想');
    expect(dream).toBeDefined();
    expect(dream?.platformLinks.qqmusic?.trackId).toBe('mid-studio-dream'); // NOT overwritten by mid-live-dream!
    const waitTrack = tracks.find((t) => t.title === '再等一等');
    expect(waitTrack?.subtitle).toBe('伴奏');
  });

  it('AI Taste Curator strictly requires Cloud LLM, drops hallucinated tracks, verifies real catalog hits, and exports to target app', async () => {
    const dataDir = createTempDataDir();
    const spAdapter = createFakeAdapter('spotify', new Map(), [
      {
        platform: 'spotify',
        trackId: 'sp-aiaiai',
        title: '爱爱爱',
        artists: ['方大同'],
        album: '爱爱爱',
        durationMs: 215000,
      },
      {
        platform: 'spotify',
        trackId: 'sp-plastic-love',
        title: 'Plastic Love',
        artists: ['Mariya Takeuchi'],
        album: 'Variety',
        durationMs: 292000,
      },
    ]);
    const qqCurateAdapter = createFakeAdapter('qqmusic', new Map(), [
      {
        platform: 'qqmusic',
        trackId: 'qq-aiaiai-studio',
        title: '爱爱爱',
        artists: ['方大同'],
        album: '爱爱爱',
        durationMs: 215000,
      },
      {
        platform: 'qqmusic',
        trackId: 'qq-plastic-love',
        title: 'Plastic Love',
        artists: ['Mariya Takeuchi'],
        album: 'Variety',
        durationMs: 292000,
      },
    ]);
    const registry = new AdapterRegistry({ spotify: spAdapter, qqmusic: qqCurateAdapter });
    const bundle = await buildServer({ dataDir, adapters: registry });
    cleanups.push(async () => {
      await bundle.app.close();
      bundle.ctx.sqlite.close();
    });

    const now = Date.now();
    bundle.ctx.db
      .insert(platformAccounts)
      .values([
        {
          id: 'acc-sp-curate',
          platform: 'spotify',
          displayName: 'My Spotify',
          authMode: 'oauth',
          credentialsEncrypted: encryptJson(
            { clientId: 'cid', redirectUri: 'http://127.0.0.1/cb', refreshToken: 'rt', accessToken: 'at' },
            dataDir,
          ),
          healthStatus: 'ACTIVE',
          createdAt: now,
        },
        {
          id: 'acc-qq-curate',
          platform: 'qqmusic',
          displayName: 'My QQ',
          authMode: 'cookie',
          credentialsEncrypted: encryptJson({ mode: 'cookie', cookie: 'uin=1; qm_keyst=k' }, dataDir),
          healthStatus: 'ACTIVE',
          createdAt: now,
        },
      ])
      .run();

    // 1. With ONLY local Ollama enabled (no Cloud LLM), curator MUST refuse with 400!
    await bundle.app.inject({
      method: 'PUT',
      url: '/api/settings/ai',
      payload: {
        mode: 'ollama',
        ollama: { enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:3b' },
        cloud: { enabled: false, baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
        routing: { syncMatching: 'ollama', discovery: 'disabled' },
      },
    });

    const statusBefore = await bundle.app.inject({
      method: 'GET',
      url: '/api/daily-discovery/curator/status',
    });
    expect(statusBefore.statusCode).toBe(200);
    expect(statusBefore.json().cloudReady).toBe(false);

    const blockedGen = await bundle.app.inject({
      method: 'POST',
      url: '/api/daily-discovery/curator/generate',
      payload: { languages: ['Mandopop'], eras: ['2000s'], trackCount: 10 },
    });
    expect(blockedGen.statusCode).toBe(400);
    expect(blockedGen.json().error).toContain('云端大模型');

    // 2. Enable external Cloud LLM alongside local Ollama
    await bundle.app.inject({
      method: 'PUT',
      url: '/api/settings/ai',
      payload: {
        mode: 'ollama',
        ollama: { enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:3b' },
        cloud: {
          enabled: true,
          baseUrl: 'https://cloud-llm.mock/v1',
          model: 'gemini-2.5-pro',
          apiKey: 'sk-cloud-key',
        },
        routing: { syncMatching: 'ollama', discovery: 'openai_compatible' },
      },
    });

    const statusAfter = await bundle.app.inject({
      method: 'GET',
      url: '/api/daily-discovery/curator/status',
    });
    expect(statusAfter.json().cloudReady).toBe(true);
    expect(statusAfter.json().cloudModel).toBe('gemini-2.5-pro');

    // 3. Mock Cloud LLM + real QQ/Deezer catalog verification (LLM returns 2 real tracks + 1 hallucinated fake track!)
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes('cloud-llm.mock/v1/chat/completions')) {
        const authHeader = (init?.headers as Record<string, string> | undefined)?.Authorization;
        expect(authHeader).toBe('Bearer sk-cloud-key');
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    playlistTitle: '深夜微醺复古律动',
                    playlistDescription: '融合华语灵魂 R&B 与东京 City Pop 的深夜氛围精选',
                    tasteAnalysis: '延续你曲库中的旋律流畅感，往复古律动与灵魂乐方向延伸。',
                    tracks: [
                      {
                        title: '爱爱爱',
                        artist: '方大同',
                        reason: '华语灵魂 R&B 经典律动代表作',
                        eraTag: '2000s',
                        genreTag: '华语R&B',
                      },
                      {
                        title: 'Plastic Love',
                        artist: 'Mariya Takeuchi',
                        reason: '东京深夜霓虹感 City Pop 永恒神曲',
                        eraTag: '1980s',
                        genreTag: 'City Pop',
                      },
                      {
                        title: '根本不存在的编造神曲',
                        artist: '虚构歌手XYZ',
                        reason: '测试防幻觉剔除',
                        eraTag: '2020s',
                        genreTag: 'Pop',
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (url.includes('musicu.fcg')) {
        const bodyStr = String(init?.body ?? '');
        const parsedReq = JSON.parse(bodyStr) as { comm?: { ct?: number; cv?: number } };
        expect(parsedReq.comm?.ct).toBe(19);
        expect(parsedReq.comm?.cv).toBe(1859);
        if (bodyStr.includes('爱爱爱')) {
          return new Response(
            JSON.stringify({
              req_0: {
                data: {
                  body: {
                    song: {
                      list: [
                        {
                          mid: 'qq-aiaiai-acc',
                          title: '爱爱爱',
                          subtitle: '伴奏',
                          interval: 215,
                          singer: [{ name: '方大同' }],
                          album: { name: '爱爱爱' },
                        },
                        {
                          mid: 'qq-aiaiai-studio',
                          title: '爱爱爱',
                          subtitle: '',
                          interval: 215,
                          singer: [{ name: '方大同' }],
                          album: { name: '爱爱爱', mid: 'alb-aiaiai' },
                        },
                      ],
                    },
                  },
                },
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ req_0: { data: { body: { song: { list: [] } } } } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (url.includes('/search?q=')) {
        if (decodeURIComponent(url).toLowerCase().includes('plastic love')) {
          return new Response(
            JSON.stringify({
              data: [
                {
                  id: 888001,
                  title: 'Plastic Love',
                  duration: 292,
                  preview: 'https://cdns.deezer.com/plastic.mp3',
                  artist: { name: 'Mariya Takeuchi' },
                  album: { title: 'Variety', cover_medium: 'https://img/variety.jpg' },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      return new Response(JSON.stringify({}), { status: 200 });
    });

    const genRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/daily-discovery/curator/generate',
      payload: {
        languages: ['Mandopop', 'J-Pop / Anime'],
        eras: ['1980s', '2000s'],
        genres: ['R&B / Soul', 'Jazz / City Pop'],
        moods: ['Late Night Solitude'],
        versionPref: 'STUDIO',
        libraryBlend: 'balanced',
        excludeLibrary: true,
        trackCount: 15,
      },
    });
    expect(genRes.statusCode).toBe(200);
    const curated = genRes.json<{
      id: string;
      title: string;
      modelName: string;
      verifiedCount: number;
      droppedUnverifiedCount: number;
      droppedCandidates: Array<{ title: string; artist: string; reason: string; detail: string }>;
      tracks: Array<{ title: string; platformLinks: Record<string, { trackId: string }> }>;
    }>();
    expect(curated.title).toBe('深夜微醺复古律动');
    expect(curated.modelName).toBe('gemini-2.5-pro');
    expect(curated.verifiedCount).toBe(2);
    expect(curated.droppedUnverifiedCount).toBe(1); // Hallucinated track dropped!
    expect(curated.droppedCandidates).toHaveLength(1);
    expect(curated.droppedCandidates[0]).toMatchObject({
      title: '根本不存在的编造神曲',
      artist: '虚构歌手XYZ',
      reason: 'NOT_FOUND',
    });
    const aiaiai = curated.tracks.find((t) => t.title === '爱爱爱');
    expect(aiaiai?.platformLinks.qqmusic?.trackId).toBe('qq-aiaiai-studio'); // Studio picked over 伴奏!

    // 4. Export full curated playlist to BOTH Spotify AND QQ Music in one batch call!
    const expRes = await bundle.app.inject({
      method: 'POST',
      url: `/api/daily-discovery/curator/${encodeURIComponent(curated.id)}/export`,
      payload: {
        accountIds: ['acc-sp-curate', 'acc-qq-curate'],
        playlistName: '深夜微醺复古律动',
      },
    });
    expect(expRes.statusCode).toBe(200);
    expect(expRes.json().records).toHaveLength(2);
    expect(expRes.json().failed).toHaveLength(0);
    expect(spAdapter.addedCalls[0]?.ids).toEqual(
      expect.arrayContaining(['sp-aiaiai', 'sp-plastic-love']),
    );
    expect(qqCurateAdapter.addedCalls[0]?.ids).toEqual(
      expect.arrayContaining(['qq-aiaiai-studio', 'qq-plastic-love']),
    );

    // 5. History & Delete
    const histRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/daily-discovery/curator/history',
    });
    expect(histRes.statusCode).toBe(200);
    expect(histRes.json().playlists).toHaveLength(1);
    expect(histRes.json().playlists[0].exportedTargets).toHaveLength(2);

    const delRes = await bundle.app.inject({
      method: 'DELETE',
      url: `/api/daily-discovery/curator/${encodeURIComponent(curated.id)}`,
    });
    expect(delRes.statusCode).toBe(200);

    // 6. Background mode with preferred verifyPlatforms=['spotify'] + excludeCuratedId anti-repeat ("再来一批")
    const bgRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/daily-discovery/curator/generate',
      payload: {
        languages: ['Mandopop', 'Japanese / J-Pop'],
        genres: ['Anime OP / ED & Insert Songs'],
        verifyPlatforms: ['spotify'],
        trackCount: 12,
        background: true,
      },
    });
    expect(bgRes.statusCode).toBe(202);
    const bgPending = bgRes.json<{ id: string; status: string }>();
    expect(bgPending.status).toBe('GENERATING');

    // Poll history until the background task settles to READY (verified directly via Spotify adapter!)
    let settled:
      | {
          id?: string;
          status?: string;
          verifiedCount?: number;
          tracks?: Array<{ title: string; platformLinks?: Record<string, { trackId: string }> }>;
        }
      | undefined;
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 25));
      const poll = await bundle.app.inject({
        method: 'GET',
        url: '/api/daily-discovery/curator/history',
      });
      settled = poll
        .json<{
          playlists: Array<{
            id: string;
            status?: string;
            verifiedCount?: number;
            tracks?: Array<{ title: string; platformLinks?: Record<string, { trackId: string }> }>;
          }>;
        }>()
        .playlists.find((p) => p.id === bgPending.id);
      if (settled && settled.status !== 'GENERATING') break;
    }
    expect(settled?.status).toBe('READY');
    expect(settled?.verifiedCount).toBe(2);
    expect(settled?.tracks?.every((t) => Boolean(t.platformLinks?.spotify?.trackId))).toBe(true);
  });

  it('supports stage taste focus, obscurity level, weekly theme rotation, and sourceRuleIds scoping', async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-dd-scope-'));
    cleanups.push(async () => {
      fs.rmSync(dataDir, { recursive: true, force: true });
    });
    const bundle = await buildServer({ dataDir, enableScheduler: false });
    cleanups.push(async () => {
      await bundle.app.close();
    });
    const now = Date.now();

    bundle.ctx.db
      .insert(platformAccounts)
      .values({
        id: 'acc-qq-scope',
        platform: 'qqmusic',
        displayName: 'QQ Scope',
        authMode: 'public_only',
        credentialsEncrypted: encryptJson({ mode: 'public_only' }, dataDir),
        healthStatus: 'ACTIVE',
        createdAt: now,
      })
      .run();

    bundle.ctx.db
      .insert(syncRules)
      .values([
        {
          id: 'rule-cpop',
          name: '华语歌单',
          sourceAccountId: 'acc-qq-scope',
          sourcePlaylistId: 'pl-cpop',
          sourcePlaylistName: '华语',
          targetAccountId: 'acc-qq-scope',
          targetPlaylistId: 'pl-cpop-dst',
          targetPlaylistName: '华语备份',
          syncMode: 'APPEND_ONLY',
          versionPolicy: 'PREFER_STUDIO',
          pollIntervalMinutes: 60,
          enabled: true,
          createdAt: now,
        },
        {
          id: 'rule-acg',
          name: '动漫 ACG 歌单',
          sourceAccountId: 'acc-qq-scope',
          sourcePlaylistId: 'pl-acg',
          sourcePlaylistName: 'ACG',
          targetAccountId: 'acc-qq-scope',
          targetPlaylistId: 'pl-acg-dst',
          targetPlaylistName: 'ACG备份',
          syncMode: 'APPEND_ONLY',
          versionPolicy: 'PREFER_STUDIO',
          pollIntervalMinutes: 60,
          enabled: true,
          createdAt: now,
        },
      ])
      .run();

    const tracksSeed = [
      { ruleId: 'rule-cpop', key: 'qqmusic:c1', id: 'c1', title: '稻香', artist: '周杰伦' },
      { ruleId: 'rule-cpop', key: 'qqmusic:c2', id: 'c2', title: '夜曲', artist: '周杰伦' },
      { ruleId: 'rule-acg', key: 'qqmusic:a1', id: 'a1', title: 'アイドル', artist: 'YOASOBI' },
      { ruleId: 'rule-acg', key: 'qqmusic:a2', id: 'a2', title: '夜に駆ける', artist: 'YOASOBI' },
    ];
    for (const s of tracksSeed) {
      bundle.ctx.db
        .insert(trackCatalogCache)
        .values({
          cacheKey: s.key,
          platform: 'qqmusic',
          trackId: s.id,
          title: s.title,
          artistsJson: JSON.stringify([s.artist]),
          versionType: 'STUDIO',
          versionConfidence: 0.95,
          classifierSource: 'RULE',
          updatedAt: now,
        })
        .run();
      bundle.ctx.db
        .insert(syncTrackMappings)
        .values({
          id: `map-${s.id}`,
          ruleId: s.ruleId,
          sourceTrackKey: s.key,
          targetTrackKey: s.key,
          status: 'SYNCED',
          matchScore: 1,
          lastSyncedAt: now,
          direction: 'FORWARD',
        })
        .run();
    }

    // 1. Focus on Japanese ACG + deep cuts + weekly rotation + scope strictly to rule-acg
    const putRes = await bundle.app.inject({
      method: 'PUT',
      url: '/api/daily-discovery/config',
      payload: {
        focusTags: ['japanese_acg'],
        focusPrompt: '偏好日系燃曲与动漫原声',
        obscurityLevel: 'deep_cuts',
        weeklyRotation: true,
        sourceRuleIds: ['rule-acg'],
      },
    });
    expect(putRes.statusCode).toBe(200);
    const updatedCfg = putRes.json<{
      focusTags: string[];
      focusPrompt: string;
      obscurityLevel: string;
      weeklyRotation: boolean;
      sourceRuleIds: string[];
    }>();
    expect(updatedCfg.focusTags).toEqual(['japanese_acg']);
    expect(updatedCfg.focusPrompt).toBe('偏好日系燃曲与动漫原声');
    expect(updatedCfg.obscurityLevel).toBe('deep_cuts');
    expect(updatedCfg.weeklyRotation).toBe(true);
    expect(updatedCfg.sourceRuleIds).toEqual(['rule-acg']);

    // 2. Artist affinity is strictly scoped to rule-acg (YOASOBI only, 周杰伦 excluded from seeds)
    const artRes = await bundle.app.inject({ method: 'GET', url: '/api/daily-discovery/artists' });
    expect(artRes.statusCode).toBe(200);
    const artNames = artRes
      .json<{ artists: Array<{ name: string }> }>()
      .artists.map((a: { name: string }) => a.name);
    expect(artNames).toEqual(['YOASOBI']);

    // 3. Clearing sourceRuleIds + focusing japanese_acg ranks YOASOBI above 周杰伦 despite equal track counts
    await bundle.app.inject({
      method: 'PUT',
      url: '/api/daily-discovery/config',
      payload: { sourceRuleIds: [] },
    });
    const artAllRes = await bundle.app.inject({ method: 'GET', url: '/api/daily-discovery/artists' });
    const rankedAll = artAllRes.json<{ artists: Array<{ name: string; affinityScore: number }> }>().artists;
    expect(rankedAll[0]?.name).toBe('YOASOBI');
    expect(rankedAll[0]!.affinityScore).toBeGreaterThan(rankedAll[1]!.affinityScore);
  });
});
