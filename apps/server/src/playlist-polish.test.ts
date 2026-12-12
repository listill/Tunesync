import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CanonicalTrack, PlaylistSummary } from '@tunesync/shared';
import {
  AdapterRegistry,
  type MusicPlatformAdapter,
  type PlatformCredentials,
} from './adapters/index.js';
import { buildServer } from './app.js';
import { encryptJson, platformAccounts } from './db/index.js';

const tempDirs: string[] = [];
const cleanups: Array<() => Promise<void>> = [];

function createTempDataDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-polish-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function createPolishFakeAdapter(
  playlists: Map<string, CanonicalTrack[]>,
  catalog: CanonicalTrack[],
): MusicPlatformAdapter<PlatformCredentials> & {
  callLog: Array<{ op: 'add' | 'remove'; ids: string[] }>;
} {
  const callLog: Array<{ op: 'add' | 'remove'; ids: string[] }> = [];
  return {
    platform: 'spotify',
    callLog,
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
    async searchByIsrc() {
      return new Map();
    },
    async searchTracks(_acc, query) {
      const q = (query.title || '').toLowerCase();
      return catalog.filter((t) => t.title.toLowerCase().includes(q));
    },
    async addTracks(_acc, playlistId, trackIds) {
      callLog.push({ op: 'add', ids: [...trackIds] });
      const cur = playlists.get(playlistId) ?? [];
      for (const id of trackIds) {
        const hit = catalog.find((t) => t.trackId === id);
        if (hit) cur.push(hit);
      }
      playlists.set(playlistId, cur);
    },
    async removeTracks(_acc, playlistId, trackIds) {
      callLog.push({ op: 'remove', ids: [...trackIds] });
      const rm = new Set(trackIds);
      const cur = playlists.get(playlistId) ?? [];
      playlists.set(
        playlistId,
        cur.filter((t) => !rm.has(t.trackId)),
      );
    },
  };
}

