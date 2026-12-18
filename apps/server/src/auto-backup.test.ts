import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AutoBackupRunRecord,
  AutoBackupStatusDto,
  BackupImportResultDto,
  CanonicalTrack,
  LocalBackupFileDto,
  Platform,
  PlaylistSummary,
  TunesyncBackupPayload,
  TunesyncEncryptedBackup,
} from '@tunesync/shared';
import {
  AdapterRegistry,
  type AccountContext,
  type AuthHealth,
  type MusicPlatformAdapter,
  type PlatformCredentials,
  type SearchQuery,
} from './adapters/index.js';
import { buildServer } from './app.js';
import { LocalBackupFileError } from './core/auto-backup.js';
import { exportBackupData, importBackupData } from './core/backup.js';
import {
  decryptBackupPayload,
  encryptBackupPayload,
  isEncryptedBackupEnvelope,
} from './core/backup-crypto.js';
import {
  listWebdavBackups,
  pruneWebdavBackups,
  testWebdavConnection,
  uploadWebdavFile,
  type WebdavConfig,
} from './core/webdav.js';

class MinimalFakeAdapter implements MusicPlatformAdapter<PlatformCredentials> {
  constructor(
    readonly platform: Platform,
    readonly playlists: Record<string, CanonicalTrack[]>,
    private readonly catalog: CanonicalTrack[],
  ) {}

  async checkAuthHealth(): Promise<AuthHealth> {
    return { status: 'ACTIVE', message: 'mock ok', storefront: 'us' };
  }

  async listUserPlaylists(): Promise<PlaylistSummary[]> {
    return Object.entries(this.playlists).map(([id, tracks]) => ({
      id,
      name: `Playlist ${id}`,
      trackCount: tracks.length,
      editable: true,
    }));
  }

  async getPlaylistFingerprint(_acc: AccountContext, playlistId: string): Promise<string | null> {
    return (this.playlists[playlistId] ?? []).map((t) => t.trackId).join(',');
  }

  async getPlaylistTracks(_acc: AccountContext, playlistId: string): Promise<CanonicalTrack[]> {
    return [...(this.playlists[playlistId] ?? [])];
  }

  async searchByIsrc(
    _acc: AccountContext,
    isrcs: string[],
  ): Promise<Map<string, CanonicalTrack[]>> {
    const map = new Map<string, CanonicalTrack[]>();
    const set = new Set(isrcs.map((s) => s.toUpperCase()));
    for (const t of this.catalog) {
      if (t.isrc && set.has(t.isrc.toUpperCase())) {
        const key = t.isrc.toUpperCase();
        map.set(key, [...(map.get(key) ?? []), t]);
      }
    }
    return map;
  }

  async searchTracks(_acc: AccountContext, query: SearchQuery): Promise<CanonicalTrack[]> {
    const needle = query.title.toLowerCase();
    return this.catalog.filter((t) => t.title.toLowerCase().includes(needle));
  }

  async addTracks(_acc: AccountContext, playlistId: string, trackIds: string[]): Promise<void> {
    const list = this.playlists[playlistId] ?? [];
    for (const id of trackIds) {
      const found = this.catalog.find((c) => c.trackId === id);
      if (found) list.push(found);
    }
    this.playlists[playlistId] = list;
  }

  async removeTracks(_acc: AccountContext, playlistId: string, trackIds: string[]): Promise<void> {
    const removeSet = new Set(trackIds);
    this.playlists[playlistId] = (this.playlists[playlistId] ?? []).filter(
      (t) => !removeSet.has(t.trackId),
    );
  }

  async createPlaylist(
    _acc: AccountContext,
    params: { name: string; description?: string; isPublic?: boolean },
  ): Promise<PlaylistSummary> {
    const id = `pl-${Date.now()}`;
    this.playlists[id] = [];
    return { id, name: params.name, trackCount: 0, editable: true };
  }
}

interface MockWebdavOptions {
  username: string;
  password: string;
  basePath?: string;
}

interface MockWebdavServer {
  url: string;
  files: Map<string, string>;
  dirs: Set<string>;
  requests: Array<{ method: string; path: string; depth?: string }>;
  failPutStatus: number | null;
  failPropfindWith501: boolean;
  close: () => Promise<void>;
}

function escapeXml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

