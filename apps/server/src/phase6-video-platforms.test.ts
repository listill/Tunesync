import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CanonicalTrack, VideoMatchOptions } from '@tunesync/shared';
import {
  AdapterRegistry,
  BilibiliAdapter,
  RateLimitError,
  YouTubeAdapter,
  buildYouTubeAuthorizationHeader,
  computeBilibiliMixinKey,
  computeBilibiliTicketHexSign,
  extractInnerTubeErrorDetail,
  extractBilibiliPlaylistId,
  extractYouTubePlaylistId,
  isInnerTubeLoggedOut,
  parseBilibiliCurlOrCookie,
  parseYouTubeCurlOrCookie,
  signBilibiliWbiParams,
  type AccountContext,
  type BilibiliCredentials,
  type MusicPlatformAdapter,
  type PlatformCredentials,
  type YouTubeCredentials,
} from './adapters/index.js';
import {
  checkVideoQualityGate,
  cleanVideoTrackForMusicSync,
  evaluateVideoCandidate,
  isOfficialMusicChannel,
} from './core/video-matcher.js';
import { matchTrackAcrossPlatforms } from './core/matcher.js';
import { detectShareLinkPlatform } from './core/share-link-parser.js';
import { buildServer } from './app.js';

describe('Phase 6: Video Music Ecosystem (Bilibili & YouTube Main Site)', () => {
  describe('Bilibili WBI signing & parsers', () => {
    it('computes deterministic WBI mixin key and signed params', () => {
      const imgKey = '7cd084941338484aae1ad9425b84077c';
      const subKey = '4932caff0ff746eab6f01bf08b70ac45';
      const mixin = computeBilibiliMixinKey(imgKey, subKey);
      expect(mixin).toHaveLength(32);

      const signed = signBilibiliWbiParams(
        { keyword: "周杰伦 '晴天'!", search_type: 'video' },
        imgKey,
        subKey,
        1700000000,
      );
      expect(signed.get('wts')).toBe('1700000000');
      expect(signed.get('keyword')).toBe('周杰伦 晴天');
      expect(computeBilibiliTicketHexSign(1700000000)).toMatch(/^[0-9a-f]{64}$/);
      expect(computeBilibiliTicketHexSign(1700000000)).toBe(
        computeBilibiliTicketHexSign(1700000000),
      );
      expect(signed.get('w_rid')).toMatch(/^[0-9a-f]{32}$/);

      // Same inputs produce identical w_rid
      const signed2 = signBilibiliWbiParams(
        { search_type: 'video', keyword: "周杰伦 '晴天'!" },
        imgKey,
        subKey,
        1700000000,
      );
      expect(signed2.get('w_rid')).toBe(signed.get('w_rid'));
    });

    it('parses Bilibili cURL / Cookie and playlist URLs', () => {
      const parsed = parseBilibiliCurlOrCookie(
        `curl 'https://api.bilibili.com/x/web-interface/nav' -H 'cookie: SESSDATA=abc123; bili_jct=csrf999; DedeUserID=42001; buvid3=BV3XYZ'`,
      );
      expect(parsed.cookie).toContain('SESSDATA=abc123');
      expect(parsed.uid).toBe('42001');
      expect(parsed.buvid3).toBe('BV3XYZ');

      // Real Chrome Copy-as-cURL with multiline continuation and -b $'...\'...' ANSI-C quoting
      const chromeCurl = [
        "curl --url 'https://api.bilibili.com/x/web-interface/nav' \\",
        "  -H 'accept: */*' \\",
        "  -b $'DedeUserID=12345678; buvid3=MOCK-BUVID3-INFOC; rpdid=|(u~||mockVal\\'u~m|kR)Y~~; SESSDATA=sess_ok_123; bili_jct=csrf_ok_456'",
      ].join('\n');
      const parsedChrome = parseBilibiliCurlOrCookie(chromeCurl);
      expect(parsedChrome.uid).toBe('12345678');
      expect(parsedChrome.buvid3).toBe('MOCK-BUVID3-INFOC');
      expect(parsedChrome.cookie).toContain('SESSDATA=sess_ok_123');
      expect(parsedChrome.cookie).toContain("rpdid=|(u~||mockVal'u~m|kR)Y~~");
      expect(parsedChrome.cookie).not.toContain('curl');
      expect(parsedChrome.cookie).not.toMatch(/[\r\n]/);

      expect(extractBilibiliPlaylistId('稍后再看')).toBe('toview');
      expect(extractBilibiliPlaylistId('toview')).toBe('toview');
      expect(extractBilibiliPlaylistId('https://space.bilibili.com/42001/favlist?fid=99887766')).toBe(
        '99887766',
      );
      expect(extractBilibiliPlaylistId('https://www.bilibili.com/medialist/detail/ml55443322')).toBe(
        '55443322',
      );
      expect(
        detectShareLinkPlatform('https://space.bilibili.com/42001/favlist?fid=99887766'),
      ).toEqual({
        platform: 'bilibili',
        playlistId: '99887766',
      });
    });

    it('parses YouTube Main Site cURL / Cookie and playlist IDs', () => {
      const parsed = parseYouTubeCurlOrCookie(
        `curl 'https://www.youtube.com/youtubei/v1/browse' -H 'cookie: SAPISID=test_sapisid; SID=abc' -H 'x-goog-authuser: 1'`,
      );
      expect(parsed.cookie).toContain('SAPISID=test_sapisid');
      expect(parsed.authUser).toBe('1');

      expect(extractYouTubePlaylistId('watch_later')).toBe('WL');
      expect(extractYouTubePlaylistId('VLWL')).toBe('WL');
      expect(extractYouTubePlaylistId('VLLL')).toBe('LL');
      expect(
        extractYouTubePlaylistId('https://www.youtube.com/playlist?list=PLxyz987654'),
      ).toBe('PLxyz987654');

      const authHeader = buildYouTubeAuthorizationHeader(
        'SAPISID=s1; __Secure-1PAPISID=p1; __Secure-3PAPISID=p3',
        'https://www.youtube.com',
        1700000000,
      );
      expect(authHeader).toContain('SAPISIDHASH 1700000000_');
      expect(authHeader).toContain('SAPISID1PHASH 1700000000_');
      expect(authHeader).toContain('SAPISID3PHASH 1700000000_');
      expect(
        isInnerTubeLoggedOut({
          responseContext: {
            serviceTrackingParams: [
              { service: 'GFEEDBACK', params: [{ key: 'logged_in', value: '0' }] },
            ],
          },
        }),
      ).toBe(true);
      expect(
        extractInnerTubeErrorDetail({
          alerts: [{ alertRenderer: { text: { runs: [{ text: '该播放列表不存在。' }] } } }],
        }),
      ).toBe('该播放列表不存在。');
    });
  });

  describe('Video matcher & reverse title cleaner', () => {
    it('detects official music labels and verified channels', () => {
      expect(isOfficialMusicChannel('索尼音乐')).toBe(true);
      expect(isOfficialMusicChannel('华纳音乐北京')).toBe(true);
      expect(isOfficialMusicChannel('Jay Chou - Topic')).toBe(true);
      expect(isOfficialMusicChannel('AdeleVEVO')).toBe(true);
      expect(isOfficialMusicChannel('THE FIRST TAKE')).toBe(true);
      expect(isOfficialMusicChannel('路人甲的翻唱频道')).toBe(false);
    });

    it('boosts preferred creators & official labels and enforces strict whitelist', () => {
      const source: CanonicalTrack = {
        platform: 'qqmusic',
        trackId: 'qq-1',
        title: '晴天',
        artists: ['周杰伦'],
        durationMs: 269_000,
      };

      const officialCand: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1official',
        title: '【Hi-Res无损】周杰伦 - 晴天 官方音源',
        artists: ['索尼音乐'],
        channelName: '索尼音乐',
        isOfficialChannel: true,
        durationMs: 270_000,
        videoPartsCount: 1,
      };

      const randomCoverCand: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1cover',
        title: '周杰伦 晴天 吉他弹唱翻唱 cover 教程',
        artists: ['吉他小哥'],
        channelName: '吉他小哥',
        isOfficialChannel: false,
        durationMs: 265_000,
        videoPartsCount: 1,
      };

      const multiPartCand: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1album',
        title: '周杰伦 晴天 全专辑合集',
        artists: ['音乐搬运'],
        channelName: '音乐搬运',
        durationMs: 900_000,
        videoPartsCount: 20,
      };

      const opts: VideoMatchOptions = {
        contentMode: 'STUDIO_AUDIO',
        preferOfficialLabels: true,
        preferredCreators: [{ name: '索尼音乐', platform: 'bilibili', isOfficial: true }],
        blockedCreators: [],
        strictCreatorsOnly: false,
        preferSinglePart: true,
      };

      const officialEval = evaluateVideoCandidate(source, officialCand, opts);
      const coverEval = evaluateVideoCandidate(source, randomCoverCand, opts);
      const multiEval = evaluateVideoCandidate(source, multiPartCand, opts);

      expect(officialEval.rejectedByStrictCreators).toBe(false);
      expect(officialEval.delta).toBeGreaterThan(0.3);
      expect(coverEval.delta).toBeLessThan(0);
      expect(multiEval.delta).toBeLessThan(-0.3);

      // Strict creators mode rejects non-whitelisted candidates
      const strictEval = evaluateVideoCandidate(source, randomCoverCand, {
        ...opts,
        strictCreatorsOnly: true,
      });
      expect(strictEval.rejectedByStrictCreators).toBe(true);
    });

    it('strictly breaks ties by preferred creator priority order (#1 beats #2 even at 100% score)', async () => {
      const source: CanonicalTrack = {
        platform: 'qqmusic',
        trackId: 'qq-2',
        title: '晴天',
        artists: ['周杰伦'],
        durationMs: 269_000,
      };
      const candA: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1upA',
        title: '【Hi-Res无损】周杰伦 - 晴天 官方音源',
        artists: ['音乐私藏馆'],
        channelName: '音乐私藏馆',
        durationMs: 269_000,
        videoPartsCount: 1,
      };
      const candB: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1upB',
        title: '【Hi-Res无损】周杰伦 - 晴天 官方音源',
        artists: ['JLRS-LeoFM'],
        channelName: 'JLRS-LeoFM',
        durationMs: 269_000,
        videoPartsCount: 1,
      };

      const fakeAdapter = {
        platform: 'bilibili' as const,
        searchTracks: async () => [candB, candA],
        searchByIsrc: async () => new Map(),
      };
      const fakeAccount = {
        id: 'bili-order',
        platform: 'bilibili' as const,
        displayName: 'Bilibili',
        storefront: null,
        authMode: 'cookie',
        credentials: { mode: 'cookie' as const },
      };

      // Order 1: 音乐私藏馆 (#1) > JLRS-LeoFM (#2)
      const res1 = await matchTrackAcrossPlatforms({
        sourceTrack: source,
        targetAdapter: fakeAdapter as never,
        targetAccount: fakeAccount as never,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          preferOfficialLabels: true,
          preferredCreators: [
            { name: '音乐私藏馆', platform: 'bilibili' },
            { name: 'JLRS-LeoFM', platform: 'bilibili' },
          ],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
        },
      });
      expect(res1.selectedCandidate?.track.trackId).toBe('BV1upA');
      expect(res1.selectedCandidate?.reason).toContain('#1');

      // Order 2: Reverse priority -> JLRS-LeoFM (#1) > 音乐私藏馆 (#2)
      const res2 = await matchTrackAcrossPlatforms({
        sourceTrack: source,
        targetAdapter: fakeAdapter as never,
        targetAccount: fakeAccount as never,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          preferOfficialLabels: true,
          preferredCreators: [
            { name: 'JLRS-LeoFM', platform: 'bilibili' },
            { name: '音乐私藏馆', platform: 'bilibili' },
          ],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
        },
      });
      expect(res2.selectedCandidate?.track.trackId).toBe('BV1upB');
      expect(res2.selectedCandidate?.reason).toContain('#1');
    });

    it('demotes studio speaker re-recordings (e.g. JLRS-LeoFM) and hard-excludes blockedCreators', async () => {
      const source: CanonicalTrack = {
        platform: 'qqmusic',
        trackId: 'qq-xx',
        title: '小小',
        artists: ['容祖儿'],
        durationMs: 263_000,
      };
      const rerecording: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1LEO001',
        title: '在百万豪装录音棚大声听 容祖儿《小小》【Hi-res】',
        artists: ['JLRS-LeoFM'],
        channelName: 'JLRS-LeoFM',
        channelId: '3493093607213343',
        durationMs: 263_000,
      };
      const directAudio: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1DIR002',
        title: '容祖儿 - 小小 无损音质 歌词版',
        artists: ['普通音乐搬运'],
        channelName: '普通音乐搬运',
        channelId: '123456',
        durationMs: 263_000,
      };

      // 1) Even without blacklist, acoustic speaker re-recording is penalized below direct studio audio
      const reRecEval = evaluateVideoCandidate(source, rerecording, {
        contentMode: 'STUDIO_AUDIO',
        preferOfficialLabels: true,
        preferredCreators: [],
        blockedCreators: [],
        strictCreatorsOnly: false,
        preferSinglePart: true,
      });
      const directEval = evaluateVideoCandidate(source, directAudio, {
        contentMode: 'STUDIO_AUDIO',
        preferOfficialLabels: true,
        preferredCreators: [],
        blockedCreators: [],
        strictCreatorsOnly: false,
        preferSinglePart: true,
      });
      expect(reRecEval.rejectedByBlockedCreator).toBe(false);
      expect(reRecEval.delta).toBeLessThan(directEval.delta);
      expect(reRecEval.reasons.some((r) => r.includes('再收音'))).toBe(true);

      // 2) Blacklist hard-excludes creator by UID or name in evaluateVideoCandidate and matchTrackAcrossPlatforms
      const blockedEval = evaluateVideoCandidate(source, rerecording, {
        contentMode: 'STUDIO_AUDIO',
        preferOfficialLabels: true,
        preferredCreators: [],
        blockedCreators: [{ id: '3493093607213343', name: 'JLRS-LeoFM', platform: 'bilibili' }],
        strictCreatorsOnly: false,
        preferSinglePart: true,
      });
      expect(blockedEval.rejectedByBlockedCreator).toBe(true);

      const fakeAdapter = {
        platform: 'bilibili' as const,
        searchByIsrc: async () => new Map(),
        searchTracks: async () => [rerecording, directAudio],
      };
      const fakeAccount = {
        id: 'bili-block-test',
        platform: 'bilibili' as const,
        displayName: 'Bili',
        storefront: null,
        authMode: 'cookie',
        credentials: { mode: 'cookie' as const },
      };

      const matched = await matchTrackAcrossPlatforms({
        sourceTrack: source,
        targetAdapter: fakeAdapter as never,
        targetAccount: fakeAccount as never,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [{ name: 'JLRS-LeoFM', platform: 'bilibili' }],
          strictCreatorsOnly: false,
          preferSinglePart: true,
        },
      });
      expect(matched.selectedCandidate?.track.trackId).toBe('BV1DIR002');
      expect(matched.candidates.some((c) => c.track.trackId === 'BV1LEO001')).toBe(false);
    });

    it('rejects low-resolution low-bitrate video rips instead of force-matching, and falls through to HD candidates', async () => {
      // 1) Pure threshold checks
      expect(checkVideoQualityGate({ videoWidth: 320, videoHeight: 218, videoHasHd: false }, 'HD_720P').passed).toBe(false);
      expect(checkVideoQualityGate({ videoWidth: 640, videoHeight: 480, videoHasHd: false }, 'HD_720P').passed).toBe(false);
      expect(checkVideoQualityGate({ videoWidth: 1280, videoHeight: 720, videoHasHd: false }, 'HD_720P').passed).toBe(true);
      expect(checkVideoQualityGate({ videoWidth: 1280, videoHeight: 720, videoHasHd: false }, 'FHD_1080P').passed).toBe(false);
      expect(checkVideoQualityGate({ videoWidth: 1920, videoHeight: 1080, videoHasHd: true }, 'FHD_1080P').passed).toBe(true);
      expect(checkVideoQualityGate({ videoWidth: 320, videoHeight: 218, videoHasHd: false }, 'ANY').passed).toBe(true);
      expect(checkVideoQualityGate({ videoHasHd: false }, 'HD_720P').passed).toBe(false);

      const source: CanonicalTrack = {
        platform: 'qqmusic',
        trackId: 'qq-ljr',
        title: '生命中不可承受的轻',
        artists: ['梁静茹'],
        durationMs: 248_000,
      };
      const potatoRip: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1LOW218',
        title: '梁静茹mv-生命中不可承受的轻',
        artists: ['路人搬运'],
        channelName: '路人搬运',
        durationMs: 248_000,
      };
      const hdVersion: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1HD1080',
        title: '梁静茹 - 生命中不可承受的轻 1080P',
        artists: ['音乐频道'],
        channelName: '音乐频道',
        durationMs: 249_000,
      };
      const fakeAccount = {
        id: 'bili-qual-test',
        platform: 'bilibili' as const,
        displayName: 'Bili',
        storefront: null,
        authMode: 'cookie',
        credentials: { mode: 'cookie' as const },
      };

      // 2) Only a 320x218 rip exists -> MUST return NOT_FOUND under default HD_720P (never force-match!)
      const onlyLowAdapter = {
        platform: 'bilibili' as const,
        searchByIsrc: async () => new Map(),
        searchTracks: async () => [potatoRip],
        inspectVideoQuality: async () => ({ width: 320, height: 218, hasHd: false, partsCount: 1 }),
      };
      const notFoundOutcome = await matchTrackAcrossPlatforms({
        sourceTrack: source,
        targetAdapter: onlyLowAdapter as never,
        targetAccount: fakeAccount as never,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
          minQuality: 'HD_720P',
        },
      });
      expect(notFoundOutcome.status).toBe('NOT_FOUND');
      expect(notFoundOutcome.selectedCandidate).toBeNull();
      expect(notFoundOutcome.reason).toContain('320×218');

      // 3) Low-res #1 + HD #2 -> automatically rejects #1 and picks #2 (1920x1080)
      const mixedAdapter = {
        platform: 'bilibili' as const,
        searchByIsrc: async () => new Map(),
        searchTracks: async () => [potatoRip, hdVersion],
        inspectVideoQuality: async (_acc: unknown, id: string) =>
          id === 'BV1LOW218'
            ? { width: 320, height: 218, hasHd: false, partsCount: 1 }
            : { width: 1920, height: 1080, hasHd: true, partsCount: 1 },
      };
      const hdOutcome = await matchTrackAcrossPlatforms({
        sourceTrack: source,
        targetAdapter: mixedAdapter as never,
        targetAccount: fakeAccount as never,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
          minQuality: 'HD_720P',
        },
      });
      expect(hdOutcome.status).toBe('SYNCED');
      expect(hdOutcome.selectedCandidate?.track.trackId).toBe('BV1HD1080');
      expect(hdOutcome.selectedCandidate?.reason).toContain('1920×1080');
    });

    it('rejects videos with extra segments / duration mismatch in STUDIO_AUDIO mode while allowing brief MV intros in OFFICIAL_MV mode', async () => {
      const source: CanonicalTrack = {
        platform: 'qqmusic',
        trackId: 'qq-syhy',
        title: '誓言谎言',
        artists: ['李翊君'],
        durationMs: 284_000, // 4:44
      };
      const extendedMv: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1EXT311',
        title: '誓言谎言 - 李翊君',
        artists: ['环球音乐中国'],
        channelName: '环球音乐中国',
        isOfficialChannel: true,
        durationMs: 311_000, // 5:11 (+27s storyline/extra clip)
      };
      const pureAudio: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1PURE286',
        title: '李翊君 - 誓言谎言 无损音质',
        artists: ['音乐私藏馆'],
        channelName: '音乐私藏馆',
        durationMs: 286_000, // 4:46 (+2s exact match)
      };

      // 1) In STUDIO_AUDIO mode, +27s video is hard-rejected even if from an official label
      const studioEval = evaluateVideoCandidate(source, extendedMv, {
        contentMode: 'STUDIO_AUDIO',
        preferOfficialLabels: true,
        preferredCreators: [],
        blockedCreators: [],
        strictCreatorsOnly: false,
        preferSinglePart: true,
      });
      expect(studioEval.rejectedByDurationMismatch).toBe(true);
      expect(studioEval.reasons[0]).toContain('5:11');
      expect(studioEval.reasons[0]).toContain('+27');

      // 2) In OFFICIAL_MV mode, +27s MV intro/outro is still allowed
      const mvEval = evaluateVideoCandidate(source, extendedMv, {
        contentMode: 'OFFICIAL_MV',
        preferOfficialLabels: true,
        preferredCreators: [],
        blockedCreators: [],
        strictCreatorsOnly: false,
        preferSinglePart: true,
      });
      expect(mvEval.rejectedByDurationMismatch).toBe(false);

      // 3) Full matcher: when only the +27s video exists in STUDIO_AUDIO -> NOT_FOUND (not forced!)
      const fakeAccount = {
        id: 'bili-dur-test',
        platform: 'bilibili' as const,
        displayName: 'Bili',
        storefront: null,
        authMode: 'cookie',
        credentials: { mode: 'cookie' as const },
      };
      const onlyExtendedAdapter = {
        platform: 'bilibili' as const,
        searchByIsrc: async () => new Map(),
        searchTracks: async () => [extendedMv],
      };
      const rejected = await matchTrackAcrossPlatforms({
        sourceTrack: source,
        targetAdapter: onlyExtendedAdapter as never,
        targetAccount: fakeAccount as never,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
        },
      });
      expect(rejected.status).toBe('NOT_FOUND');
      expect(rejected.reason).toContain('+27');

      // 4) When both exist -> skips +27s MV and selects the exact-duration pure studio upload
      const bothAdapter = {
        platform: 'bilibili' as const,
        searchByIsrc: async () => new Map(),
        searchTracks: async () => [extendedMv, pureAudio],
      };
      const matched = await matchTrackAcrossPlatforms({
        sourceTrack: source,
        targetAdapter: bothAdapter as never,
        targetAccount: fakeAccount as never,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
        },
      });
      expect(matched.status).toBe('SYNCED');
      expect(matched.selectedCandidate?.track.trackId).toBe('BV1PURE286');
    });

    it('prioritizes official MVs & official audio over third-party uploads, honors coexisting ranked contentPriorities, and weights view counts', async () => {
      const source: CanonicalTrack = {
        platform: 'qqmusic',
        trackId: 'qq-qt',
        title: '晴天',
        artists: ['周杰伦'],
        durationMs: 269_000, // 4:29
      };

      const officialMv: CanonicalTrack = {
        platform: 'youtube',
        trackId: 'YT_OFF_MV',
        title: '周杰伦 Jay Chou【晴天】Official MV',
        artists: ['杰威尔音乐 JVR Music'],
        channelName: '杰威尔音乐 JVR Music',
        isOfficialChannel: true,
        durationMs: 315_000, // 5:15 (+46s MV intro/outro)
        videoViewCount: 45_000_000,
        videoHeight: 1080,
        videoHasHd: true,
      };

      const officialTopicAudio: CanonicalTrack = {
        platform: 'youtube',
        trackId: 'YT_TOPIC_AUD',
        title: '晴天',
        artists: ['周杰伦 - Topic'],
        channelName: '周杰伦 - Topic',
        isOfficialChannel: true,
        durationMs: 269_000,
        videoViewCount: 5_200_000,
        videoHeight: 1080,
        videoHasHd: true,
      };

      const lowViewThirdPartyAudio: CanonicalTrack = {
        platform: 'youtube',
        trackId: 'YT_3P_LOW',
        title: '【Hi-Res无损】周杰伦 - 晴天 歌词版 纯享',
        artists: ['随风听歌搬运'],
        channelName: '随风听歌搬运',
        isOfficialChannel: false,
        durationMs: 269_000,
        videoViewCount: 650,
        videoHeight: 1080,
        videoHasHd: true,
      };

      const highViewThirdPartyAudio: CanonicalTrack = {
        platform: 'youtube',
        trackId: 'YT_3P_HIGH',
        title: '【无损音质】周杰伦 - 晴天 歌词版',
        artists: ['热歌搬运社'],
        channelName: '热歌搬运社',
        isOfficialChannel: false,
        durationMs: 269_000,
        videoViewCount: 2_800_000,
        videoHeight: 1080,
        videoHasHd: true,
      };

      const officialLive: CanonicalTrack = {
        platform: 'youtube',
        trackId: 'YT_LIVE',
        title: '周杰伦 - 晴天 演唱会 Live 现场版',
        artists: ['杰威尔音乐 JVR Music'],
        channelName: '杰威尔音乐 JVR Music',
        isOfficialChannel: true,
        durationMs: 300_000,
        videoViewCount: 8_000_000,
        videoHeight: 1080,
        videoHasHd: true,
      };

      const fakeAccount = {
        id: 'yt-prio-test',
        platform: 'youtube' as const,
        displayName: 'YouTube',
        storefront: null,
        authMode: 'oauth',
        credentials: { mode: 'oauth' as const },
      };

      // 1) Legacy STUDIO_AUDIO rule: Official MV (+46s intro, 45M views) MUST NOT be discarded and MUST beat low-view third-party Hi-Res upload!
      const legacyStudioAdapter = {
        platform: 'youtube' as const,
        searchByIsrc: async () => new Map(),
        searchTracks: async () => [lowViewThirdPartyAudio, officialMv],
      };
      const legacyStudioOutcome = await matchTrackAcrossPlatforms({
        sourceTrack: source,
        targetAdapter: legacyStudioAdapter as never,
        targetAccount: fakeAccount as never,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
          minQuality: 'HD_720P',
        },
      });
      expect(legacyStudioOutcome.status).toBe('SYNCED');
      expect(legacyStudioOutcome.selectedCandidate?.track.trackId).toBe('YT_OFF_MV');
      expect(legacyStudioOutcome.selectedCandidate?.reason).toContain('千万级高播优质源');

      // 2) Coexisting priorities ['OFFICIAL_MV', 'STUDIO_AUDIO']: Official MV (#1) beats Official Topic Audio (#2)
      const allOfficialAdapter = {
        platform: 'youtube' as const,
        searchByIsrc: async () => new Map(),
        searchTracks: async () => [lowViewThirdPartyAudio, officialTopicAudio, officialMv, officialLive],
      };
      const mvFirstOutcome = await matchTrackAcrossPlatforms({
        sourceTrack: source,
        targetAdapter: allOfficialAdapter as never,
        targetAccount: fakeAccount as never,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'OFFICIAL_MV',
          contentPriorities: ['OFFICIAL_MV', 'STUDIO_AUDIO'],
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
          minQuality: 'HD_720P',
        },
      });
      expect(mvFirstOutcome.status).toBe('SYNCED');
      expect(mvFirstOutcome.selectedCandidate?.track.trackId).toBe('YT_OFF_MV');

      // 3) Coexisting priorities ['STUDIO_AUDIO', 'OFFICIAL_MV']: Official Topic Audio (#1) beats Official MV (#2)
      const studioFirstOutcome = await matchTrackAcrossPlatforms({
        sourceTrack: source,
        targetAdapter: allOfficialAdapter as never,
        targetAccount: fakeAccount as never,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          contentPriorities: ['STUDIO_AUDIO', 'OFFICIAL_MV'],
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
          minQuality: 'HD_720P',
        },
      });
      expect(studioFirstOutcome.status).toBe('SYNCED');
      expect(studioFirstOutcome.selectedCandidate?.track.trackId).toBe('YT_TOPIC_AUD');

      // 4) Coexisting priorities ['LIVE_PERFORMANCE', 'OFFICIAL_MV']: Official Live (#1) wins; falls back to Official MV (#2) when no Live exists
      const liveFirstOutcome = await matchTrackAcrossPlatforms({
        sourceTrack: source,
        targetAdapter: allOfficialAdapter as never,
        targetAccount: fakeAccount as never,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'LIVE_PERFORMANCE',
          contentPriorities: ['LIVE_PERFORMANCE', 'OFFICIAL_MV'],
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
          minQuality: 'HD_720P',
        },
      });
      expect(liveFirstOutcome.status).toBe('SYNCED');
      expect(liveFirstOutcome.selectedCandidate?.track.trackId).toBe('YT_LIVE');

      // 5) View count authority breaks ties decisively among non-official uploads
      const thirdPartyOnlyAdapter = {
        platform: 'youtube' as const,
        searchByIsrc: async () => new Map(),
        searchTracks: async () => [lowViewThirdPartyAudio, highViewThirdPartyAudio],
      };
      const viewCountOutcome = await matchTrackAcrossPlatforms({
        sourceTrack: source,
        targetAdapter: thirdPartyOnlyAdapter as never,
        targetAccount: fakeAccount as never,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          contentPriorities: ['OFFICIAL_MV', 'STUDIO_AUDIO'],
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
          minQuality: 'HD_720P',
        },
      });
      expect(viewCountOutcome.status).toBe('SYNCED');
      expect(viewCountOutcome.selectedCandidate?.track.trackId).toBe('YT_3P_HIGH');
    });

    it('cleans noisy Bilibili & YouTube video titles for reverse music sync', () => {
      const cleaned1 = cleanVideoTrackForMusicSync({
        platform: 'bilibili',
        trackId: 'BV1a',
        title: '【Hi-Res无损】周杰伦 - 晴天 4K60帧 MV',
        artists: ['音乐私藏馆'],
        channelName: '音乐私藏馆',
      });
      expect(cleaned1.title).toBe('晴天');
      expect(cleaned1.artists).toEqual(['周杰伦']);

      const cleaned2 = cleanVideoTrackForMusicSync({
        platform: 'bilibili',
        trackId: 'BV1b',
        title: '【音乐私藏馆】林俊杰《修炼爱情》无损音质 纯享版',
        artists: ['音乐私藏馆'],
        channelName: '音乐私藏馆',
      });
      expect(cleaned2.title).toBe('修炼爱情');
      expect(cleaned2.artists).toEqual(['林俊杰']);

      const cleaned3 = cleanVideoTrackForMusicSync({
        platform: 'youtube',
        trackId: 'YT1a',
        title: 'Adele - Hello (Official Music Video)',
        artists: ['AdeleVEVO'],
        channelName: 'AdeleVEVO',
      });
      expect(cleaned3.title).toBe('Hello');
      expect(cleaned3.artists).toEqual(['Adele']);
    });
  });

  describe('Mock Bilibili & YouTube adapters + full E2E sync routes', () => {
    let biliServer: http.Server;
    let ytServer: http.Server;
    let prevBiliBase: string | undefined;
    let prevYtBase: string | undefined;
    let tmpDir: string;
    const biliRequests: Array<{ method: string; url: string; body: string }> = [];
    const ytRequests: Array<{ method: string; url: string; body: string }> = [];

    beforeAll(async () => {
      prevBiliBase = process.env.BILIBILI_API_BASE;
      prevYtBase = process.env.YOUTUBE_API_BASE;
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-phase6-'));

      // Mock Bilibili API Server
      biliServer = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks).toString('utf8');
        const urlStr = req.url ?? '/';
        biliRequests.push({ method: req.method ?? 'GET', url: urlStr, body });
        res.setHeader('Content-Type', 'application/json');

        if (urlStr.startsWith('/x/frontend/finger/spi')) {
          res.end(JSON.stringify({ code: 0, data: { b_3: 'MOCK_BUVID3_999', b_4: 'MOCK_B4' } }));
          return;
        }
        if (urlStr.startsWith('/x/web-interface/nav')) {
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                isLogin: true,
                mid: 42001,
                uname: 'MusicLover',
                wbi_img: {
                  img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                  sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
                },
              },
            }),
          );
          return;
        }
        if (urlStr.startsWith('/x/v2/history/toview/web')) {
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                count: 1,
                list: [
                  {
                    aid: 1001,
                    bvid: 'BV1SONY001',
                    title: '【Hi-Res无损】周杰伦 - 晴天 4K60帧',
                    duration: 269,
                    pic: '//i0.hdslb.com/bfs/archive/cover1.jpg',
                    owner: { mid: 888001, name: '索尼音乐' },
                    videos: 1,
                    state: 0,
                  },
                ],
              },
            }),
          );
          return;
        }
        if (urlStr.startsWith('/x/v3/fav/folder/created/list-all')) {
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                count: 1,
                list: [{ id: 99001, title: '华语精选收藏夹', media_count: 2, attr: 0 }],
              },
            }),
          );
          return;
        }
        if (urlStr.startsWith('/x/v3/fav/resource/list')) {
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                has_more: false,
                medias: [
                  {
                    id: 1001,
                    bvid: 'BV1SONY001',
                    title: '【Hi-Res无损】周杰伦 - 晴天',
                    duration: 269,
                    cover: 'https://i0.hdslb.com/bfs/archive/c1.jpg',
                    upper: { mid: 888001, name: '索尼音乐' },
                    attr: 0,
                    page: 1,
                  },
                  {
                    id: 1002,
                    bvid: 'BV1DEAD002',
                    title: '已失效视频',
                    duration: 0,
                    upper: { mid: 1, name: 'UP' },
                    attr: 9,
                    page: 1,
                  },
                ],
              },
            }),
          );
          return;
        }
        if (urlStr.startsWith('/x/web-interface/wbi/search/type')) {
          const parsedUrl = new URL(urlStr, 'http://127.0.0.1');
          const searchType = parsedUrl.searchParams.get('search_type');
          if (searchType === 'bili_user') {
            res.end(
              JSON.stringify({
                code: 0,
                data: {
                  result: [
                    {
                      mid: 888001,
                      uname: '索尼音乐',
                      upic: '//i0.hdslb.com/bfs/face/sony.jpg',
                      fans: 2500000,
                      videos: 4200,
                      official_verify: { type: 1, desc: '索尼音乐娱乐官方账号' },
                    },
                  ],
                },
              }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                result: [
                  {
                    aid: 2001,
                    bvid: 'BV1COVER01',
                    title: '周杰伦 晴天 吉他翻唱 cover',
                    author: '路人翻唱',
                    mid: 999999,
                    duration: '4:20',
                    pic: '//i0.hdslb.com/bfs/archive/cov.jpg',
                  },
                  {
                    aid: 1001,
                    bvid: 'BV1SONY001',
                    title: '【Hi-Res无损】周杰伦 - 晴天 官方音源',
                    author: '索尼音乐',
                    mid: 888001,
                    duration: '4:29',
                    pic: '//i0.hdslb.com/bfs/archive/sony.jpg',
                  },
                ],
              },
            }),
          );
          return;
        }
        if (urlStr.startsWith('/x/web-interface/view')) {
          res.end(JSON.stringify({ code: 0, data: { aid: 1001, bvid: 'BV1SONY001' } }));
          return;
        }
        if (
          urlStr.startsWith('/x/v3/fav/resource/deal') ||
          urlStr.startsWith('/x/v2/history/toview/add') ||
          urlStr.startsWith('/x/v2/history/toview/del')
        ) {
          res.end(JSON.stringify({ code: 0, data: {} }));
          return;
        }
        if (urlStr.startsWith('/x/v3/fav/folder/add')) {
          res.end(JSON.stringify({ code: 0, data: { id: 777666, title: 'Synced Music' } }));
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ code: -404, message: 'Not Found' }));
      });

      await new Promise<void>((resolve) => biliServer.listen(0, '127.0.0.1', resolve));
      const biliAddr = biliServer.address() as AddressInfo;
      process.env.BILIBILI_API_BASE = `http://127.0.0.1:${biliAddr.port}`;

      // Mock YouTube Main Site InnerTube Server
      ytServer = http.createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks).toString('utf8');
        const urlStr = req.url ?? '/';
        ytRequests.push({ method: req.method ?? 'GET', url: urlStr, body });
        res.setHeader('Content-Type', 'application/json');

        const parsedBody = body ? (JSON.parse(body) as Record<string, unknown>) : {};

        if (urlStr.startsWith('/account/account_menu')) {
          res.end(
            JSON.stringify({
              actions: [
                {
                  activeAccountHeaderRenderer: {
                    accountName: { simpleText: 'YouTube Tester' },
                    channelHandle: { simpleText: '@yttester' },
                  },
                },
              ],
            }),
          );
          return;
        }
        if (urlStr.startsWith('/browse/edit_playlist')) {
          res.end(JSON.stringify({ status: 'STATUS_SUCCEEDED' }));
          return;
        }
        if (urlStr.startsWith('/like/like') || urlStr.startsWith('/like/removelike')) {
          res.end(JSON.stringify({ status: 'STATUS_SUCCEEDED' }));
          return;
        }
        if (urlStr.startsWith('/playlist/create')) {
          res.end(JSON.stringify({ playlistId: 'PLcreated999' }));
          return;
        }
        if (urlStr.startsWith('/browse')) {
          const browseId = parsedBody.browseId;
          if (browseId === 'FEplaylist_aggregation') {
            res.end(
              JSON.stringify({
                contents: {
                  items: [
                    {
                      gridPlaylistRenderer: {
                        playlistId: 'PLmusic2026',
                        title: { simpleText: 'YouTube Music Videos' },
                        videoCountText: { runs: [{ text: '12 videos' }] },
                      },
                    },
                    {
                      lockupViewModel: {
                        contentId: 'PLlockup88',
                        contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST',
                        contentImage: {
                          collectionThumbnailViewModel: {
                            primaryThumbnail: {
                              thumbnailViewModel: {
                                image: {
                                  sources: [{ url: 'https://i.ytimg.com/vi/abc/hqdefault.jpg', width: 480 }],
                                },
                                overlays: [
                                  {
                                    thumbnailOverlayBadgeViewModel: {
                                      thumbnailBadges: [
                                        {
                                          thumbnailBadgeViewModel: {
                                            text: '87 个视频',
                                          },
                                        },
                                      ],
                                    },
                                  },
                                ],
                              },
                            },
                          },
                        },
                        metadata: {
                          lockupMetadataViewModel: {
                            title: { content: '我喜欢的歌' },
                          },
                        },
                      },
                    },
                    {
                      lockupViewModel: {
                        contentId: 'WL',
                        contentType: 'LOCKUP_CONTENT_TYPE_PLAYLIST',
                        contentImage: {
                          collectionThumbnailViewModel: {
                            primaryThumbnail: {
                              thumbnailViewModel: {
                                overlays: [
                                  {
                                    thumbnailOverlayBadgeViewModel: {
                                      thumbnailBadges: [
                                        {
                                          thumbnailBadgeViewModel: {
                                            text: '19 videos',
                                          },
                                        },
                                      ],
                                    },
                                  },
                                ],
                              },
                            },
                          },
                        },
                        metadata: {
                          lockupMetadataViewModel: {
                            title: { content: 'Watch Later' },
                          },
                        },
                      },
                    },
                  ],
                },
              }),
            );
            return;
          }
          res.end(
            JSON.stringify({
              contents: {
                items: [
                  {
                    playlistVideoRenderer: {
                      videoId: 'dQw4w9WgXcQ',
                      setVideoId: 'SET_VID_1',
                      title: { runs: [{ text: 'Adele - Hello (Official Music Video)' }] },
                      shortBylineText: {
                        runs: [
                          {
                            text: 'AdeleVEVO',
                            navigationEndpoint: { browseEndpoint: { browseId: 'UCadele123' } },
                          },
                        ],
                      },
                      lengthSeconds: '295',
                      isPlayable: true,
                    },
                  },
                  {
                    playlistVideoRenderer: {
                      videoId: 'deadVid999',
                      setVideoId: 'SET_VID_2',
                      title: { simpleText: '[Deleted video]' },
                      isPlayable: false,
                    },
                  },
                ],
              },
            }),
          );
          return;
        }
        if (urlStr.startsWith('/search')) {
          res.end(
            JSON.stringify({
              contents: {
                videoRenderer: {
                  videoId: 'ytMV001',
                  title: { runs: [{ text: 'Jay Chou - Sunny Day (Official MV)' }] },
                  ownerText: {
                    runs: [
                      {
                        text: 'Jay Chou',
                        navigationEndpoint: { browseEndpoint: { browseId: 'UCjaychou' } },
                      },
                    ],
                  },
                  ownerBadges: [
                    {
                      metadataBadgeRenderer: {
                        style: 'BADGE_STYLE_TYPE_VERIFIED_ARTIST',
                        tooltip: 'Official Artist Channel',
                      },
                    },
                  ],
                  lengthText: { simpleText: '4:29' },
                },
              },
            }),
          );
          return;
        }

        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not Found' }));
      });

      await new Promise<void>((resolve) => ytServer.listen(0, '127.0.0.1', resolve));
      const ytAddr = ytServer.address() as AddressInfo;
      process.env.YOUTUBE_API_BASE = `http://127.0.0.1:${ytAddr.port}`;
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => biliServer.close(() => resolve()));
      await new Promise<void>((resolve) => ytServer.close(() => resolve()));
      if (prevBiliBase === undefined) delete process.env.BILIBILI_API_BASE;
      else process.env.BILIBILI_API_BASE = prevBiliBase;
      if (prevYtBase === undefined) delete process.env.YOUTUBE_API_BASE;
      else process.env.YOUTUBE_API_BASE = prevYtBase;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('runs BilibiliAdapter end-to-end (health, favs, toview, dead detection, WBI search, creators, add/remove)', async () => {
      const adapter = new BilibiliAdapter();
      const account: AccountContext<BilibiliCredentials> = {
        id: 'bili-acc-1',
        platform: 'bilibili',
        displayName: '我的 Bilibili',
        storefront: null,
        authMode: 'cookie',
        credentials: {
          mode: 'cookie',
          cookie: 'SESSDATA=s1; bili_jct=csrf1; DedeUserID=42001',
          uid: '42001',
        },
      };

      const health = await adapter.checkAuthHealth(account);
      expect(health.status).toBe('ACTIVE');
      expect(health.message).toContain('MusicLover');

      const playlists = await adapter.listUserPlaylists(account);
      expect(playlists.map((p) => p.id)).toEqual(['toview', '99001']);

      const favTracks = await adapter.getPlaylistTracks(account, '99001');
      expect(favTracks).toHaveLength(2);
      expect(favTracks[0]?.trackId).toBe('BV1SONY001');
      expect(favTracks[0]?.isOfficialChannel).toBe(true);
      expect(favTracks[1]?.availability).toBe('UNAVAILABLE');
      expect(favTracks[1]?.unavailableReason).toBe('DELETED_OR_PRIVATE');

      const creators = await adapter.searchCreators(account, '索尼音乐');
      expect(creators).toHaveLength(1);
      expect(creators[0]?.mid).toBe('888001');
      expect(creators[0]?.isOfficial).toBe(true);

      // Verify WBI-signed video search & preferred creator matching via matchTrackAcrossPlatforms
      const matchOutcome = await matchTrackAcrossPlatforms({
        sourceTrack: {
          platform: 'qqmusic',
          trackId: 'qq-qt',
          title: '晴天',
          artists: ['周杰伦'],
          durationMs: 269_000,
        },
        targetAdapter: adapter as never,
        targetAccount: account as never,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          preferOfficialLabels: true,
          preferredCreators: [{ name: '索尼音乐', platform: 'bilibili', isOfficial: true }],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
        },
      });
      expect(matchOutcome.status).toBe('SYNCED');
      expect(matchOutcome.selectedCandidate?.track.trackId).toBe('BV1SONY001');
      expect(matchOutcome.selectedCandidate?.reason).toContain('索尼音乐');

      await adapter.addTracks(account, 'toview', ['BV1SONY001']);
      await adapter.addTracks(account, '99001', ['BV1SONY001']);
      await adapter.removeTracks(account, 'toview', ['BV1SONY001']);
      const created = await adapter.createPlaylist(account, { name: 'Synced Music' });
      expect(created.id).toBe('777666');

      expect(biliRequests.some((r) => r.url.includes('w_rid='))).toBe(true);
      expect(biliRequests.some((r) => r.url.startsWith('/x/v2/history/toview/add'))).toBe(true);
    });

    it('runs YouTubeAdapter end-to-end (health, WL/LL/playlists, dead detection, search, add/remove)', async () => {
      const adapter = new YouTubeAdapter();
      const account: AccountContext<YouTubeCredentials> = {
        id: 'yt-acc-1',
        platform: 'youtube',
        displayName: '我的 YouTube',
        storefront: 'US',
        authMode: 'cookie',
        credentials: {
          mode: 'cookie',
          cookie: 'SAPISID=mock_sapisid; SID=abc',
          authUser: '0',
          region: 'US',
          language: 'zh-CN',
        },
      };

      const health = await adapter.checkAuthHealth(account);
      expect(health.status).toBe('ACTIVE');
      expect(health.message).toContain('YouTube Tester');

      const playlists = await adapter.listUserPlaylists(account);
      expect(playlists.map((p) => p.id)).toEqual(['WL', 'LL', 'PLmusic2026', 'PLlockup88']);
      expect(playlists.find((p) => p.id === 'WL')?.trackCount).toBe(19);
      expect(playlists.find((p) => p.id === 'LL')?.trackCount).toBeUndefined();
      expect(playlists.find((p) => p.id === 'PLmusic2026')?.trackCount).toBe(12);
      expect(playlists.find((p) => p.id === 'PLlockup88')?.trackCount).toBe(87);
      expect(playlists.find((p) => p.id === 'PLlockup88')?.coverUrl).toBe(
        'https://i.ytimg.com/vi/abc/hqdefault.jpg',
      );

      const tracks = await adapter.getPlaylistTracks(account, 'WL');
      expect(tracks).toHaveLength(2);
      expect(tracks[0]?.trackId).toBe('dQw4w9WgXcQ');
      expect(tracks[0]?.isOfficialChannel).toBe(true);
      expect(tracks[1]?.availability).toBe('UNAVAILABLE');
      expect(tracks[1]?.unavailableReason).toBe('DELETED_OR_PRIVATE');

      const searchResults = await adapter.searchTracks(account, {
        title: 'Sunny Day',
        artists: ['Jay Chou'],
        videoOptions: {
          contentMode: 'OFFICIAL_MV',
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
        },
      });
      expect(searchResults).toHaveLength(1);
      expect(searchResults[0]?.trackId).toBe('ytMV001');
      expect(searchResults[0]?.isOfficialChannel).toBe(true);

      await adapter.addTracks(account, 'WL', ['ytMV001']);
      await adapter.addTracks(account, 'LL', ['ytMV001']);
      await adapter.removeTracks(account, 'WL', ['dQw4w9WgXcQ']);
      const createdPl = await adapter.createPlaylist(account, { name: 'My MV List' });
      expect(createdPl.id).toBe('PLcreated999');
      expect(ytRequests.some((r) => r.url.startsWith('/browse/edit_playlist'))).toBe(true);
      expect(ytRequests.some((r) => r.url.startsWith('/like/like'))).toBe(true);
    });

    it('connects accounts, searches creators, persists videoOptions on rules, and saves video-creators settings via Fastify API', async () => {
      const server = await buildServer({
        dataDir: tmpDir,
        enableScheduler: false,
      });

      try {
        // 1. Connect Bilibili account
        const biliRes = await server.app.inject({
          method: 'POST',
          url: '/api/accounts/bilibili/connect',
          payload: {
            displayName: '我的 B站音乐库',
            mode: 'cookie',
            cookieOrCurl: 'SESSDATA=s1; bili_jct=csrf1; DedeUserID=42001',
          },
        });
        expect(biliRes.statusCode).toBe(201);
        const biliAcc = biliRes.json() as { id: string; platform: string; healthStatus: string };
        expect(biliAcc.platform).toBe('bilibili');
        expect(biliAcc.healthStatus).toBe('ACTIVE');

        // 2. Connect YouTube Main Site account
        const ytRes = await server.app.inject({
          method: 'POST',
          url: '/api/accounts/youtube/connect',
          payload: {
            displayName: '我的 YouTube 主站',
            mode: 'cookie',
            cookieOrCurl: 'SAPISID=mock_sapisid; SID=abc',
            region: 'US',
          },
        });
        expect(ytRes.statusCode).toBe(201);
        const ytAcc = ytRes.json() as { id: string; platform: string; healthStatus: string };
        expect(ytAcc.platform).toBe('youtube');
        expect(ytAcc.healthStatus).toBe('ACTIVE');

        // 3. Search Bilibili UP creators via API
        const creatorRes = await server.app.inject({
          method: 'GET',
          url: `/api/accounts/${biliAcc.id}/bilibili/search-creators?q=${encodeURIComponent('索尼音乐')}`,
        });
        expect(creatorRes.statusCode).toBe(200);
        const creators = creatorRes.json() as Array<{ mid: string; name: string }>;
        expect(creators[0]?.name).toBe('索尼音乐');

        // 4. Create a sync rule targeting Bilibili with videoOptions
        const ruleRes = await server.app.inject({
          method: 'POST',
          url: '/api/rules',
          payload: {
            name: 'YouTube -> Bilibili 稍后再看',
            sourceAccountId: ytAcc.id,
            sourcePlaylistId: 'WL',
            targetAccountId: biliAcc.id,
            targetPlaylistId: 'toview',
            syncMode: 'APPEND_ONLY',
            versionPolicy: 'PREFER_STUDIO',
            pollIntervalMinutes: 30,
            enabled: true,
            videoOptions: {
              contentMode: 'STUDIO_AUDIO',
              preferOfficialLabels: true,
              preferredCreators: [
                { id: '888001', name: '索尼音乐', platform: 'bilibili', isOfficial: true },
                { name: '音乐私藏馆', platform: 'bilibili', isOfficial: false },
              ],
              strictCreatorsOnly: false,
              preferSinglePart: true,
            },
          },
        });
        expect(ruleRes.statusCode).toBe(201);
        const createdRule = ruleRes.json() as { id: string; videoOptions?: VideoMatchOptions };
        expect(createdRule.videoOptions?.contentMode).toBe('STUDIO_AUDIO');
        expect(createdRule.videoOptions?.preferredCreators).toHaveLength(2);

        // 5. Verify GET /api/rules returns videoOptions
        const listRulesRes = await server.app.inject({ method: 'GET', url: '/api/rules' });
        expect(listRulesRes.statusCode).toBe(200);
        const listed = listRulesRes.json() as Array<{ id: string; videoOptions?: VideoMatchOptions }>;
        expect(listed.find((r) => r.id === createdRule.id)?.videoOptions?.preferredCreators?.[0]?.name).toBe(
          '索尼音乐',
        );

        // 6. Verify global preferred creators library settings endpoint
        const putCreatorsRes = await server.app.inject({
          method: 'PUT',
          url: '/api/settings/video-creators',
          payload: {
            creators: [{ name: 'JLRS-LeoFM', platform: 'bilibili', isOfficial: false }],
          },
        });
        expect(putCreatorsRes.statusCode).toBe(200);
        const getCreatorsRes = await server.app.inject({
          method: 'GET',
          url: '/api/settings/video-creators',
        });
        expect(getCreatorsRes.statusCode).toBe(200);
        const creatorsLib = getCreatorsRes.json() as {
          creators: Array<{ name: string }>;
          presets: {
            bilibili: Array<{ id?: string; name: string }>;
            youtube: Array<{ id?: string; name: string }>;
          };
        };
        expect(creatorsLib.creators[0]?.name).toBe('JLRS-LeoFM');
        expect(
          creatorsLib.presets.bilibili.some(
            (p) => p.name === '索尼音乐中国' && p.id === '486906719',
          ),
        ).toBe(true);
        expect(creatorsLib.presets.bilibili.every((p) => /^\d+$/.test(p.id ?? ''))).toBe(true);
        expect(creatorsLib.presets.youtube.some((p) => p.name === 'THE FIRST TAKE')).toBe(true);
        expect(creatorsLib.presets.youtube.every((p) => /^UC[A-Za-z0-9_-]+$/.test(p.id ?? ''))).toBe(
          true,
        );

        // 7. Verify Video Library endpoints (items + linked tracks + search candidates + safe replace)
        const now = Date.now();
        server.ctx.sqlite
          .prepare(
            `INSERT OR REPLACE INTO track_catalog_cache (cache_key, platform, track_id, title, artists_json, album, version_type, classifier_source, version_confidence, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'qqmusic:qq-qt-1',
            'qqmusic',
            'qq-qt-1',
            '晴天',
            JSON.stringify(['周杰伦']),
            '叶惠美',
            'STUDIO',
            'RULE',
            0.95,
            now,
          );
        server.ctx.sqlite
          .prepare(
            `INSERT INTO sync_track_mappings (id, rule_id, source_track_key, target_track_key, direction, status, match_score, match_reason, retry_count, last_synced_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'map-vid-1',
            createdRule.id,
            'qqmusic:qq-qt-1',
            'bilibili:BV1SONY001',
            'FORWARD',
            'SYNCED',
            0.98,
            '官方音源命中',
            0,
            now,
          );

        const countFavListHits = () =>
          biliRequests.filter((r) => r.url.startsWith('/x/v3/fav/resource/list')).length;
        const hitsBefore = countFavListHits();

        const vidLibRes = await server.app.inject({
          method: 'GET',
          url: `/api/video-library/items?accountId=${biliAcc.id}&playlistId=99001&playlistName=${encodeURIComponent('华语精选收藏夹')}`,
        });
        expect(vidLibRes.statusCode).toBe(200);
        expect(countFavListHits()).toBe(hitsBefore + 1);

        // Repeat GET within TTL should hit the server-side playlist video cache without re-fetching upstream
        const vidLibCachedRes = await server.app.inject({
          method: 'GET',
          url: `/api/video-library/items?accountId=${biliAcc.id}&playlistId=99001&playlistName=${encodeURIComponent('华语精选收藏夹')}`,
        });
        expect(vidLibCachedRes.statusCode).toBe(200);
        expect(countFavListHits()).toBe(hitsBefore + 1);

        // Passing refresh=true bypasses the server-side cache and fetches upstream again
        const vidLibRefreshRes = await server.app.inject({
          method: 'GET',
          url: `/api/video-library/items?accountId=${biliAcc.id}&playlistId=99001&playlistName=${encodeURIComponent('华语精选收藏夹')}&refresh=true`,
        });
        expect(vidLibRefreshRes.statusCode).toBe(200);
        expect(countFavListHits()).toBe(hitsBefore + 2);

        const vidLib = vidLibRes.json() as {
          total: number;
          linkedCount: number;
          deadCount: number;
          items: Array<{
            video: { trackId: string };
            suggestedSearchQuery: string;
            linkedTracks: Array<{ platform: string; title: string }>;
          }>;
        };
        expect(vidLib.total).toBe(2);
        expect(vidLib.linkedCount).toBe(1);
        expect(vidLib.deadCount).toBe(1);
        expect(vidLib.items[0]?.linkedTracks[0]?.title).toBe('晴天');
        expect(vidLib.items[0]?.suggestedSearchQuery).toBe('晴天 周杰伦');

        const candSearchRes = await server.app.inject({
          method: 'POST',
          url: '/api/video-library/search-candidates',
          payload: {
            accountId: biliAcc.id,
            query: '晴天 周杰伦',
            contentMode: 'STUDIO_AUDIO',
          },
        });
        expect(candSearchRes.statusCode).toBe(200);
        const cands = candSearchRes.json() as Array<{ trackId: string }>;
        expect(cands.length).toBeGreaterThan(0);

        const replaceRes = await server.app.inject({
          method: 'POST',
          url: '/api/video-library/replace',
          payload: {
            accountId: biliAcc.id,
            playlistId: '99001',
            oldTrackId: 'BV1SONY001',
            newTrack: {
              platform: 'bilibili',
              trackId: 'BV1NEW999',
              title: '【4K60帧】周杰伦 - 晴天 官方MV',
              artists: ['索尼音乐中国'],
              channelName: '索尼音乐中国',
              isOfficialChannel: true,
            },
            removeOld: true,
          },
        });
        expect(replaceRes.statusCode).toBe(200);
        const replaceData = replaceRes.json() as {
          ok: boolean;
          updatedMappingsCount: number;
          removedOld: boolean;
        };
        expect(replaceData.ok).toBe(true);
        expect(replaceData.updatedMappingsCount).toBe(1);

        // Replace invalidates the playlist cache, so the next GET re-fetches upstream
        const vidLibPostReplaceRes = await server.app.inject({
          method: 'GET',
          url: `/api/video-library/items?accountId=${biliAcc.id}&playlistId=99001`,
        });
        expect(vidLibPostReplaceRes.statusCode).toBe(200);
        expect(countFavListHits()).toBe(hitsBefore + 3);

        // Mapping now points to the replacement video BV1NEW999
        const updatedMap = server.ctx.sqlite
          .prepare('SELECT target_track_key FROM sync_track_mappings WHERE id = ?')
          .get('map-vid-1') as { target_track_key: string };
        expect(updatedMap.target_track_key).toBe('bilibili:BV1NEW999');
      } finally {
        await server.app.close();
        server.ctx.sqlite.close();
      }
    });

    it('isolates write 412 cooldown from read browsing and caches repeated video searches', async () => {
      const prevBase = process.env.BILIBILI_API_BASE;
      let searchHits = 0;
      const isolatedServer = http.createServer(async (req, res) => {
        const urlStr = req.url ?? '/';
        res.setHeader('Content-Type', 'application/json');
        if (urlStr.startsWith('/x/web-interface/nav')) {
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                isLogin: true,
                uname: 'ReadTester',
                mid: 55001,
                wbi_img: {
                  img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                  sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
                },
              },
            }),
          );
          return;
        }
        if (urlStr.startsWith('/x/frontend/finger/spi')) {
          res.end(JSON.stringify({ code: 0, data: { b_3: 'B3TEST', b_4: 'B4TEST' } }));
          return;
        }
        if (urlStr.startsWith('/x/v2/history/toview/web')) {
          res.end(JSON.stringify({ code: 0, data: { count: 1, list: [] } }));
          return;
        }
        if (urlStr.startsWith('/x/v3/fav/folder/created/list-all')) {
          res.end(
            JSON.stringify({
              code: 0,
              data: { count: 1, list: [{ id: 88001, fid: 880, mid: 55001, attr: 0, title: 'Music', media_count: 1 }] },
            }),
          );
          return;
        }
        if (urlStr.startsWith('/x/web-interface/view')) {
          res.end(JSON.stringify({ code: 0, data: { aid: 3001, bvid: 'BV1CACHE01' } }));
          return;
        }
        if (urlStr.startsWith('/x/v3/fav/resource/deal')) {
          res.statusCode = 412;
          res.end(JSON.stringify({ code: -412, message: 'precondition failed' }));
          return;
        }
        if (urlStr.startsWith('/x/web-interface/wbi/search/type')) {
          searchHits += 1;
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                result: [
                  {
                    aid: 3001,
                    bvid: 'BV1CACHE01',
                    title: '周杰伦 - 稻香 官方音源',
                    author: '杰威尔音乐',
                    mid: 1745584728,
                    duration: '3:43',
                  },
                ],
              },
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ code: -404 }));
      });

      await new Promise<void>((resolve) => isolatedServer.listen(0, '127.0.0.1', resolve));
      const addr = isolatedServer.address() as AddressInfo;
      process.env.BILIBILI_API_BASE = `http://127.0.0.1:${addr.port}`;

      try {
        const adapter = new BilibiliAdapter();
        const account: AccountContext<BilibiliCredentials> = {
          id: 'bili-iso-1',
          platform: 'bilibili',
          displayName: 'Bili Iso',
          storefront: null,
          authMode: 'cookie',
          credentials: {
            mode: 'cookie',
            cookie: 'SESSDATA=s1; bili_jct=csrf1; DedeUserID=55001',
            uid: '55001',
          },
        };

        // 1) Write triggers HTTP 412 -> write channel enters progressive 35s cooldown
        await expect(adapter.addTracks(account, '88001', ['BV1CACHE01'])).rejects.toThrow(
          RateLimitError,
        );
        expect(adapter.getChannelCooldownRemainingSec(account.id, 'write')).toBeGreaterThan(0);
        expect(adapter.getChannelCooldownRemainingSec(account.id, 'search')).toBe(0);

        // 2) Read endpoints MUST remain completely unblocked during write cooldown
        const pls = await adapter.listUserPlaylists(account);
        expect(pls.map((p) => p.id)).toEqual(['toview', '88001']);

        // 3) Repeated search hits in-memory cache with 0 additional HTTP requests
        const firstHits = await adapter.searchTracks(account, {
          title: '稻香',
          artists: ['周杰伦'],
          limit: 10,
        });
        expect(firstHits.length).toBeGreaterThan(0);
        const hitsAfterFirst = searchHits;
        const secondHits = await adapter.searchTracks(account, {
          title: '稻香',
          artists: ['周杰伦'],
          limit: 10,
        });
        expect(secondHits.length).toBeGreaterThan(0);
        expect(searchHits).toBe(hitsAfterFirst);
      } finally {
        await new Promise<void>((resolve) => isolatedServer.close(() => resolve()));
        if (prevBase === undefined) delete process.env.BILIBILI_API_BASE;
        else process.env.BILIBILI_API_BASE = prevBase;
      }
    });

    it('gracefully cools down and auto-resumes video sync on transient Bilibili write RateLimitError', async () => {
      const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-bili-backoff-'));
      let addAttempts = 0;
      const addedIds: string[] = [];

      const mockSource: MusicPlatformAdapter<PlatformCredentials> = {
        platform: 'qqmusic',
        checkAuthHealth: async () => ({ status: 'ACTIVE', message: 'ok' }),
        listUserPlaylists: async () => [
          { id: 'qq-fav', name: 'QQ Fav', trackCount: 2, isPublic: true, editable: false },
        ],
        getPlaylistFingerprint: async () => 'fp-qq-1',
        getPlaylistTracks: async () => [
          { platform: 'qqmusic', trackId: 'q1', title: '晴天', artists: ['周杰伦'], durationMs: 269_000 },
          { platform: 'qqmusic', trackId: 'q2', title: '稻香', artists: ['周杰伦'], durationMs: 223_000 },
        ],
        searchByIsrc: async () => new Map(),
        searchTracks: async () => [],
        addTracks: async () => {},
      };

      const mockBili: MusicPlatformAdapter<PlatformCredentials> = {
        platform: 'bilibili',
        checkAuthHealth: async () => ({ status: 'ACTIVE', message: 'ok' }),
        listUserPlaylists: async () => [
          { id: '99001', name: 'Bili Fav', trackCount: 0, isPublic: false, editable: true },
        ],
        getPlaylistFingerprint: async () => 'fp-bili-0',
        getPlaylistTracks: async () => [],
        searchByIsrc: async () => new Map(),
        searchTracks: async (_acc, q) => [
          {
            platform: 'bilibili',
            trackId: q.title === '晴天' ? 'BV1QT001' : 'BV1DX002',
            title: `【官方音源】周杰伦 - ${q.title}`,
            artists: ['杰威尔音乐'],
            durationMs: q.title === '晴天' ? 269_000 : 223_000,
            channelName: '杰威尔音乐',
            isOfficialChannel: true,
          },
        ],
        addTracks: async (_acc, _pid, ids) => {
          addAttempts += 1;
          // Simulate a single transient 412 on the very first write attempt
          if (addAttempts === 1) {
            throw new RateLimitError('bilibili', 5, 'Bilibili 写入触发限流 (HTTP 412)');
          }
          addedIds.push(...ids);
        },
      };

      const server = await buildServer({
        dataDir: testDir,
        logger: false,
        adapters: new AdapterRegistry({
          qqmusic: mockSource,
          bilibili: mockBili,
        }),
      });

      try {
        const qqRes = await server.app.inject({
          method: 'POST',
          url: '/api/accounts/qqmusic',
          payload: { displayName: 'QQ Test', mode: 'public_only' },
        });
        expect(qqRes.statusCode).toBe(201);
        const qqAcc = qqRes.json() as { id: string };

        const biliRes = await server.app.inject({
          method: 'POST',
          url: '/api/accounts/bilibili/connect',
          payload: {
            displayName: 'Bili Test',
            mode: 'cookie',
            cookie: 'SESSDATA=s; bili_jct=c; DedeUserID=1',
          },
        });
        expect(biliRes.statusCode).toBe(201);
        const biliAcc = biliRes.json() as { id: string };

        const ruleRes = await server.app.inject({
          method: 'POST',
          url: '/api/rules',
          payload: {
            name: 'QQ to Bili Auto-Resume',
            sourceAccountId: qqAcc.id,
            sourcePlaylistId: 'qq-fav',
            sourcePlaylistName: 'QQ Fav',
            targetAccountId: biliAcc.id,
            targetPlaylistId: '99001',
            targetPlaylistName: 'Bili Fav',
            versionPolicy: 'PREFER_STUDIO',
          },
        });
        expect(ruleRes.statusCode).toBe(201);
        const rule = ruleRes.json() as { id: string };

        const run = await server.syncService.runSyncRule(rule.id);
        expect(run.status).toBe('SUCCESS');
        expect(run.addedCount).toBe(2);
        expect(addAttempts).toBe(3); // 1 transient 412 + 2 successful atomic single-track writes
        expect(addedIds).toEqual(['BV1QT001', 'BV1DX002']);
      } finally {
        await server.app.close();
        server.ctx.sqlite.close();
        fs.rmSync(testDir, { recursive: true, force: true });
      }
    });

    it('detects Bilibili silent v_voucher soft-WAF as RateLimitError and never caches empty search results', async () => {
      const prevBase = process.env.BILIBILI_API_BASE;
      let searchCalls = 0;
      const wafServer = http.createServer((req, res) => {
        const urlStr = req.url ?? '/';
        res.setHeader('Content-Type', 'application/json');
        if (urlStr.startsWith('/x/web-interface/nav')) {
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                isLogin: true,
                uname: 'WafTester',
                mid: 66001,
                wbi_img: {
                  img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                  sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
                },
              },
            }),
          );
          return;
        }
        if (urlStr.startsWith('/x/frontend/finger/spi')) {
          res.end(JSON.stringify({ code: 0, data: { b_3: 'B3WAF', b_4: 'B4WAF' } }));
          return;
        }
        if (urlStr.startsWith('/x/web-interface/wbi/search/type')) {
          searchCalls += 1;
          // First call returns HTTP 200 code 0 with v_voucher silent WAF challenge
          if (searchCalls === 1) {
            res.end(JSON.stringify({ code: 0, data: { v_voucher: 'voucher_abc123' } }));
            return;
          }
          // Second call returns empty result (must NOT be cached!)
          if (searchCalls <= 3) {
            res.end(JSON.stringify({ code: 0, data: { numResults: 0, result: [] } }));
            return;
          }
          // Subsequent call returns real results
          res.end(
            JSON.stringify({
              code: 0,
              data: {
                numResults: 1,
                result: [
                  {
                    aid: 4001,
                    bvid: 'BV1LATER01',
                    title: '刘若英 - 后来 官方MV',
                    author: '滚石唱片ROCKRECORDS',
                    mid: 511613155,
                    duration: '5:41',
                  },
                ],
              },
            }),
          );
          return;
        }
        res.statusCode = 404;
        res.end(JSON.stringify({ code: -404 }));
      });

      await new Promise<void>((resolve) => wafServer.listen(0, '127.0.0.1', resolve));
      const addr = wafServer.address() as AddressInfo;
      process.env.BILIBILI_API_BASE = `http://127.0.0.1:${addr.port}`;

      try {
        const adapter = new BilibiliAdapter();
        const account1: AccountContext<BilibiliCredentials> = {
          id: 'bili-waf-1',
          platform: 'bilibili',
          displayName: 'Bili WAF 1',
          storefront: null,
          authMode: 'cookie',
          credentials: {
            mode: 'cookie',
            cookie: 'SESSDATA=s1; bili_jct=csrf1; DedeUserID=66001',
            uid: '66001',
          },
        };
        const account2: AccountContext<BilibiliCredentials> = {
          ...account1,
          id: 'bili-waf-2',
        };

        // 1) v_voucher triggers RateLimitError and activates search channel cooldown
        await expect(
          adapter.searchTracks(account1, { title: '后来', artists: ['刘若英'], limit: 10 }),
        ).rejects.toThrow(RateLimitError);
        expect(adapter.getChannelCooldownRemainingSec(account1.id, 'search')).toBeGreaterThan(0);

        // 2) Empty result on another account is NOT cached, so retrying fetches real results immediately
        const emptyFirst = await adapter.searchTracks(account2, {
          title: '后来',
          artists: ['刘若英'],
          limit: 10,
        });
        expect(emptyFirst).toEqual([]);

        const recovered = await adapter.searchTracks(account2, {
          title: '后来',
          artists: ['刘若英'],
          limit: 10,
        });
        expect(recovered.length).toBe(1);
        expect(recovered[0]?.trackId).toBe('BV1LATER01');
      } finally {
        await new Promise<void>((resolve) => wafServer.close(() => resolve()));
        if (prevBase === undefined) delete process.env.BILIBILI_API_BASE;
        else process.env.BILIBILI_API_BASE = prevBase;
      }
    });

    it('trips empty-search circuit breaker after 4 consecutive silent-empty video searches, rolls back bogus NOT_FOUND rows, cools down, and retries cleanly', async () => {
      const testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-bili-empty-cb-'));
      let searchRound = 0;
      const addedIds: string[] = [];

      const sourceTracks = [
        { platform: 'qqmusic' as const, trackId: 'q1', title: '后来', artists: ['刘若英'], durationMs: 341_000 },
        { platform: 'qqmusic' as const, trackId: 'q2', title: '西界', artists: ['林俊杰'], durationMs: 280_000 },
        { platform: 'qqmusic' as const, trackId: 'q3', title: '雨天', artists: ['孙燕姿'], durationMs: 245_000 },
        { platform: 'qqmusic' as const, trackId: 'q4', title: '晴天', artists: ['周杰伦'], durationMs: 269_000 },
      ];

      const mockSource: MusicPlatformAdapter<PlatformCredentials> = {
        platform: 'qqmusic',
        checkAuthHealth: async () => ({ status: 'ACTIVE', message: 'ok' }),
        listUserPlaylists: async () => [
          { id: 'qq-fav', name: 'QQ Fav', trackCount: 4, isPublic: true, editable: false },
        ],
        getPlaylistFingerprint: async () => 'fp-qq-cb',
        getPlaylistTracks: async () => sourceTracks,
        searchByIsrc: async () => new Map(),
        searchTracks: async () => [],
        addTracks: async () => {},
      };

      const mockBili: MusicPlatformAdapter<PlatformCredentials> = {
        platform: 'bilibili',
        checkAuthHealth: async () => ({ status: 'ACTIVE', message: 'ok' }),
        listUserPlaylists: async () => [
          { id: '99001', name: 'Bili Fav', trackCount: 0, isPublic: false, editable: true },
        ],
        getPlaylistFingerprint: async () => 'fp-bili-cb',
        getPlaylistTracks: async () => [],
        searchByIsrc: async () => new Map(),
        searchTracks: async (_acc, q) => {
          searchRound += 1;
          // Each track performs at most 2 calls (pass1 + title-only fallback) -> first 4 tracks = 8 empty calls
          if (searchRound <= 8) {
            return [];
          }
          const matched = sourceTracks.find((t) => q.title.includes(t.title));
          if (!matched) return [];
          return [
            {
              platform: 'bilibili',
              trackId: `BV1OK${matched.trackId}`,
              title: `【官方音源】${matched.artists[0]} - ${matched.title}`,
              artists: ['索尼音乐中国'],
              durationMs: matched.durationMs,
              channelName: '索尼音乐中国',
              isOfficialChannel: true,
            },
          ];
        },
        addTracks: async (_acc, _pid, ids) => {
          addedIds.push(...ids);
        },
      };

      const server = await buildServer({
        dataDir: testDir,
        logger: false,
        adapters: new AdapterRegistry({
          qqmusic: mockSource,
          bilibili: mockBili,
        }),
      });

      try {
        const qqRes = await server.app.inject({
          method: 'POST',
          url: '/api/accounts/qqmusic',
          payload: { displayName: 'QQ CB', mode: 'public_only' },
        });
        const qqAcc = qqRes.json() as { id: string };

        const biliRes = await server.app.inject({
          method: 'POST',
          url: '/api/accounts/bilibili/connect',
          payload: {
            displayName: 'Bili CB',
            mode: 'cookie',
            cookie: 'SESSDATA=s; bili_jct=c; DedeUserID=2',
          },
        });
        const biliAcc = biliRes.json() as { id: string };

        const ruleRes = await server.app.inject({
          method: 'POST',
          url: '/api/rules',
          payload: {
            name: 'QQ to Bili Silent WAF Circuit Breaker',
            sourceAccountId: qqAcc.id,
            sourcePlaylistId: 'qq-fav',
            sourcePlaylistName: 'QQ Fav',
            targetAccountId: biliAcc.id,
            targetPlaylistId: '99001',
            targetPlaylistName: 'Bili Fav',
            versionPolicy: 'PREFER_STUDIO',
          },
        });
        const rule = ruleRes.json() as { id: string };

        const run = await server.syncService.runSyncRule(rule.id);
        expect(run.status).toBe('SUCCESS');
        expect(run.addedCount).toBe(4);
        expect(run.notFoundCount).toBe(0);
        expect(addedIds).toEqual(['BV1OKq1', 'BV1OKq2', 'BV1OKq3', 'BV1OKq4']);

        const notFoundRows = server.ctx.sqlite
          .prepare(`SELECT COUNT(*) AS cnt FROM sync_track_mappings WHERE rule_id = ? AND status = 'NOT_FOUND'`)
          .get(rule.id) as { cnt: number };
        expect(notFoundRows.cnt).toBe(0);
      } finally {
        await server.app.close();
        server.ctx.sqlite.close();
        fs.rmSync(testDir, { recursive: true, force: true });
      }
    });

    it('prioritizes original artist official MV channel over fan clickbait live clips and cover-zone uploads', async () => {
      const sourceTrack: CanonicalTrack = {
        platform: 'qqmusic',
        trackId: 'qq-wushu',
        title: '无数',
        artists: ['薛之谦'],
        album: '无数',
        durationMs: 330_000,
      };

      const fanClickbaitClip: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1FANLIVE01',
        title: '这才是薛之谦《无数》的真正现场水平!',
        artists: ['呜呼墨魂卿复活矣'],
        channelName: '呜呼墨魂卿复活矣',
        durationMs: 335_000,
        videoViewCount: 18_000,
        videoTags: ['薛之谦', '现场', '演唱会'],
        videoZone: '音乐现场',
        videoWidth: 1920,
        videoHeight: 1080,
        videoHasHd: true,
      };

      const coverZoneUpload: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1COVER01',
        title: '薛之谦 - 无数',
        artists: ['某翻唱博主'],
        channelName: '某翻唱博主',
        durationMs: 331_000,
        videoViewCount: 45_000,
        videoTags: ['翻唱', '无数'],
        videoZone: '翻唱',
        videoWidth: 1920,
        videoHeight: 1080,
        videoHasHd: true,
      };

      const artistOfficialMv: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1XUEOFFMV1',
        title: '薛之谦《无数》官方MV',
        artists: ['薛之谦'],
        channelName: '薛之谦',
        durationMs: 355_000, // +25s MV intro/outro credits
        videoViewCount: 2_800_000,
        videoTags: ['MV', '官方MV', '薛之谦', '无数'],
        videoZone: 'MV',
        videoWidth: 1920,
        videoHeight: 1080,
        videoHasHd: true,
      };

      const fakeAdapter = {
        platform: 'bilibili',
        searchByIsrc: async () => new Map(),
        searchTracks: async () => [fanClickbaitClip, coverZoneUpload, artistOfficialMv],
      } as unknown as MusicPlatformAdapter<PlatformCredentials>;

      const targetAccount: AccountContext<PlatformCredentials> = {
        id: 'bili-artist-pref',
        platform: 'bilibili',
        displayName: 'Bili',
        storefront: null,
        authMode: 'cookie',
        credentials: { mode: 'cookie', cookie: 'SESSDATA=s; bili_jct=c' },
      };

      const outcome = await matchTrackAcrossPlatforms({
        sourceTrack,
        targetAdapter: fakeAdapter,
        targetAccount,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
          minQuality: 'HD_720P',
        },
      });

      expect(outcome.status).toBe('SYNCED');
      expect(outcome.selectedCandidate?.track.trackId).toBe('BV1XUEOFFMV1');
      expect(outcome.reason).toContain('歌手本人官方号');
      expect(outcome.reason).toContain('高播优质源');

      // Even if only the fan clickbait live clip is returned, it MUST be classified as LIVE (not STUDIO) and heavily demoted
      const fanOnlyOutcome = await matchTrackAcrossPlatforms({
        sourceTrack,
        targetAdapter: {
          platform: 'bilibili',
          searchByIsrc: async () => new Map(),
          searchTracks: async () => [fanClickbaitClip],
        } as unknown as MusicPlatformAdapter<PlatformCredentials>,
        targetAccount,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
          minQuality: 'HD_720P',
        },
      });
      expect(fanOnlyOutcome.candidates[0]?.versionType).toBe('LIVE');
      expect(fanOnlyOutcome.status).not.toBe('SYNCED');
      expect(fanOnlyOutcome.candidates[0]?.score ?? 1).toBeLessThan(0.65);
    });

    it('uses view count and video resolution as quality tie-breakers among non-official studio uploads', async () => {
      const sourceTrack: CanonicalTrack = {
        platform: 'qqmusic',
        trackId: 'qq-rain',
        title: '雨天',
        artists: ['孙燕姿'],
        durationMs: 245_000,
      };

      const lowView720p: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1LOW720',
        title: '孙燕姿 - 雨天',
        artists: ['路人搬运A'],
        channelName: '路人搬运A',
        durationMs: 245_000,
        videoViewCount: 320,
        videoWidth: 1280,
        videoHeight: 720,
        videoHasHd: false,
      };

      const highView4k: CanonicalTrack = {
        platform: 'bilibili',
        trackId: 'BV1HIGH4K',
        title: '孙燕姿 - 雨天',
        artists: ['音乐分享B'],
        channelName: '音乐分享B',
        durationMs: 245_000,
        videoViewCount: 680_000,
        videoWidth: 3840,
        videoHeight: 2160,
        videoHasHd: true,
      };

      const fakeAdapter = {
        platform: 'bilibili',
        searchByIsrc: async () => new Map(),
        searchTracks: async () => [lowView720p, highView4k],
      } as unknown as MusicPlatformAdapter<PlatformCredentials>;

      const targetAccount: AccountContext<PlatformCredentials> = {
        id: 'bili-views-pref',
        platform: 'bilibili',
        displayName: 'Bili',
        storefront: null,
        authMode: 'cookie',
        credentials: { mode: 'cookie', cookie: 'SESSDATA=s; bili_jct=c' },
      };

      const outcome = await matchTrackAcrossPlatforms({
        sourceTrack,
        targetAdapter: fakeAdapter,
        targetAccount,
        policy: 'PREFER_STUDIO',
        aiSettings: { mode: 'disabled', baseUrl: '', model: '' },
        videoOptions: {
          contentMode: 'STUDIO_AUDIO',
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
          minQuality: 'HD_720P',
        },
      });

      expect(outcome.status).toBe('SYNCED');
      expect(outcome.selectedCandidate?.track.trackId).toBe('BV1HIGH4K');
      expect(outcome.reason).toContain('高播优质源');
    });
  });
});