describe('Playlist Polish & Version Upgrade Audit', () => {
  it('detects duplicates, applies deduplicate and safe sort with mismatch guard', async () => {
    const dataDir = createTempDataDir();
    const trackZ: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'tr-z',
      title: '晴天',
      artists: ['周杰伦'],
      album: '叶惠美',
      durationMs: 269_000,
    };
    const trackZCompDup: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'tr-z-comp',
      title: '晴天',
      artists: ['周杰伦'],
      album: '周杰伦 精选合辑',
      durationMs: 269_000,
    };
    const trackA: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'tr-a',
      title: 'Bohemian Rhapsody',
      artists: ['Queen'],
      album: 'A Night at the Opera',
      durationMs: 354_000,
    };

    const catalog = [trackZ, trackZCompDup, trackA];
    const playlists = new Map<string, CanonicalTrack[]>([
      ['pl-1', [trackZCompDup, trackZ, trackA]],
    ]);
    const adapter = createPolishFakeAdapter(playlists, catalog);
    const bundle = await buildServer({
      dataDir,
      adapters: new AdapterRegistry({ spotify: adapter }),
      enableScheduler: false,
    });
    cleanups.push(async () => {
      await bundle.app.close();
    });

    bundle.ctx.db
      .insert(platformAccounts)
      .values({
        id: 'acc-1',
        platform: 'spotify',
        displayName: 'Test Spotify',
        authMode: 'oauth',
        credentialsEncrypted: encryptJson({ accessToken: 'tok' }, dataDir),
        healthStatus: 'ACTIVE',
        createdAt: Date.now(),
      })
      .run();

    // 1. Preview detects duplicate group and keeps original album (tr-z) over compilation (tr-z-comp)
    const previewRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/playlist-polish/preview',
      payload: { accountId: 'acc-1', playlistId: 'pl-1', sortBy: 'title_asc' },
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json();
    expect(preview.totalTracks).toBe(3);
    expect(preview.duplicateCount).toBe(1);
    expect(preview.duplicateGroups).toHaveLength(1);
    expect(preview.duplicateGroups[0].keepTrackId).toBe('tr-z');
    expect(preview.duplicateGroups[0].duplicateTrackIds).toEqual(['tr-z-comp']);

    // 2. Apply deduplicate removes tr-z-comp
    const dedupRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/playlist-polish/deduplicate',
      payload: {
        accountId: 'acc-1',
        playlistId: 'pl-1',
        removals: [{ keepTrackId: 'tr-z', duplicateTrackIds: ['tr-z-comp'] }],
      },
    });
    expect(dedupRes.statusCode).toBe(200);
    expect(dedupRes.json().removedCount).toBe(1);
    expect(playlists.get('pl-1')?.map((t) => t.trackId)).toEqual(['tr-z', 'tr-a']);

    // 3. Sort mismatch guard returns 409
    const badSortRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/playlist-polish/sort',
      payload: {
        accountId: 'acc-1',
        playlistId: 'pl-1',
        orderedTrackIds: ['tr-a'],
      },
    });
    expect(badSortRes.statusCode).toBe(409);

    // 4. Valid sort reorders [tr-a, tr-z]
    const sortRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/playlist-polish/sort',
      payload: {
        accountId: 'acc-1',
        playlistId: 'pl-1',
        orderedTrackIds: ['tr-a', 'tr-z'],
      },
    });
    expect(sortRes.statusCode).toBe(200);
    expect(sortRes.json().reorderedCount).toBe(2);
    expect(playlists.get('pl-1')?.map((t) => t.trackId)).toEqual(['tr-a', 'tr-z']);
  });

  it('scans compilation, live-to-studio, remaster upgrades, protects duet live, and adds before removing', async () => {
    const dataDir = createTempDataDir();
    const compTrack: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'cur-comp',
      title: '稻香',
      artists: ['周杰伦'],
      album: 'Jay Chou Greatest Hits',
      durationMs: 223_000,
    };
    const origAlbumTrack: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'upg-album',
      title: '稻香',
      artists: ['周杰伦'],
      album: '魔杰座',
      durationMs: 223_500,
    };
    const liveSoloTrack: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'cur-live',
      title: '夜曲 (Live)',
      artists: ['周杰伦'],
      album: '地表最强演唱会',
      durationMs: 230_000,
    };
    const studioTrack: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'upg-studio',
      title: '夜曲',
      artists: ['周杰伦'],
      album: '十一月的萧邦',
      durationMs: 226_000,
    };
    const duetLiveTrack: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'cur-duet-live',
      title: '玫瑰少年 (Live)',
      artists: ['蔡依林', '五月天'],
      album: '声生不息 Live',
      durationMs: 245_000,
    };
    const soloStudioDuetSong: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'solo-studio-nope',
      title: '玫瑰少年',
      artists: ['蔡依林'],
      album: 'Ugly Beauty',
      durationMs: 240_000,
    };
    const standardTrack: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'cur-std',
      title: 'Hotel California',
      artists: ['Eagles'],
      album: 'Hotel California',
      durationMs: 391_000,
    };
    const remasterTrack: CanonicalTrack = {
      platform: 'spotify',
      trackId: 'upg-remaster',
      title: 'Hotel California - 2013 Remaster',
      artists: ['Eagles'],
      album: 'Hotel California (2013 Remaster)',
      durationMs: 391_200,
    };

    const catalog = [
      compTrack,
      origAlbumTrack,
      liveSoloTrack,
      studioTrack,
      duetLiveTrack,
      soloStudioDuetSong,
      standardTrack,
      remasterTrack,
    ];
    const playlists = new Map<string, CanonicalTrack[]>([
      ['pl-upg', [compTrack, liveSoloTrack, duetLiveTrack, standardTrack]],
    ]);
    const adapter = createPolishFakeAdapter(playlists, catalog);
    const bundle = await buildServer({
      dataDir,
      adapters: new AdapterRegistry({ spotify: adapter }),
      enableScheduler: false,
    });
    cleanups.push(async () => {
      await bundle.app.close();
    });

    bundle.ctx.db
      .insert(platformAccounts)
      .values({
        id: 'acc-1',
        platform: 'spotify',
        displayName: 'Test Spotify',
        authMode: 'oauth',
        credentialsEncrypted: encryptJson({ accessToken: 'tok' }, dataDir),
        healthStatus: 'ACTIVE',
        createdAt: Date.now(),
      })
      .run();

    // 1. Scan upgrades
    const scanRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/playlist-polish/upgrade-scan',
      payload: { accountId: 'acc-1', playlistId: 'pl-upg' },
    });
    expect(scanRes.statusCode).toBe(200);
    const scan = scanRes.json();
    expect(scan.findings).toHaveLength(3);

    const byOld = new Map<string, { kind: string; candidateTrack: CanonicalTrack }>(
      scan.findings.map((f: { currentTrack: CanonicalTrack; kind: string; candidateTrack: CanonicalTrack }) => [
        f.currentTrack.trackId,
        f,
      ]),
    );
    expect(byOld.get('cur-comp')?.kind).toBe('COMPILATION_TO_ALBUM');
    expect(byOld.get('cur-comp')?.candidateTrack.trackId).toBe('upg-album');
    expect(byOld.get('cur-live')?.kind).toBe('LIVE_TO_STUDIO');
    expect(byOld.get('cur-live')?.candidateTrack.trackId).toBe('upg-studio');
    expect(byOld.get('cur-std')?.kind).toBe('REMASTER_OR_HIRES');
    expect(byOld.get('cur-std')?.candidateTrack.trackId).toBe('upg-remaster');
    // Duet live must NOT be falsely matched to solo studio!
    expect(byOld.has('cur-duet-live')).toBe(false);

    // 2. Apply upgrade: verify ADD happens BEFORE REMOVE
    adapter.callLog.length = 0;
    const applyRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/playlist-polish/upgrade-apply',
      payload: {
        accountId: 'acc-1',
        playlistId: 'pl-upg',
        replacements: [
          { oldTrackId: 'cur-comp', newTrackId: 'upg-album' },
          { oldTrackId: 'cur-live', newTrackId: 'upg-studio' },
        ],
      },
    });
    expect(applyRes.statusCode).toBe(200);
    expect(applyRes.json().replacedCount).toBe(2);
    expect(adapter.callLog[0]?.op).toBe('add');
    expect(adapter.callLog[1]?.op).toBe('remove');
    expect(playlists.get('pl-upg')?.map((t) => t.trackId)).toContain('upg-album');
    expect(playlists.get('pl-upg')?.map((t) => t.trackId)).toContain('upg-studio');
    expect(playlists.get('pl-upg')?.map((t) => t.trackId)).not.toContain('cur-comp');
    expect(playlists.get('pl-upg')?.map((t) => t.trackId)).not.toContain('cur-live');

    // 3. Background persisted upgrade scan returns 202 immediately and completes in DB
    const bgRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/playlist-polish/upgrade-scan',
      payload: { accountId: 'acc-1', playlistId: 'pl-upg', background: true },
    });
    expect(bgRes.statusCode).toBe(202);
    const bgRunId = bgRes.json().id;
    expect(bgRunId).toBeTruthy();

    let completedRun: { id: string; status: string; findings: unknown[] } | undefined;
    for (let i = 0; i < 25; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const listRes = await bundle.app.inject({
        method: 'GET',
        url: '/api/playlist-polish/upgrade-runs',
      });
      expect(listRes.statusCode).toBe(200);
      const found = listRes.json().runs.find((r: { id: string }) => r.id === bgRunId);
      if (found && found.status === 'COMPLETED') {
        completedRun = found;
        break;
      }
    }
    expect(completedRun).toBeDefined();
    expect(completedRun!.findings).toHaveLength(1); // only cur-std -> upg-remaster remains
  });
});
