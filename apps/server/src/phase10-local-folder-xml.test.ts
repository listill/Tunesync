import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { CanonicalTrack, Platform, PlaylistSummary } from '@tunesync/shared';
import { buildServer } from './app.js';
import {
  AdapterRegistry,
  type AccountContext,
  type MusicPlatformAdapter,
  type PlatformCredentials,
  type SearchQuery,
} from './adapters/index.js';
import { platformAccounts } from './db/index.js';
import { encryptJson } from './db/crypto.js';
import { MCP_TOOL_COUNT } from './core/mcp-server.js';

function buildMinimalFlacBuffer(tags: Record<string, string>): Buffer {
  // fLaC magic (4) + STREAMINFO block (4 + 34) + VORBIS_COMMENT block (4 + body)
  const magic = Buffer.from('fLaC', 'ascii');

  // STREAMINFO: 96000 Hz (20-bit), 2 channels (1 in 3-bit), 24-bit (23 in 5-bit), 96000*240 samples (240s)
  const streamInfo = Buffer.alloc(34);
  const sampleRate = 96000;
  const channelsMinus1 = 1;
  const bpsMinus1 = 23;
  const totalSamples = 96000 * 240; // 23,040,000 samples = 240,000 ms
  streamInfo[10] = (sampleRate >> 12) & 0xff;
  streamInfo[11] = (sampleRate >> 4) & 0xff;
  streamInfo[12] = ((sampleRate & 0x0f) << 4) | ((channelsMinus1 & 0x07) << 1) | ((bpsMinus1 >> 4) & 0x01);
  streamInfo[13] = ((bpsMinus1 & 0x0f) << 4) | (Math.floor(totalSamples / 0x100000000) & 0x0f);
  streamInfo.writeUInt32BE(totalSamples >>> 0, 14);
  const streamHeader = Buffer.from([0x00, 0x00, 0x00, 34]); // type 0, not last, length 34

  // VORBIS_COMMENT
  const vendor = Buffer.from('TunesyncTest', 'utf8');
  const entries = Object.entries(tags).map(([k, v]) => Buffer.from(`${k}=${v}`, 'utf8'));
  const vcParts: Buffer[] = [];
  const vLen = Buffer.alloc(4);
  vLen.writeUInt32LE(vendor.length, 0);
  vcParts.push(vLen, vendor);
  const cBuf = Buffer.alloc(4);
  cBuf.writeUInt32LE(entries.length, 0);
  vcParts.push(cBuf);
  for (const e of entries) {
    const eLen = Buffer.alloc(4);
    eLen.writeUInt32LE(e.length, 0);
    vcParts.push(eLen, e);
  }
  const vcBody = Buffer.concat(vcParts);
  const vcHeader = Buffer.from([
    0x84, // isLast (0x80) | blockType 4
    (vcBody.length >> 16) & 0xff,
    (vcBody.length >> 8) & 0xff,
    vcBody.length & 0xff,
  ]);

  return Buffer.concat([magic, streamHeader, streamInfo, vcHeader, vcBody]);
}

function encodeSynchsafe(n: number): Buffer {
  return Buffer.from([
    (n >> 21) & 0x7f,
    (n >> 14) & 0x7f,
    (n >> 7) & 0x7f,
    n & 0x7f,
  ]);
}

function buildMinimalId3v24Mp3(frames: Record<string, string>): Buffer {
  const frameBuffers: Buffer[] = [];
  for (const [id, text] of Object.entries(frames)) {
    const payload = Buffer.concat([Buffer.from([0x03]), Buffer.from(text, 'utf8')]); // encoding 3 = UTF-8
    const header = Buffer.concat([
      Buffer.from(id, 'ascii'),
      encodeSynchsafe(payload.length),
      Buffer.from([0x00, 0x00]),
    ]);
    frameBuffers.push(header, payload);
  }
  const body = Buffer.concat(frameBuffers);
  const tagHeader = Buffer.concat([
    Buffer.from('ID3', 'ascii'),
    Buffer.from([4, 0, 0]),
    encodeSynchsafe(body.length),
  ]);
  return Buffer.concat([tagHeader, body, Buffer.alloc(64)]);
}