async function startMockWebdavServer(opts: MockWebdavOptions): Promise<MockWebdavServer> {
  const basePath = (opts.basePath ?? '/dav').replace(/\/+$/, '');
  const expectedAuth = `Basic ${Buffer.from(`${opts.username}:${opts.password}`, 'utf8').toString('base64')}`;

  const files = new Map<string, string>();
  const dirs = new Set<string>([`${basePath}/`]);
  const requests: Array<{ method: string; path: string; depth?: string }> = [];

  const state: {
    failPutStatus: number | null;
    failPropfindWith501: boolean;
  } = {
    failPutStatus: null,
    failPropfindWith501: false,
  };

  const normalizeDirPath = (p: string): string => {
    const clean = p.replace(/\/+$/, '');
    return clean.length === 0 ? '/' : `${clean}/`;
  };

  const server = http.createServer((req, res) => {
    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    const urlPath = decodeURIComponent(rawUrl.split('?')[0] ?? '/');
    const depth = typeof req.headers.depth === 'string' ? req.headers.depth : undefined;

    requests.push({ method, path: urlPath, depth });

    // Basic Auth check
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="MockWebDAV"',
        'Content-Type': 'text/plain; charset=utf-8',
      });
      res.end('Unauthorized');
      return;
    }

    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const bodyStr = Buffer.concat(chunks).toString('utf8');

      if (method === 'OPTIONS') {
        res.writeHead(200, {
          DAV: '1, 2',
          Allow: 'OPTIONS, PROPFIND, MKCOL, PUT, GET, DELETE',
        });
        res.end();
        return;
      }

      if (method === 'MKCOL') {
        const dirPath = normalizeDirPath(urlPath);
        if (dirs.has(dirPath)) {
          res.writeHead(405);
          res.end('Method Not Allowed: Collection already exists');
          return;
        }
        // Check parent exists
        const withoutTrailing = dirPath.slice(0, -1);
        const parentIdx = withoutTrailing.lastIndexOf('/');
        const parentPath = parentIdx <= 0 ? '/' : `${withoutTrailing.slice(0, parentIdx)}/`;
        if (!dirs.has(parentPath)) {
          res.writeHead(409);
          res.end('Conflict: Parent collection missing');
          return;
        }
        dirs.add(dirPath);
        res.writeHead(201);
        res.end('Created');
        return;
      }

      if (method === 'PROPFIND') {
        if (state.failPropfindWith501) {
          res.writeHead(501);
          res.end('Not Implemented');
          return;
        }
        const dirPath = normalizeDirPath(urlPath);
        if (!dirs.has(dirPath)) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }

        const encodedDirHref = dirPath
          .split('/')
          .map((seg) => encodeURIComponent(seg))
          .join('/');

        const responses: string[] = [
          `<d:response><d:href>${escapeXml(encodedDirHref)}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
        ];

        if (depth === '1') {
          for (const filePath of files.keys()) {
            if (!filePath.startsWith(dirPath)) continue;
            const remainder = filePath.slice(dirPath.length);
            if (!remainder || remainder.includes('/')) continue;
            const encodedFileHref = `${encodedDirHref}${encodeURIComponent(remainder)}`;
            responses.push(
              `<d:response><d:href>${escapeXml(encodedFileHref)}</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
            );
          }
        }

        const xml = `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses.join('')}</d:multistatus>`;
        res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
        res.end(xml);
        return;
      }

      if (method === 'PUT') {
        if (state.failPutStatus !== null) {
          res.writeHead(state.failPutStatus, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(`Simulated failure ${state.failPutStatus}`);
          return;
        }
        const parentIdx = urlPath.lastIndexOf('/');
        const parentDir = parentIdx <= 0 ? '/' : `${urlPath.slice(0, parentIdx)}/`;
        if (!dirs.has(parentDir)) {
          res.writeHead(409);
          res.end('Parent collection does not exist');
          return;
        }
        const existed = files.has(urlPath);
        files.set(urlPath, bodyStr);
        res.writeHead(existed ? 204 : 201);
        res.end();
        return;
      }

      if (method === 'GET') {
        const content = files.get(urlPath);
        if (content === undefined) {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(content);
        return;
      }

      if (method === 'DELETE') {
        if (files.delete(urlPath)) {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end('Not Found');
        return;
      }

      res.writeHead(405);
      res.end('Method Not Allowed');
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address() as AddressInfo;
  const url = `http://127.0.0.1:${addr.port}${basePath}`;

  return {
    url,
    files,
    dirs,
    requests,
    get failPutStatus() {
      return state.failPutStatus;
    },
    set failPutStatus(val: number | null) {
      state.failPutStatus = val;
    },
    get failPropfindWith501() {
      return state.failPropfindWith501;
    },
    set failPropfindWith501(val: boolean) {
      state.failPropfindWith501 = val;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function buildSamplePayload(): TunesyncBackupPayload {
  return {
    format: 'tunesync-backup',
    version: 1,
    exportedAt: 1735689600000,
    includeCredentials: true,
    accounts: [
      {
        id: 'acc-qq-1',
        platform: 'qqmusic',
        displayName: 'QQ 主号',
        storefront: 'cn',
        authMode: 'cookie',
        hasCredentials: true,
        credentials: {
          mode: 'cookie',
          cookie: 'uin=o987654321; qm_keyst=SUPER_SECRET_QQ_COOKIE_TOKEN',
        },
        createdAt: 1735000000000,
      },
      {
        id: 'acc-sp-1',
        platform: 'spotify',
        displayName: 'Spotify Main',
        storefront: 'us',
        authMode: 'oauth',
        hasCredentials: true,
        credentials: {
          clientId: 'sp-client-123',
          accessToken: 'SUPER_SECRET_SPOTIFY_ACCESS_TOKEN',
        },
        createdAt: 1735000001000,
      },
    ],
    rules: [
      {
        id: 'rule-1',
        name: 'QQ to Spotify Favorites',
        sourceAccountId: 'acc-qq-1',
        sourcePlaylistId: '1001',
        sourcePlaylistName: '我喜欢',
        targetAccountId: 'acc-sp-1',
        targetPlaylistId: 'sp-pl-1',
        targetPlaylistName: 'Favorites',
        syncMode: 'MIRROR',
        versionPolicy: 'PREFER_STUDIO',
        strictVersionOnly: false,
        reviewOnVersionFallback: false,
        pollIntervalMinutes: 30,
        enabled: true,
        notes: 'auto backup test',
        skipInstrumental: false,
        skipRemix: false,
        skipNonMusic: false,
        includeUnavailable: false,
        excludeKeywords: null,
        deleteCircuitRatio: 30,
        notFoundRetryDays: 7,
        createdAt: 1735000002000,
      },
    ],
    trackCatalogCache: [
      {
        cacheKey: 'qqmusic:qq-1',
        platform: 'qqmusic',
        trackId: 'qq-1',
        title: '晴天',
        localizedTitlesJson: null,
        subtitle: null,
        artistsJson: JSON.stringify(['周杰伦']),
        album: '叶惠美',
        releaseDate: '2003-07-31',
        durationMs: 269000,
        isrc: 'TWK970300101',
        previewUrl: null,
        coverUrl: null,
        externalUrl: null,
        versionType: 'STUDIO',
        classifierSource: 'RULE',
        versionConfidence: 0.95,
        updatedAt: 1735000003000,
      },
    ],
    mappings: [
      {
        id: 'map-1',
        ruleId: 'rule-1',
        sourceTrackKey: 'qqmusic:qq-1',
        targetTrackKey: 'spotify:sp-1',
        direction: 'FORWARD',
        status: 'SYNCED',
        matchScore: 0.98,
        matchReason: 'ISRC exact match',
        retryCount: 0,
        nextRetryAt: null,
        lastSyncedAt: 1735000004000,
      },
    ],
    snapshots: [
      {
        id: 'snap-1',
        ruleId: 'rule-1',
        side: 'SOURCE',
        fingerprint: 'qq-1',
        trackIdsJson: JSON.stringify(['qq-1']),
        capturedAt: 1735000005000,
      },
      {
        id: 'snap-2',
        ruleId: 'rule-1',
        side: 'TARGET',
        fingerprint: 'sp-1',
        trackIdsJson: JSON.stringify(['sp-1']),
        capturedAt: 1735000005000,
      },
    ],
    reviews: [
      {
        id: 'rev-1',
        mappingId: 'map-1',
        candidatesJson: '[]',
        reason: 'LOW_CONFIDENCE',
        resolved: false,
        createdAt: 1735000006000,
      },
    ],
    runs: [
      {
        id: 'run-1',
        ruleId: 'rule-1',
        dryRun: false,
        status: 'SUCCESS',
        addedCount: 1,
        removedCount: 0,
        degradedCount: 0,
        reviewCount: 0,
        notFoundCount: 0,
        skippedCount: 0,
        errorMessage: null,
        startedAt: 1735000004000,
        finishedAt: 1735000005000,
      },
    ],
    settings: {
      ai: {
        mode: 'openai_compatible',
        baseUrl: 'https://api.example.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-SUPER-SECRET-OPENAI-KEY',
      },
      notifications: {
        enabled: true,
        provider: 'telegram',
        webhookUrl: 'https://hooks.example.com/secret-hook',
        telegramBotToken: '123456:SUPER_SECRET_TG_BOT_TOKEN',
        telegramChatId: '999888',
        onSyncFinished: false,
        onlyNotifyWhenChanged: true,
        onAuthExpired: true,
        onSyncError: true,
        onMissingTracks: false,
      },
      artistAliases: {
        '周杰伦': ['Jay Chou'],
      },
    },
  };
}

function createFakeAdapters(): AdapterRegistry {
  const fakeQQ = new MinimalFakeAdapter(
    'qqmusic',
    {
      '1001': [
        {
          platform: 'qqmusic',
          trackId: 'qq-b1',
          title: '晴天',
          artists: ['周杰伦'],
          durationMs: 269000,
          isrc: 'TWK970300101',
        },
      ],
    },
    [],
  );
  const fakeSpotify = new MinimalFakeAdapter(
    'spotify',
    { 'sp-b1': [] },
    [
      {
        platform: 'spotify',
        trackId: 'sp-qingtian',
        title: '晴天',
        artists: ['Jay Chou'],
        durationMs: 269000,
        isrc: 'TWK970300101',
      },
    ],
  );
  return new AdapterRegistry({ qqmusic: fakeQQ, spotify: fakeSpotify });
}

describe('Phase 2.1: Backup Crypto, Local Rolling Archive, WebDAV & Auto-Backup E2E', () => {
  const tempDirs: string[] = [];
  const serversToClose: MockWebdavServer[] = [];

  afterEach(async () => {
    for (const srv of serversToClose.splice(0)) {
      await srv.close();
    }
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // ---------------------------------------------------------------------------
  // 1. Passphrase Crypto Tests
  // ---------------------------------------------------------------------------
  describe('Passphrase encryption (scrypt + AES-256-GCM)', () => {
    it('round-trips full TunesyncBackupPayload with accurate summary header and zero plaintext secret leaks', () => {
      const payload = buildSamplePayload();
      const passphrase = 'correct-horse-battery-staple';

      const envelope = encryptBackupPayload(payload, passphrase);

      expect(isEncryptedBackupEnvelope(envelope)).toBe(true);
      expect(isEncryptedBackupEnvelope(payload)).toBe(false);
      expect(isEncryptedBackupEnvelope(null)).toBe(false);

      // Envelope header verification
      expect(envelope.format).toBe('tunesync-backup-encrypted');
      expect(envelope.version).toBe(1);
      expect(envelope.algorithm).toBe('aes-256-gcm');
      expect(envelope.kdf).toBe('scrypt');
      expect(envelope.kdfParams).toEqual({ N: 16384, r: 8, p: 1, keyLen: 32 });
      expect(envelope.exportedAt).toBe(payload.exportedAt);
      expect(envelope.includeCredentials).toBe(true);
      expect(envelope.summary).toEqual({
        accounts: 2,
        rules: 1,
        mappings: 1,
        snapshots: 2,
        reviews: 1,
        trackCache: 1,
      });

      // Plaintext secrets must NEVER appear anywhere in the serialized envelope
      const serializedEnvelope = JSON.stringify(envelope);
      expect(serializedEnvelope).not.toContain('SUPER_SECRET_QQ_COOKIE_TOKEN');
      expect(serializedEnvelope).not.toContain('SUPER_SECRET_SPOTIFY_ACCESS_TOKEN');
      expect(serializedEnvelope).not.toContain('sk-SUPER-SECRET-OPENAI-KEY');
      expect(serializedEnvelope).not.toContain('SUPER_SECRET_TG_BOT_TOKEN');
      expect(serializedEnvelope).not.toContain(passphrase);

      // Round-trip decryption preserves every field identically
      const decrypted = decryptBackupPayload(envelope, passphrase);
      expect(decrypted).toEqual(payload);
    });

    it('rejects short passphrase, wrong passphrase, tampered ciphertext/authTag, and unsafe kdfParams', () => {
      const payload = buildSamplePayload();

      // Short passphrase (< 6 chars)
      expect(() => encryptBackupPayload(payload, '12345')).toThrow(/6/);
      expect(() => encryptBackupPayload(payload, '')).toThrow(/6/);

      const envelope = encryptBackupPayload(payload, 'strong-pass-999');

      // Empty passphrase on decrypt
      expect(() => decryptBackupPayload(envelope, '')).toThrow(/口令/);

      // Wrong passphrase
      expect(() => decryptBackupPayload(envelope, 'wrong-pass-999')).toThrow(/口令错误|损坏/);

      // Tampered ciphertext (flip first byte)
      const cipherBuf = Buffer.from(envelope.ciphertext, 'base64');
      cipherBuf[0] = (cipherBuf[0] ?? 0) ^ 0xff;
      const tamperedCipher: TunesyncEncryptedBackup = {
        ...envelope,
        ciphertext: cipherBuf.toString('base64'),
      };
      expect(() => decryptBackupPayload(tamperedCipher, 'strong-pass-999')).toThrow(/口令错误|损坏/);

      // Tampered authTag (flip last byte)
      const tagBuf = Buffer.from(envelope.authTag, 'base64');
      tagBuf[tagBuf.length - 1] = (tagBuf[tagBuf.length - 1] ?? 0) ^ 0xff;
      const tamperedTag: TunesyncEncryptedBackup = {
        ...envelope,
        authTag: tagBuf.toString('base64'),
      };
      expect(() => decryptBackupPayload(tamperedTag, 'strong-pass-999')).toThrow(/口令错误|损坏/);

      // Unsafe kdfParams (DoS guard)
      const unsafeKdf: TunesyncEncryptedBackup = {
        ...envelope,
        kdfParams: { N: 1048576, r: 8, p: 1, keyLen: 32 },
      };
      expect(() => decryptBackupPayload(unsafeKdf, 'strong-pass-999')).toThrow(/安全范围/);
    });
  });

  // ---------------------------------------------------------------------------
  // 2. Local Rolling Archive & Path-Traversal Tests
  // ---------------------------------------------------------------------------
  describe('Local rolling archive and path-traversal protection', () => {
    it('writes valid .json and .enc.json archives, prunes beyond localRetentionCount, and blocks path traversal', async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-local-bk-data-'));
      const customBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-local-bk-dir-'));
      tempDirs.push(dataDir, customBackupDir);

      // Put an unrelated file inside customBackupDir to verify it is ignored by listing/pruning and blocked by download/delete
      fs.writeFileSync(path.join(customBackupDir, 'notes.json'), '{"keep":"me"}', 'utf8');

      const { app, autoBackupService } = await buildServer({
        dataDir,
        adapters: createFakeAdapters(),
        enableScheduler: false,
        envPassword: '',
      });

      try {
        // Configure plain local backup with retention = 2
        autoBackupService.saveSettings({
          enabled: false,
          frequency: 'daily',
          timeOfDay: '03:00',
          dayOfWeek: 0,
          includeCredentials: false,
          includeHistory: false,
          localEnabled: true,
          localDir: customBackupDir,
          localRetentionCount: 2,
          webdavEnabled: false,
          webdavUrl: '',
          webdavUsername: '',
          webdavRemoteDir: '',
          webdavRetentionCount: 14,
          encryptionEnabled: false,
          notifyOnFailure: false,
          notifyOnSuccess: false,
        });

        // Run 4 consecutive backups -> keep only newest 2
        const runs: AutoBackupRunRecord[] = [];
        for (let i = 0; i < 4; i++) {
          runs.push(await autoBackupService.runAutoBackup('MANUAL'));
        }

        expect(runs.map((r) => r.status)).toEqual(['SUCCESS', 'SUCCESS', 'SUCCESS', 'SUCCESS']);
        expect(runs.map((r) => r.localPrunedCount)).toEqual([0, 0, 1, 1]);

        const remaining = autoBackupService.listLocalBackups();
        expect(remaining).toHaveLength(2);
        // Newest 2 backups are runs[3] and runs[2]
        expect(remaining.map((f) => f.fileName)).toEqual([runs[3]!.fileName, runs[2]!.fileName]);
        expect(remaining.every((f) => f.fileName.endsWith('.json') && !f.encrypted)).toBe(true);

        // Unrelated file was NOT deleted by rolling retention
        expect(fs.existsSync(path.join(customBackupDir, 'notes.json'))).toBe(true);

        // Verify written plain JSON is valid TunesyncBackupPayload
        const plainRaw = fs.readFileSync(path.join(customBackupDir, remaining[0]!.fileName), 'utf8');
        const plainParsed = JSON.parse(plainRaw) as TunesyncBackupPayload;
        expect(plainParsed.format).toBe('tunesync-backup');
        expect(plainParsed.version).toBe(1);

        // Now enable encryption and run one more backup -> produces .enc.json and prunes oldest
        autoBackupService.saveSettings({
          ...autoBackupService.getSanitizedSettings(),
          includeCredentials: true,
          encryptionEnabled: true,
          encryptionPassphrase: 'my-archive-secret',
        });

        const encRun = await autoBackupService.runAutoBackup('MANUAL');
        expect(encRun.status).toBe('SUCCESS');
        expect(encRun.encrypted).toBe(true);
        expect(encRun.fileName).toMatch(/^tunesync-backup-full-\d{8}-\d{6}\.enc\.json$/);
        expect(encRun.localPrunedCount).toBe(1);

        const afterEnc = autoBackupService.listLocalBackups();
        expect(afterEnc).toHaveLength(2);
        expect(afterEnc[0]!.fileName).toBe(encRun.fileName);
        expect(afterEnc[0]!.encrypted).toBe(true);
        expect(afterEnc[0]!.includeCredentials).toBe(true);

        const encRaw = fs.readFileSync(path.join(customBackupDir, encRun.fileName), 'utf8');
        const encParsed = JSON.parse(encRaw) as TunesyncEncryptedBackup;
        expect(isEncryptedBackupEnvelope(encParsed)).toBe(true);
        const decrypted = decryptBackupPayload(encParsed, 'my-archive-secret');
        expect(decrypted.format).toBe('tunesync-backup');

        // Strict path-traversal & arbitrary filename protection across all 3 local endpoints
        const maliciousNames = [
          '../etc/passwd',
          '../../etc/passwd',
          '/etc/passwd',
          '..',
          'notes.json',
          'tunesync-backup-../secret.json',
          'tunesync-backup-safe-20260101-000000.txt',
          'tunesync-backup-sub/file.json',
        ];

        for (const badName of maliciousNames) {
          // Direct service guard rejects every malicious filename with 400 LocalBackupFileError
          expect(() => autoBackupService.readLocalBackupFile(badName)).toThrow(
            LocalBackupFileError,
          );
          expect(() => autoBackupService.deleteLocalBackupFile(badName)).toThrow(
            LocalBackupFileError,
          );

          const encoded = encodeURIComponent(badName);
          // Fastify normalizes bare ".." before routing (returning 404); encoded traversal reaches handler (400)
          const expectedCodes = badName === '..' ? [400, 404] : [400];

          const getRes = await app.inject({
            method: 'GET',
            url: `/api/backup/local/${encoded}`,
          });
          expect(expectedCodes, `GET ${badName}`).toContain(getRes.statusCode);

          const delRes = await app.inject({
            method: 'DELETE',
            url: `/api/backup/local/${encoded}`,
          });
          expect(expectedCodes, `DELETE ${badName}`).toContain(delRes.statusCode);

          const restoreRes = await app.inject({
            method: 'POST',
            url: `/api/backup/local/${encoded}/restore`,
            payload: { mode: 'merge' },
          });
          expect(expectedCodes, `RESTORE ${badName}`).toContain(restoreRes.statusCode);
        }

        // Valid backup name format that does not exist returns 404
        const missingName = 'tunesync-backup-safe-20200101-000000.json';
        expect(
          (await app.inject({ method: 'GET', url: `/api/backup/local/${missingName}` })).statusCode,
        ).toBe(404);
        expect(
          (await app.inject({ method: 'DELETE', url: `/api/backup/local/${missingName}` }))
            .statusCode,
        ).toBe(404);
        expect(
          (
            await app.inject({
              method: 'POST',
              url: `/api/backup/local/${missingName}/restore`,
              payload: { mode: 'merge' },
            })
          ).statusCode,
        ).toBe(404);
      } finally {
        await app.close();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // 3. WebDAV Integration Tests (Real Local http.createServer Mock WebDAV)
  // ---------------------------------------------------------------------------
  describe('WebDAV client and auto-backup integration', () => {
    it('handles testWebdavConnection (207, OPTIONS fallback, and 401), PUT upload, PROPFIND Depth 1 listing, and DELETE pruning', async () => {
      const mock = await startMockWebdavServer({
        username: 'davuser',
        password: 'dav-app-password',
      });
      serversToClose.push(mock);

      const validCfg: WebdavConfig = {
        url: mock.url,
        username: 'davuser',
        password: 'dav-app-password',
        remoteDir: 'Tunesync/Backups',
      };

      // 1. Valid credentials -> MKCOL creates nested dirs & PROPFIND Depth 0 succeeds
      const okRes = await testWebdavConnection(validCfg);
      expect(okRes.ok).toBe(true);
      expect(mock.dirs.has('/dav/Tunesync/')).toBe(true);
      expect(mock.dirs.has('/dav/Tunesync/Backups/')).toBe(true);

      // 2. OPTIONS fallback when PROPFIND returns 501
      mock.failPropfindWith501 = true;
      const optRes = await testWebdavConnection(validCfg);
      expect(optRes.ok).toBe(true);
      expect(mock.requests.some((r) => r.method === 'OPTIONS')).toBe(true);
      mock.failPropfindWith501 = false;

      // 3. Wrong credentials -> 401 handled cleanly
      const badRes = await testWebdavConnection({
        ...validCfg,
        password: 'wrong-password',
      });
      expect(badRes.ok).toBe(false);
      expect(badRes.message).toContain('401');

      // 4. Upload 4 backup files + 1 unrelated file, list via PROPFIND Depth 1, prune to 2 via DELETE
      const names = [
        'tunesync-backup-safe-20260101-010000.json',
        'tunesync-backup-safe-20260102-010000.json',
        'tunesync-backup-full-20260103-010000.enc.json',
        'tunesync-backup-full-20260104-010000.enc.json',
      ];
      for (const name of names) {
        await uploadWebdavFile(validCfg, name, JSON.stringify({ file: name }));
      }
      // Put a non-backup file directly on server to verify it is untouched by listing/pruning
      mock.files.set('/dav/Tunesync/Backups/readme.txt', 'do-not-delete');

      const listed = await listWebdavBackups(validCfg);
      expect(listed).toEqual([...names].reverse()); // newest first

      const pruned = await pruneWebdavBackups(validCfg, 2);
      expect(pruned).toBe(2);

      const afterPrune = await listWebdavBackups(validCfg);
      expect(afterPrune).toEqual([names[3], names[2]]);
      expect(mock.files.has('/dav/Tunesync/Backups/readme.txt')).toBe(true);
    });

    it('uploads and prunes via runAutoBackup and reports PARTIAL status when WebDAV fails while local succeeds', async () => {
      const mock = await startMockWebdavServer({
        username: 'backup-bot',
        password: 'webdav-secret-pass',
      });
      serversToClose.push(mock);

      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-webdav-run-'));
      const localDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-webdav-local-'));
      tempDirs.push(dataDir, localDir);

      const { app, autoBackupService } = await buildServer({
        dataDir,
        adapters: createFakeAdapters(),
        enableScheduler: false,
        envPassword: '',
      });

      try {
        autoBackupService.saveSettings({
          enabled: false,
          frequency: 'daily',
          timeOfDay: '04:00',
          dayOfWeek: 0,
          includeCredentials: false,
          includeHistory: false,
          localEnabled: true,
          localDir,
          localRetentionCount: 5,
          webdavEnabled: true,
          webdavUrl: mock.url,
          webdavUsername: 'backup-bot',
          webdavPassword: 'webdav-secret-pass',
          webdavRemoteDir: 'auto-archive',
          webdavRetentionCount: 2,
          encryptionEnabled: false,
          notifyOnFailure: false,
          notifyOnSuccess: false,
        });

        // Run 3 backups -> WebDAV should upload all 3 and prune 1 on the 3rd run
        const r1 = await autoBackupService.runAutoBackup('MANUAL');
        const r2 = await autoBackupService.runAutoBackup('MANUAL');
        const r3 = await autoBackupService.runAutoBackup('MANUAL');

        expect(r1.status).toBe('SUCCESS');
        expect(r1.webdavUploaded).toBe(true);
        expect(r1.webdavPrunedCount).toBe(0);

        expect(r2.status).toBe('SUCCESS');
        expect(r2.webdavUploaded).toBe(true);
        expect(r2.webdavPrunedCount).toBe(0);

        expect(r3.status).toBe('SUCCESS');
        expect(r3.webdavUploaded).toBe(true);
        expect(r3.webdavPrunedCount).toBe(1);

        // Mock WebDAV should have exactly the newest 2 files (r2 and r3)
        expect(mock.files.size).toBe(2);
        expect(mock.files.has(`/dav/auto-archive/${r3.fileName}`)).toBe(true);
        expect(mock.files.has(`/dav/auto-archive/${r2.fileName}`)).toBe(true);
        expect(mock.files.has(`/dav/auto-archive/${r1.fileName}`)).toBe(false);

        // Now force WebDAV PUT to return HTTP 500 -> local succeeds, WebDAV fails -> PARTIAL
        mock.failPutStatus = 500;
        const partialRun = await autoBackupService.runAutoBackup('SCHEDULED');

        expect(partialRun.status).toBe('PARTIAL');
        expect(partialRun.trigger).toBe('SCHEDULED');
        expect(partialRun.localPath).toBeTruthy();
        expect(fs.existsSync(partialRun.localPath!)).toBe(true);
        expect(partialRun.webdavUploaded).toBe(false);
        expect(partialRun.errorMessage).toContain('500');

        // Verify history recorded the PARTIAL run at index 0
        const history = autoBackupService.getHistory();
        expect(history[0]?.id).toBe(partialRun.id);
        expect(history[0]?.status).toBe('PARTIAL');
        expect(history[0]?.errorMessage).toContain('500');

        // Also test FAILED when only WebDAV is enabled and WebDAV returns 500
        autoBackupService.saveSettings({
          ...autoBackupService.getSanitizedSettings(),
          localEnabled: false,
          webdavEnabled: true,
        });
        const failedRun = await autoBackupService.runAutoBackup('MANUAL');
        expect(failedRun.status).toBe('FAILED');
        expect(failedRun.localPath).toBeNull();
        expect(failedRun.webdavUploaded).toBe(false);
        expect(failedRun.errorMessage).toContain('500');
      } finally {
        await app.close();
      }
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Full Fastify API E2E Tests (Settings, Secrets, Export/Decrypt/Import, Local Restore, Scheduler)
  // ---------------------------------------------------------------------------
  describe('Fastify API E2E', () => {
    it('manages auto-backup settings without leaking secrets, preserves blank updates, clears secrets, tests WebDAV with saved password, and computes scheduler nextRunAt', async () => {
      const mock = await startMockWebdavServer({
        username: 'api-user',
        password: 'super-secret-dav-pw',
      });
      serversToClose.push(mock);

      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-api-settings-'));
      tempDirs.push(dataDir);

      const { app } = await buildServer({
        dataDir,
        adapters: createFakeAdapters(),
        enableScheduler: false,
        envPassword: '',
      });

      try {
        // 1. Initial GET: disabled, nextRunAt is null, no secrets
        const initRes = await app.inject({ method: 'GET', url: '/api/settings/auto-backup' });
        expect(initRes.statusCode).toBe(200);
        const initBody = initRes.json() as AutoBackupStatusDto;
        expect(initBody.settings.enabled).toBe(false);
        expect(initBody.nextRunAt).toBeNull();
        expect(initBody.settings.hasWebdavPassword).toBe(false);
        expect(initBody.settings.hasEncryptionPassphrase).toBe(false);
        expect(initBody.settings.webdavPassword).toBeUndefined();
        expect(initBody.settings.encryptionPassphrase).toBeUndefined();

        // 2. Reject short encryption passphrase on PUT
        const badPassRes = await app.inject({
          method: 'PUT',
          url: '/api/settings/auto-backup',
          payload: {
            ...initBody.settings,
            encryptionEnabled: true,
            encryptionPassphrase: '123',
          },
        });
        expect(badPassRes.statusCode).toBe(400);

        // 3. Save settings with secrets + enabled daily schedule
        const putRes = await app.inject({
          method: 'PUT',
          url: '/api/settings/auto-backup',
          payload: {
            enabled: true,
            frequency: 'daily',
            timeOfDay: '03:30',
            dayOfWeek: 0,
            includeCredentials: true,
            includeHistory: true,
            localEnabled: true,
            localDir: '',
            localRetentionCount: 5,
            webdavEnabled: true,
            webdavUrl: mock.url,
            webdavUsername: 'api-user',
            webdavPassword: 'super-secret-dav-pw',
            webdavRemoteDir: 'tunesync-e2e',
            webdavRetentionCount: 10,
            encryptionEnabled: true,
            encryptionPassphrase: 'enc-passphrase-2026',
            notifyOnFailure: true,
            notifyOnSuccess: false,
          },
        });
        expect(putRes.statusCode).toBe(200);
        const putText = putRes.body;
        expect(putText).not.toContain('super-secret-dav-pw');
        expect(putText).not.toContain('enc-passphrase-2026');

        const savedBody = putRes.json() as AutoBackupStatusDto;
        expect(savedBody.settings.enabled).toBe(true);
        expect(savedBody.settings.hasWebdavPassword).toBe(true);
        expect(savedBody.settings.hasEncryptionPassphrase).toBe(true);
        expect(savedBody.settings.webdavPassword).toBeUndefined();
        expect(savedBody.settings.encryptionPassphrase).toBeUndefined();
        expect(typeof savedBody.nextRunAt).toBe('number');
        expect(savedBody.nextRunAt!).toBeGreaterThan(Date.now());

        // 4. Blank update preserves existing secrets and switches to weekly schedule
        const updateRes = await app.inject({
          method: 'PUT',
          url: '/api/settings/auto-backup',
          payload: {
            ...savedBody.settings,
            frequency: 'weekly',
            dayOfWeek: 3,
            timeOfDay: '05:15',
            webdavPassword: '',
            encryptionPassphrase: '',
          },
        });
        expect(updateRes.statusCode).toBe(200);
        const updatedBody = updateRes.json() as AutoBackupStatusDto;
        expect(updatedBody.settings.frequency).toBe('weekly');
        expect(updatedBody.settings.hasWebdavPassword).toBe(true);
        expect(updatedBody.settings.hasEncryptionPassphrase).toBe(true);
        expect(typeof updatedBody.nextRunAt).toBe('number');
        expect(updatedBody.nextRunAt!).toBeGreaterThan(Date.now());

        // 5. POST /api/settings/auto-backup/test-webdav uses saved password when omitted
        const testDavRes = await app.inject({
          method: 'POST',
          url: '/api/settings/auto-backup/test-webdav',
          payload: {
            ...updatedBody.settings,
            webdavPassword: '',
          },
        });
        expect(testDavRes.statusCode).toBe(200);
        expect((testDavRes.json() as { ok: boolean }).ok).toBe(true);

        // 6. Clear secrets + disable schedule -> nextRunAt becomes null
        const clearRes = await app.inject({
          method: 'PUT',
          url: '/api/settings/auto-backup',
          payload: {
            ...updatedBody.settings,
            enabled: false,
            clearWebdavPassword: true,
            clearEncryptionPassphrase: true,
          },
        });
        expect(clearRes.statusCode).toBe(200);
        const clearedBody = clearRes.json() as AutoBackupStatusDto;
        expect(clearedBody.settings.hasWebdavPassword).toBe(false);
        expect(clearedBody.settings.hasEncryptionPassphrase).toBe(false);
        expect(clearedBody.nextRunAt).toBeNull();
      } finally {
        await app.close();
      }
    });

    it('supports encrypted POST /api/backup/export -> POST /api/backup/decrypt -> POST /api/backup/import (both decrypted and direct encrypted)', async () => {
      const srcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-enc-src-'));
      const dstDirA = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-enc-dst-a-'));
      const dstDirB = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-enc-dst-b-'));
      tempDirs.push(srcDir, dstDirA, dstDirB);

      const passphrase = 'e2e-export-passphrase';
      let encryptedEnvelope: TunesyncEncryptedBackup;

      // Seed source instance and export encrypted full backup
      const { app: srcApp } = await buildServer({
        dataDir: srcDir,
        adapters: createFakeAdapters(),
        enableScheduler: false,
        envPassword: '',
      });
      try {
        const qqAcc = (
          await srcApp.inject({
            method: 'POST',
            url: '/api/accounts/qqmusic',
            payload: { displayName: '源 QQ', mode: 'cookie', cookie: 'uin=o100; qm_keyst=qq_secret_e2e' },
          })
        ).json() as { id: string };

        const spAcc = (
          await srcApp.inject({
            method: 'POST',
            url: '/api/accounts/spotify',
            payload: { displayName: '目标 Spotify', clientId: 'sp-client-e2e' },
          })
        ).json() as { account: { id: string } };

        const rule = (
          await srcApp.inject({
            method: 'POST',
            url: '/api/rules',
            payload: {
              name: 'Encrypted Export Rule',
              sourceAccountId: qqAcc.id,
              sourcePlaylistId: '1001',
              targetAccountId: spAcc.account.id,
              targetPlaylistId: 'sp-b1',
              syncMode: 'MIRROR',
            },
          })
        ).json() as { id: string };

        await srcApp.inject({
          method: 'POST',
          url: `/api/rules/${rule.id}/sync`,
          payload: { force: true },
        });

        await srcApp.inject({
          method: 'PUT',
          url: '/api/settings/ai',
          payload: {
            mode: 'openai_compatible',
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-4o-mini',
            apiKey: 'sk-ai-secret-e2e',
          },
        });

        // Reject short passphrase on POST /api/backup/export
        const shortPassRes = await srcApp.inject({
          method: 'POST',
          url: '/api/backup/export',
          payload: { includeCredentials: true, passphrase: '123' },
        });
        expect(shortPassRes.statusCode).toBe(400);

        // Export encrypted backup
        const exportRes = await srcApp.inject({
          method: 'POST',
          url: '/api/backup/export',
          payload: { includeCredentials: true, includeHistory: true, passphrase },
        });
        expect(exportRes.statusCode).toBe(200);
        expect(exportRes.body).not.toContain('qq_secret_e2e');
        expect(exportRes.body).not.toContain('sk-ai-secret-e2e');
        encryptedEnvelope = exportRes.json() as TunesyncEncryptedBackup;
        expect(encryptedEnvelope.format).toBe('tunesync-backup-encrypted');
        expect(encryptedEnvelope.summary?.accounts).toBe(2);
        expect(encryptedEnvelope.summary?.rules).toBe(1);
        expect(encryptedEnvelope.summary?.mappings).toBe(1);

        // Verify legacy GET /api/backup/export still works untouched
        const legacyRes = await srcApp.inject({
          method: 'GET',
          url: '/api/backup/export?includeCredentials=false',
        });
        expect(legacyRes.statusCode).toBe(200);
        expect((legacyRes.json() as TunesyncBackupPayload).format).toBe('tunesync-backup');
      } finally {
        await srcApp.close();
      }

      // Path A: POST /api/backup/decrypt -> POST /api/backup/import (decrypted payload)
      const { app: dstAppA } = await buildServer({
        dataDir: dstDirA,
        adapters: createFakeAdapters(),
        enableScheduler: false,
        envPassword: '',
      });
      try {
        const wrongDecrypt = await dstAppA.inject({
          method: 'POST',
          url: '/api/backup/decrypt',
          payload: { encryptedBackup: encryptedEnvelope, passphrase: 'wrong-password' },
        });
        expect(wrongDecrypt.statusCode).toBe(400);

        const decryptRes = await dstAppA.inject({
          method: 'POST',
          url: '/api/backup/decrypt',
          payload: { encryptedBackup: encryptedEnvelope, passphrase },
        });
        expect(decryptRes.statusCode).toBe(200);
        const { payload } = decryptRes.json() as { payload: TunesyncBackupPayload };
        expect(payload.accounts).toHaveLength(2);
        expect(payload.rules).toHaveLength(1);

        const importRes = await dstAppA.inject({
          method: 'POST',
          url: '/api/backup/import',
          payload: { mode: 'replace', backup: payload },
        });
        expect(importRes.statusCode).toBe(200);
        const resultA = importRes.json() as BackupImportResultDto;
        expect(resultA.imported.accounts).toBe(2);
        expect(resultA.imported.rules).toBe(1);
        expect(resultA.imported.mappings).toBe(1);
        expect(resultA.credentialsRestored).toBe(2);

        const aiA = (await dstAppA.inject({ method: 'GET', url: '/api/settings/ai' })).json() as {
          hasApiKey: boolean;
        };
        expect(aiA.hasApiKey).toBe(true);
      } finally {
        await dstAppA.close();
      }

      // Path B: Direct encrypted import via POST /api/backup/import { mode, encryptedBackup, passphrase }
      const { app: dstAppB } = await buildServer({
        dataDir: dstDirB,
        adapters: createFakeAdapters(),
        enableScheduler: false,
        envPassword: '',
      });
      try {
        const wrongDirect = await dstAppB.inject({
          method: 'POST',
          url: '/api/backup/import',
          payload: { mode: 'replace', encryptedBackup: encryptedEnvelope, passphrase: 'nope-wrong' },
        });
        expect(wrongDirect.statusCode).toBe(400);

        const directRes = await dstAppB.inject({
          method: 'POST',
          url: '/api/backup/import',
          payload: { mode: 'replace', encryptedBackup: encryptedEnvelope, passphrase },
        });
        expect(directRes.statusCode).toBe(200);
        const resultB = directRes.json() as BackupImportResultDto;
        expect(resultB.imported.accounts).toBe(2);
        expect(resultB.imported.rules).toBe(1);
        expect(resultB.imported.mappings).toBe(1);
        expect(resultB.credentialsRestored).toBe(2);

        const aiB = (await dstAppB.inject({ method: 'GET', url: '/api/settings/ai' })).json() as {
          hasApiKey: boolean;
        };
        expect(aiB.hasApiKey).toBe(true);
      } finally {
        await dstAppB.close();
      }
    });

    it('runs auto-backup via API, downloads local archive, restores deleted accounts/rules from encrypted local archive, and deletes archive', async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-e2e-local-restore-'));
      tempDirs.push(dataDir);

      const { app } = await buildServer({
        dataDir,
        adapters: createFakeAdapters(),
        enableScheduler: false,
        envPassword: '',
      });

      try {
        // 1. Seed accounts, rule, sync run, and AI settings
        const qqAcc = (
          await app.inject({
            method: 'POST',
            url: '/api/accounts/qqmusic',
            payload: { displayName: '恢复测试 QQ', mode: 'cookie', cookie: 'uin=o555; qm_keyst=restore_tok' },
          })
        ).json() as { id: string };

        const spAcc = (
          await app.inject({
            method: 'POST',
            url: '/api/accounts/spotify',
            payload: { displayName: '恢复测试 Spotify', clientId: 'sp-restore-id' },
          })
        ).json() as { account: { id: string } };

        const rule = (
          await app.inject({
            method: 'POST',
            url: '/api/rules',
            payload: {
              name: 'Local Restore Rule',
              sourceAccountId: qqAcc.id,
              sourcePlaylistId: '1001',
              targetAccountId: spAcc.account.id,
              targetPlaylistId: 'sp-b1',
              syncMode: 'MIRROR',
            },
          })
        ).json() as { id: string };

        await app.inject({
          method: 'POST',
          url: `/api/rules/${rule.id}/sync`,
          payload: { force: true },
        });

        await app.inject({
          method: 'PUT',
          url: '/api/settings/ai',
          payload: {
            mode: 'openai_compatible',
            baseUrl: 'https://api.example.com/v1',
            model: 'gpt-restore',
            apiKey: 'sk-restore-secret',
          },
        });

        // 2. Configure encrypted auto-backup
        const passphrase = 'local-restore-pass';
        const saveRes = await app.inject({
          method: 'PUT',
          url: '/api/settings/auto-backup',
          payload: {
            enabled: false,
            frequency: 'daily',
            timeOfDay: '03:00',
            dayOfWeek: 0,
            includeCredentials: true,
            includeHistory: true,
            localEnabled: true,
            localDir: '',
            localRetentionCount: 7,
            webdavEnabled: false,
            webdavUrl: '',
            webdavUsername: '',
            webdavRemoteDir: '',
            webdavRetentionCount: 14,
            encryptionEnabled: true,
            encryptionPassphrase: passphrase,
            notifyOnFailure: false,
            notifyOnSuccess: false,
          },
        });
        expect(saveRes.statusCode).toBe(200);

        // 3. Trigger manual auto-backup via API
        const runRes = await app.inject({
          method: 'POST',
          url: '/api/settings/auto-backup/run',
        });
        expect(runRes.statusCode).toBe(200);
        const { run, status } = runRes.json() as {
          run: AutoBackupRunRecord;
          status: AutoBackupStatusDto;
        };
        expect(run.status).toBe('SUCCESS');
        expect(run.encrypted).toBe(true);
        expect(run.fileName).toMatch(/\.enc\.json$/);
        expect(status.localFiles.some((f) => f.fileName === run.fileName)).toBe(true);

        // 4. Download local archive via GET /api/backup/local/:fileName
        const dlRes = await app.inject({
          method: 'GET',
          url: `/api/backup/local/${encodeURIComponent(run.fileName)}`,
        });
        expect(dlRes.statusCode).toBe(200);
        expect(dlRes.headers['content-disposition']).toContain(`filename="${run.fileName}"`);
        expect(dlRes.body).not.toContain('restore_tok');
        expect(dlRes.body).not.toContain('sk-restore-secret');
        expect((JSON.parse(dlRes.body) as TunesyncEncryptedBackup).format).toBe(
          'tunesync-backup-encrypted',
        );

        // 5. Delete rule and both accounts to simulate accidental loss
        expect((await app.inject({ method: 'DELETE', url: `/api/rules/${rule.id}` })).statusCode).toBe(
          204,
        );
        expect(
          (await app.inject({ method: 'DELETE', url: `/api/accounts/${qqAcc.id}` })).statusCode,
        ).toBe(204);
        expect(
          (await app.inject({ method: 'DELETE', url: `/api/accounts/${spAcc.account.id}` }))
            .statusCode,
        ).toBe(204);

        expect((await app.inject({ method: 'GET', url: '/api/accounts' })).json()).toHaveLength(0);
        expect((await app.inject({ method: 'GET', url: '/api/rules' })).json()).toHaveLength(0);

        // 6. Attempt restore without passphrase -> 400
        const noPassRestore = await app.inject({
          method: 'POST',
          url: `/api/backup/local/${encodeURIComponent(run.fileName)}/restore`,
          payload: { mode: 'replace' },
        });
        expect(noPassRestore.statusCode).toBe(400);

        // 7. Attempt restore with wrong passphrase -> 400
        const wrongPassRestore = await app.inject({
          method: 'POST',
          url: `/api/backup/local/${encodeURIComponent(run.fileName)}/restore`,
          payload: { mode: 'replace', passphrase: 'wrong-restore-pass' },
        });
        expect(wrongPassRestore.statusCode).toBe(400);

        // 8. Restore with correct passphrase -> accounts, rules, mappings, snapshots, and AI settings restored!
        const restoreRes = await app.inject({
          method: 'POST',
          url: `/api/backup/local/${encodeURIComponent(run.fileName)}/restore`,
          payload: { mode: 'replace', passphrase },
        });
        expect(restoreRes.statusCode).toBe(200);
        const restored = restoreRes.json() as BackupImportResultDto;
        expect(restored.imported.accounts).toBe(2);
        expect(restored.imported.rules).toBe(1);
        expect(restored.imported.mappings).toBe(1);
        expect(restored.imported.snapshots).toBe(2);
        expect(restored.credentialsRestored).toBe(2);

        const accountsAfter = (await app.inject({ method: 'GET', url: '/api/accounts' })).json() as Array<{
          id: string;
          displayName: string;
        }>;
        const rulesAfter = (await app.inject({ method: 'GET', url: '/api/rules' })).json() as Array<{
          id: string;
          name: string;
        }>;
        expect(accountsAfter).toHaveLength(2);
        expect(rulesAfter).toHaveLength(1);
        expect(rulesAfter[0]?.name).toBe('Local Restore Rule');

        // 9. Delete local archive via DELETE /api/backup/local/:fileName
        const delRes = await app.inject({
          method: 'DELETE',
          url: `/api/backup/local/${encodeURIComponent(run.fileName)}`,
        });
        expect(delRes.statusCode).toBe(200);
        const { localFiles } = delRes.json() as { localFiles: LocalBackupFileDto[] };
        expect(localFiles).toHaveLength(0);
      } finally {
        await app.close();
      }
    });

    it('redacts webhookUrl, barkUrl, and missingTrackWebhookUrl on safe backup export and preserves them on merge import', async () => {
      const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-redacted-notif-'));
      tempDirs.push(dataDir);

      const { app, ctx, syncService, scheduler } = await buildServer({
        dataDir,
        adapters: createFakeAdapters(),
        enableScheduler: false,
        envPassword: '',
      });

      try {
        syncService.saveNotificationSettings({
          enabled: true,
          provider: 'webhook',
          webhookUrl: 'https://hooks.slack.com/services/SECRET/TOKEN',
          telegramBotToken: '123456:SECRET_TG_TOKEN',
          telegramChatId: '999888',
          barkUrl: 'https://api.day.app/SECRET_BARK_KEY',
          onSyncFinished: true,
          onlyNotifyWhenChanged: false,
          onAuthExpired: true,
          onSyncError: true,
          onMissingTracks: true,
          missingTrackWebhookUrl: 'https://downloader.example.com/hook?key=SECRET_MISSING_KEY',
        });

        const redacted = exportBackupData(ctx, syncService, { includeCredentials: false });
        expect(redacted.settings?.notifications?.webhookUrl).toBeUndefined();
        expect(redacted.settings?.notifications?.barkUrl).toBeUndefined();
        expect(redacted.settings?.notifications?.missingTrackWebhookUrl).toBeUndefined();
        expect(redacted.settings?.notifications?.telegramBotToken).toBeUndefined();
        const rawJson = JSON.stringify(redacted);
        expect(rawJson).not.toContain('SECRET/TOKEN');
        expect(rawJson).not.toContain('SECRET_TG_TOKEN');
        expect(rawJson).not.toContain('SECRET_BARK_KEY');
        expect(rawJson).not.toContain('SECRET_MISSING_KEY');

        // Merge import of redacted backup must preserve existing local webhook/bark/missingTrack URLs & TG token
        importBackupData(ctx, syncService, scheduler, {
          mode: 'merge',
          backup: redacted,
        });

        const afterMerge = syncService.getNotificationSettings();
        expect(afterMerge.webhookUrl).toBe('https://hooks.slack.com/services/SECRET/TOKEN');
        expect(afterMerge.barkUrl).toBe('https://api.day.app/SECRET_BARK_KEY');
        expect(afterMerge.missingTrackWebhookUrl).toBe(
          'https://downloader.example.com/hook?key=SECRET_MISSING_KEY',
        );
        expect(afterMerge.telegramBotToken).toBe('123456:SECRET_TG_TOKEN');
      } finally {
        await app.close();
      }
    });
  });
});