class StubSpotifyAdapter implements MusicPlatformAdapter<PlatformCredentials> {
  readonly platform: Platform = 'spotify';
  tracks: CanonicalTrack[] = [];

  async checkAuthHealth() {
    return { status: 'ACTIVE' as const, message: 'OK' };
  }
  async listUserPlaylists(): Promise<PlaylistSummary[]> {
    return [{ id: 'pl_1', name: 'Lossless Check', trackCount: this.tracks.length, editable: true }];
  }
  async getPlaylistFingerprint(): Promise<string | null> {
    return 'fp1';
  }
  async getPlaylistTracks(_acc: AccountContext, _pid: string): Promise<CanonicalTrack[]> {
    return this.tracks;
  }
  async searchByIsrc(): Promise<Map<string, CanonicalTrack[]>> {
    return new Map();
  }
  async searchTracks(_acc: AccountContext, _q: SearchQuery): Promise<CanonicalTrack[]> {
    return [];
  }
  async addTracks(): Promise<void> {}
}

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 10: Local Music Folder Direct Scanner & Apple Music XML Interop', () => {
  it('10.1 scans real binary FLAC & MP3 tags incrementally, matches a streaming playlist, exports M3U8 and purchase wishlist', async () => {
    const dataDir = makeTempDir('tunesync-p10-data-');
    const musicDir = makeTempDir('tunesync-p10-music-');

    // Create nested local music directory with real tagged FLAC, MP3, and path-inferred M4A
    const jayDir = path.join(musicDir, '周杰伦', '叶惠美');
    fs.mkdirSync(jayDir, { recursive: true });
    fs.writeFileSync(
      path.join(jayDir, '03 - 晴天.flac'),
      buildMinimalFlacBuffer({
        TITLE: '晴天',
        ARTIST: '周杰伦',
        ALBUM: '叶惠美',
        DATE: '2003-07-31',
        ISRC: 'TWK970300303',
      }),
    );

    const mp3Dir = path.join(musicDir, 'Daft Punk', 'Random Access Memories');
    fs.mkdirSync(mp3Dir, { recursive: true });
    fs.writeFileSync(
      path.join(mp3Dir, '05 - Instant Crush.mp3'),
      buildMinimalId3v24Mp3({
        TIT2: 'Instant Crush',
        TPE1: 'Daft Punk',
        TALB: 'Random Access Memories',
        TDRC: '2013',
        TLEN: '337000',
      }),
    );

    const fallbackDir = path.join(musicDir, 'Coldplay', 'Parachutes');
    fs.mkdirSync(fallbackDir, { recursive: true });
    fs.writeFileSync(path.join(fallbackDir, '05 - Yellow.m4a'), Buffer.alloc(32));

    const spotify = new StubSpotifyAdapter();
    spotify.tracks = [
      {
        platform: 'spotify',
        trackId: 'sp_1',
        title: '晴天',
        artists: ['周杰伦'],
        album: '叶惠美',
        isrc: 'TWK970300303',
        durationMs: 240_000,
      },
      {
        platform: 'spotify',
        trackId: 'sp_2',
        title: 'Instant Crush',
        artists: ['Daft Punk'],
        durationMs: 337_000,
      },
      {
        platform: 'spotify',
        trackId: 'sp_3',
        title: 'Midnight City',
        artists: ['M83'],
        album: "Hurry Up, We're Dreaming",
        durationMs: 243_000,
      },
    ];

    const bundle = await buildServer({
      dataDir,
      adapters: new AdapterRegistry({ spotify }),
      enableScheduler: false,
    });
    const { app, ctx } = bundle;

    ctx.db
      .insert(platformAccounts)
      .values({
        id: 'acc_sp',
        platform: 'spotify',
        displayName: 'Spotify Main',
        authMode: 'oauth',
        credentialsEncrypted: encryptJson({ accessToken: 'tok' }, dataDir),
        healthStatus: 'ACTIVE',
        createdAt: Date.now(),
      })
      .run();

    // 1. Add and scan local folder
    const addRes = await app.inject({
      method: 'POST',
      url: '/api/local-folders',
      payload: {
        name: 'My Lossless NAS',
        folderPath: musicDir,
        scanImmediately: true,
      },
    });
    expect(addRes.statusCode).toBe(201);
    const added = addRes.json();
    expect(added.folder.trackCount).toBe(3);
    expect(added.folder.losslessCount).toBe(1);
    expect(added.scanResult.addedOrUpdated).toBe(3);

    // 2. Verify FLAC & MP3 tags parsed accurately
    const tracksRes = await app.inject({
      method: 'GET',
      url: `/api/local-folders/${added.folder.id}/tracks`,
    });
    expect(tracksRes.statusCode).toBe(200);
    const tracksBody = tracksRes.json();
    const flacTrack = tracksBody.tracks.find((t: { format: string }) => t.format === 'FLAC');
    expect(flacTrack).toMatchObject({
      title: '晴天',
      artists: ['周杰伦'],
      album: '叶惠美',
      year: '2003',
      isrc: 'TWK970300303',
      lossless: true,
      sampleRateHz: 96000,
      bitDepth: 24,
      durationMs: 240000,
    });
    const mp3Track = tracksBody.tracks.find((t: { format: string }) => t.format === 'MP3');
    expect(mp3Track).toMatchObject({
      title: 'Instant Crush',
      artists: ['Daft Punk'],
      album: 'Random Access Memories',
      year: '2013',
      durationMs: 337000,
      lossless: false,
    });

    // 3. Incremental rescan skips all unchanged files
    const rescanRes = await app.inject({
      method: 'POST',
      url: `/api/local-folders/${added.folder.id}/scan`,
    });
    expect(rescanRes.statusCode).toBe(200);
    expect(rescanRes.json().skippedUnchanged).toBe(3);
    expect(rescanRes.json().addedOrUpdated).toBe(0);

    // 4. Match Spotify playlist against local folder -> 2/3 matched, 1 missing with store purchase links & M3U8
    const matchRes = await app.inject({
      method: 'POST',
      url: `/api/local-folders/${added.folder.id}/match-playlist`,
      payload: {
        accountId: 'acc_sp',
        playlistId: 'pl_1',
        playlistName: 'Lossless Check',
        pathMode: 'relative',
      },
    });
    expect(matchRes.statusCode).toBe(200);
    const matchBody = matchRes.json();
    expect(matchBody.matchedCount).toBe(2);
    expect(matchBody.missingCount).toBe(1);
    expect(matchBody.m3u8Content).toContain('#EXTM3U');
    expect(matchBody.m3u8Content).toContain('03 - 晴天.flac');
    expect(matchBody.m3u8Content).toContain('05 - Instant Crush.mp3');
    expect(matchBody.wishlistMarkdown).toContain('Midnight City');
    expect(matchBody.wishlistMarkdown).toContain('bandcamp.com');
    expect(matchBody.wishlistCsv).toContain('qobuz.com');

    // 5. Reverse-import tracks list works
    const transferRes = await app.inject({
      method: 'GET',
      url: `/api/local-folders/${added.folder.id}/transfer-tracks`,
    });
    expect(transferRes.statusCode).toBe(200);
    expect(transferRes.json().tracks).toHaveLength(3);

    await app.close();
  });

  it('10.2 exports and imports Apple Music / iTunes Library XML bidirectionally with multi-playlist switching', async () => {
    const dataDir = makeTempDir('tunesync-p10-xml-');
    const bundle = await buildServer({ dataDir, enableScheduler: false });
    const { app } = bundle;

    // 1. Export tracks to standard Apple Music XML
    const exportRes = await app.inject({
      method: 'POST',
      url: '/api/transfer/export',
      payload: {
        format: 'xml',
        playlistName: 'Late Night Jazz & Mandopop',
        tracks: [
          {
            index: 0,
            title: '七里香',
            artists: ['周杰伦'],
            album: '七里香',
            durationMs: 299000,
            isrc: 'TWK970400401',
          },
          {
            index: 1,
            title: 'Take Five',
            artists: ['The Dave Brubeck Quartet'],
            album: 'Time Out',
            durationMs: 324000,
          },
        ],
      },
    });
    expect(exportRes.statusCode).toBe(200);
    const exported = exportRes.json();
    expect(exported.fileName).toBe('Late Night Jazz & Mandopop.xml');
    expect(exported.content).toContain('<plist version="1.0">');
    expect(exported.content).toContain('<key>Name</key><string>七里香</string>');
    expect(exported.content).toContain('<key>Name</key><string>Late Night Jazz &amp; Mandopop</string>');

    // 2. Round-trip parse exported XML cleanly
    const roundTripRes = await app.inject({
      method: 'POST',
      url: '/api/transfer/parse-file',
      payload: {
        content: exported.content,
        fileName: exported.fileName,
        format: 'auto',
      },
    });
    expect(roundTripRes.statusCode).toBe(200);
    const roundTrip = roundTripRes.json();
    expect(roundTrip.detectedFormat).toBe('xml');
    expect(roundTrip.playlistName).toBe('Late Night Jazz & Mandopop');
    expect(roundTrip.tracks).toHaveLength(2);
    expect(roundTrip.tracks[0]).toMatchObject({
      title: '七里香',
      artists: ['周杰伦'],
      album: '七里香',
      durationMs: 299000,
      isrc: 'TWK970400401',
    });

    // 3. Multi-playlist macOS Music Library.xml allows switching playlists
    const multiPlaylistXml = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Tracks</key>
  <dict>
    <key>101</key>
    <dict>
      <key>Track ID</key><integer>101</integer>
      <key>Name</key><string>Track Alpha</string>
      <key>Artist</key><string>Artist One</string>
      <key>Total Time</key><integer>200000</integer>
    </dict>
    <key>102</key>
    <dict>
      <key>Track ID</key><integer>102</integer>
      <key>Name</key><string>Track Beta</string>
      <key>Artist</key><string>Artist Two</string>
      <key>Total Time</key><integer>210000</integer>
    </dict>
  </dict>
  <key>Playlists</key>
  <array>
    <dict>
      <key>Name</key><string>Library</string>
      <key>Master</key><true/>
      <key>Playlist Items</key>
      <array>
        <dict><key>Track ID</key><integer>101</integer></dict>
        <dict><key>Track ID</key><integer>102</integer></dict>
      </array>
    </dict>
    <dict>
      <key>Name</key><string>Commute Mix</string>
      <key>Playlist Items</key>
      <array>
        <dict><key>Track ID</key><integer>101</integer></dict>
      </array>
    </dict>
    <dict>
      <key>Name</key><string>Study Focus</string>
      <key>Playlist Items</key>
      <array>
        <dict><key>Track ID</key><integer>102</integer></dict>
      </array>
    </dict>
  </array>
</dict>
</plist>`;

    const firstParse = await app.inject({
      method: 'POST',
      url: '/api/transfer/parse-file',
      payload: { content: multiPlaylistXml, fileName: 'Library.xml', format: 'auto' },
    });
    expect(firstParse.statusCode).toBe(200);
    const firstBody = firstParse.json();
    expect(firstBody.playlistName).toBe('Commute Mix');
    expect(firstBody.tracks.map((t: { title: string }) => t.title)).toEqual(['Track Alpha']);
    expect(firstBody.availablePlaylists.length).toBe(3);

    const switchedParse = await app.inject({
      method: 'POST',
      url: '/api/transfer/parse-file',
      payload: {
        content: multiPlaylistXml,
        fileName: 'Library.xml',
        format: 'xml',
        xmlPlaylistName: 'Study Focus',
      },
    });
    expect(switchedParse.statusCode).toBe(200);
    expect(switchedParse.json().playlistName).toBe('Study Focus');
    expect(switchedParse.json().tracks.map((t: { title: string }) => t.title)).toEqual([
      'Track Beta',
    ]);

    expect(MCP_TOOL_COUNT).toBeGreaterThanOrEqual(61);

    await app.close();
  });
});
