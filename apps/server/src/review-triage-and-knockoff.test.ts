import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  AiSettings,
  CanonicalTrack,
  InsightsOverviewDto,
  Platform,
  PlaylistSummary,
  ReviewAiTriageResultDto,
  ReviewListResponseDto,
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
  detectCjkTokenKnockoff,
  findBlockedCoverArtist,
  stripBenignArtistDecorations,
} from './core/artist-guard.js';
import {
  areTitlesMutuallyExclusive,
  artistSimilarity,
  detectArtistKnockoffPair,
  evaluatePreSyncSanityGuard,
  findMissingDuetArtists,
  matchTrackAcrossPlatforms,
  normalizeChineseNumeralsToArabic,
  scoreCandidates,
  titleSimilarity,
} from './core/matcher.js';
import {
  classifyTrackByRules,
  isMedleyOrMixtapeCandidate,
  isUnwantedSpamCandidate,
} from './core/classifier/rules.js';
import { classifyReviewBucket } from './core/review-triage.js';
import { encryptJson } from './db/crypto.js';
import {
  deadTrackFindings,
  libraryTrackAnnotations,
  platformAccounts,
  reviewQueue,
  syncRules,
  syncTrackMappings,
  trackCatalogCache,
} from './db/index.js';

function makeTrack(
  partial: Partial<CanonicalTrack> & Pick<CanonicalTrack, 'platform' | 'trackId' | 'title' | 'artists'>,
): CanonicalTrack {
  return {
    versionType: 'STUDIO',
    versionConfidence: 0.9,
    durationMs: 240_000,
    ...partial,
  };
}

class MemoryAdapter implements MusicPlatformAdapter {
  readonly platform: Platform;
  readonly playlists: PlaylistSummary[];
  readonly playlistTracks: Map<string, CanonicalTrack[]>;
  readonly searchCatalog: CanonicalTrack[];
  readonly addedIds: string[] = [];

  constructor(
    platform: Platform,
    playlists: PlaylistSummary[],
    playlistTracks: Record<string, CanonicalTrack[]>,
    searchCatalog: CanonicalTrack[],
  ) {
    this.platform = platform;
    this.playlists = playlists;
    this.playlistTracks = new Map(Object.entries(playlistTracks));
    this.searchCatalog = searchCatalog;
  }

  async checkAuthHealth(): Promise<{ status: 'ACTIVE' | 'EXPIRED'; message: string }> {
    return { status: 'ACTIVE', message: 'mock ok' };
  }

  async listUserPlaylists(): Promise<PlaylistSummary[]> {
    return this.playlists;
  }

  async getPlaylistFingerprint(_ctx: AccountContext, playlistId: string): Promise<string> {
    const list = this.playlistTracks.get(playlistId) ?? [];
    return `${playlistId}:${list.map((t) => t.trackId).join(',')}`;
  }

  async getPlaylistTracks(_ctx: AccountContext, playlistId: string): Promise<CanonicalTrack[]> {
    return [...(this.playlistTracks.get(playlistId) ?? [])];
  }

  async searchByIsrc(): Promise<Map<string, CanonicalTrack[]>> {
    return new Map();
  }

  async searchTracks(_ctx: AccountContext, query: SearchQuery): Promise<CanonicalTrack[]> {
    const q = (query.title || '').toLowerCase();
    return this.searchCatalog.filter(
      (t) =>
        t.title.toLowerCase().includes(q) ||
        q.includes(t.title.toLowerCase()) ||
        t.artists.some((a) => query.artists.some((qa) => a.toLowerCase().includes(qa.toLowerCase()))),
    );
  }

  async addTracks(_ctx: AccountContext, playlistId: string, trackIds: string[]): Promise<void> {
    this.addedIds.push(...trackIds);
    const list = this.playlistTracks.get(playlistId) ?? [];
    for (const id of trackIds) {
      const found = this.searchCatalog.find((t) => t.trackId === id);
      if (found && !list.some((t) => t.trackId === id)) {
        list.push(found);
      }
    }
    this.playlistTracks.set(playlistId, list);
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe('Anti-Knockoff Artist Guard & Full-Metadata Matching', () => {
  const NO_AI: AiSettings = {
    mode: 'disabled',
    baseUrl: '',
    model: '',
  };

  it('flags homophone, extra/missing char, and lookalike CJK cover artists', () => {
    expect(detectCjkTokenKnockoff('姜姜', '蒋蒋').kind).toBe('HOMOPHONE');
    expect(detectCjkTokenKnockoff('陈奕迅', '陈一迅').kind).toBe('HOMOPHONE');
    expect(detectCjkTokenKnockoff('周杰伦', '周杰轮').kind).toBe('HOMOPHONE');
    expect(detectCjkTokenKnockoff('王菲', '王菲菲').kind).toBe('EXTRA_OR_MISSING_CHAR');
    expect(detectCjkTokenKnockoff('林俊杰', '小林俊杰').kind).toBe('EXTRA_OR_MISSING_CHAR');
    expect(detectCjkTokenKnockoff('陈雪凝', '陈雪').kind).toBe('EXTRA_OR_MISSING_CHAR');
    expect(detectCjkTokenKnockoff('毛不易', '毛不二').kind).toBe('LOOKALIKE_CHAR');
  });

  it('does NOT falsely flag legitimate traditional/simplified, benign studio prefixes, or aliases', () => {
    expect(stripBenignArtistDecorations('摩登兄弟刘宇宁')).toBe('刘宇宁');
    expect(detectArtistKnockoffPair(['周杰伦'], ['周杰倫']).isKnockoff).toBe(false);
    expect(detectArtistKnockoffPair(['摩登兄弟刘宇宁'], ['刘宇宁']).isKnockoff).toBe(false);
    expect(detectArtistKnockoffPair(['陈势安'], ['Andrew Tan']).isKnockoff).toBe(false);
    expect(detectArtistKnockoffPair(['阿涵'], ['周思涵']).isKnockoff).toBe(false);
    expect(detectArtistKnockoffPair(['陈奕迅'], ['陈奕迅']).isKnockoff).toBe(false);
  });

  it('heavily penalizes knockoff artist similarity and blocks auto-sync in sanity guard', () => {
    expect(artistSimilarity(['姜姜'], ['蒋蒋'])).toBeLessThan(0.2);
    expect(artistSimilarity(['王菲'], ['王菲菲'])).toBeLessThan(0.2);
    expect(artistSimilarity(['林俊杰'], ['小林俊杰'])).toBeLessThan(0.2);

    const src = makeTrack({
      platform: 'qqmusic',
      trackId: 'q1',
      title: '红豆',
      artists: ['王菲'],
      album: '唱游',
      releaseDate: '1998-10-02',
    });
    const knockoff = makeTrack({
      platform: 'netease',
      trackId: 'n1',
      title: '红豆',
      artists: ['王菲菲'],
      album: '红豆',
    });
    const guardReason = evaluatePreSyncSanityGuard({
      sourceTrack: src,
      sourceVersion: 'STUDIO',
      candidate: {
        track: knockoff,
        score: 0.78,
        versionType: 'STUDIO',
        classifierSource: 'RULE',
        reason: 'test',
      },
      isrcMatched: false,
      dynamicAliases: [],
      targetIsVideo: false,
    });
    expect(guardReason).toBeTruthy();
    expect(guardReason).toContain('山寨');

    // Blocked artist blacklist also works
    const blockedSet = new Set(['翻唱大王']);
    expect(findBlockedCoverArtist(['翻唱大王'], blockedSet)).toBe('翻唱大王');
    const blacklistedCand = makeTrack({
      platform: 'netease',
      trackId: 'n2',
      title: '红豆',
      artists: ['翻唱大王'],
    });
    const guardReason2 = evaluatePreSyncSanityGuard({
      sourceTrack: src,
      sourceVersion: 'STUDIO',
      candidate: {
        track: blacklistedCand,
        score: 0.9,
        versionType: 'STUDIO',
        classifierSource: 'RULE',
        reason: 'test',
      },
      isrcMatched: false,
      dynamicAliases: [],
      blockedArtists: blockedSet,
      targetIsVideo: false,
    });
    expect(guardReason2).toBeTruthy();
    expect(guardReason2).toContain('拉黑');
  });

  it('uses album and release year bonus to prefer the official original release', () => {
    const src = makeTrack({
      platform: 'qqmusic',
      trackId: 'src-1',
      title: '七里香',
      artists: ['周杰伦'],
      album: '七里香',
      releaseDate: '2004-08-03',
      durationMs: 299_000,
    });
    const wrongCover = makeTrack({
      platform: 'spotify',
      trackId: 'sp-cover',
      title: '七里香',
      artists: ['周杰轮'],
      album: '精选合辑',
      releaseDate: '2022-01-01',
      durationMs: 298_000,
    });
    const official = makeTrack({
      platform: 'spotify',
      trackId: 'sp-real',
      title: '七里香',
      artists: ['周杰伦'],
      album: '七里香',
      releaseDate: '2004-08-03',
      durationMs: 299_500,
    });

    const scored = scoreCandidates({
      rawCandidates: [wrongCover, official],
      sourceTrack: src,
      desiredVersion: 'STUDIO',
      effectivePriorities: ['STUDIO', 'LIVE'],
      needsCrossVersion: false,
      usedIsrcExactHit: false,
      dynamicAliases: [],
      llmEnabled: false,
    });
    expect(scored[0]?.track.trackId).toBe('sp-real');
    expect(scored[0]?.reason).toContain('专辑吻合');
    expect(scored[0]!.score).toBeGreaterThan(scored[1]!.score + 0.25);
  });

  it('supports coexisting ranked versionPriorities and strictVersionOnly', async () => {
    const src = makeTrack({
      platform: 'qqmusic',
      trackId: 's-live-fallback',
      title: '富士山下',
      artists: ['陈奕迅'],
      album: 'What’s Going On...?',
      durationMs: 259_000,
      versionType: 'STUDIO',
    });
    const liveOnly = makeTrack({
      platform: 'netease',
      trackId: 'n-live',
      title: '富士山下 (Live)',
      artists: ['陈奕迅'],
      durationMs: 263_000,
      versionType: 'LIVE',
    });

    const mockAdapter = new MemoryAdapter('netease', [], {}, [liveOnly]);
    const mockAccount: AccountContext<PlatformCredentials> = {
      id: 'acc-ne-unit',
      platform: 'netease',
      displayName: 'NetEase Unit',
      credentials: { cookie: 'mock' } as PlatformCredentials,
      storefront: 'cn',
      authMode: 'cookie',
    };

    // Ranked fallback STUDIO > LIVE accepts LIVE as DEGRADED
    const resFallback = await matchTrackAcrossPlatforms({
      sourceTrack: src,
      targetAdapter: mockAdapter,
      targetAccount: mockAccount,
      policy: 'PREFER_STUDIO',
      versionPriorities: ['STUDIO', 'LIVE'],
      strictVersionOnly: false,
      aiSettings: NO_AI,
    });
    expect(resFallback.status).toBe('DEGRADED');
    expect(resFallback.selectedCandidate?.track.trackId).toBe('n-live');

    // Strict STUDIO only rejects LIVE
    const resStrict = await matchTrackAcrossPlatforms({
      sourceTrack: src,
      targetAdapter: mockAdapter,
      targetAccount: mockAccount,
      policy: 'STRICT_STUDIO',
      versionPriorities: ['STUDIO'],
      strictVersionOnly: true,
      aiSettings: NO_AI,
    });
    expect(resStrict.status).toBe('NEEDS_REVIEW');
  });

  it('caps same-artist/same-album different songs and unrelated artists to NOT_FOUND and routes legacy rows to unmatched bucket', async () => {
    const cases: Array<{ src: CanonicalTrack; cands: CanonicalTrack[] }> = [
      {
        src: makeTrack({ platform: 'qqmusic', trackId: 'qq-sh', title: '说谎', artists: ['林宥嘉'], album: '感官/世界', durationMs: 264_000 }),
        cands: [
          makeTrack({ platform: 'netease', trackId: 'ne-1', title: '全世界谁倾听你', artists: ['林宥嘉'], album: '全世界谁倾听你', durationMs: 259_000 }),
          makeTrack({ platform: 'netease', trackId: 'ne-2', title: '说谎', artists: ['WilB da water'], album: '说谎', durationMs: 253_000 }),
        ],
      },
      {
        src: makeTrack({ platform: 'qqmusic', trackId: 'qq-f', title: '枫', artists: ['周杰伦'], album: '十一月的萧邦', durationMs: 275_000 }),
        cands: [
          makeTrack({ platform: 'netease', trackId: 'ne-3', title: '布拉格广场', artists: ['蔡依林', '周杰伦'], album: '看我72变', durationMs: 295_000 }),
        ],
      },
      {
        src: makeTrack({ platform: 'qqmusic', trackId: 'qq-t', title: '偷故事的人', artists: ['张惠妹'], album: '偷故事的人', durationMs: 258_000 }),
        cands: [
          makeTrack({ platform: 'netease', trackId: 'ne-4', title: '掉了', artists: ['张惠妹'], durationMs: 238_000 }),
        ],
      },
      {
        src: makeTrack({ platform: 'qqmusic', trackId: 'qq-h', title: '海藏', artists: ['周深'], album: '海藏', durationMs: 296_000 }),
        cands: [
          makeTrack({ platform: 'spotify', trackId: 'sp-1', title: '大魚 - 唱片版', artists: ['周深'], album: '深的深', durationMs: 318_000 }),
        ],
      },
      {
        src: makeTrack({ platform: 'qqmusic', trackId: 'qq-say', title: 'Staring At You', artists: ['Diane Birch'], album: 'Speak A Little Louder (Deluxe)', durationMs: 323_000 }),
        cands: [
          makeTrack({ platform: 'spotify', trackId: 'sp-2', title: 'Love and War', artists: ['Diane Birch'], album: 'Speak A Little Louder', durationMs: 238_000 }),
          makeTrack({ platform: 'spotify', trackId: 'sp-3', title: 'staring at you', artists: ['5gjm999'], album: 'people love raw', durationMs: 220_000 }),
        ],
      },
      {
        // Homonymous English band name (动力火车 / Power Station vs UK rock band POWER STATION) with +119s drift
        src: makeTrack({ platform: 'qqmusic', trackId: 'qq-whhp', title: '我很好骗', artists: ['动力火车'], album: '都是因为爱', durationMs: 313_000 }),
        cands: [
          makeTrack({ platform: 'netease', trackId: 'ne-ps', title: 'Friend Zone Blues', artists: ['POWER STATION'], album: 'Power Station', durationMs: 432_000 }),
          makeTrack({ platform: 'netease', trackId: 'ne-aq', title: '我很好骗 (原创版)', artists: ['阿沁'], album: '我很好骗 (原创版)', durationMs: 314_000 }),
        ],
      },
    ];

    for (const c of cases) {
      const scored = scoreCandidates({
        rawCandidates: c.cands,
        sourceTrack: c.src,
        desiredVersion: 'STUDIO',
        effectivePriorities: ['STUDIO', 'LIVE'],
        needsCrossVersion: false,
        usedIsrcExactHit: false,
        dynamicAliases: [],
        llmEnabled: true,
      });
      for (const s of scored) {
        expect(s.score).toBeLessThan(0.45);
      }
      // Even a legacy 60% review row with these candidates must now classify into `unmatched`!
      const bucket = classifyReviewBucket({
        resolved: false,
        reason: 'LOW_CONFIDENCE',
        matchScore: 0.6,
        matchReason: '匹配置信度中等 (60%)',
        candidates: c.cands.map((t) => ({
          track: t,
          score: 0.6,
          versionType: 'STUDIO',
          classifierSource: 'RULE',
          reason: 'legacy',
        })),
        sourceTrack: c.src,
      });
      expect(bucket).toBe('unmatched');
    }
  });

  it('matches Arabic vs Chinese numeral titles (17岁 <-> 十七歲) at 100% without false-matching different numbers (17岁 vs 十八歲)', () => {
    expect(normalizeChineseNumeralsToArabic('十七歲')).toBe('17岁');
    expect(normalizeChineseNumeralsToArabic('一千年以后')).toBe('1000年以后');
    expect(normalizeChineseNumeralsToArabic('二零零二年的第一场雪')).toBe('2002年的第1场雪');
    expect(normalizeChineseNumeralsToArabic('三百六十五里路')).toBe('365里路');

    const src17 = makeTrack({
      platform: 'qqmusic',
      trackId: 'qq-17',
      title: '17岁',
      artists: ['刘德华'],
      album: '如果有一天',
      durationMs: 240_000,
    });
    const cand17 = makeTrack({
      platform: 'spotify',
      trackId: 'sp-17',
      title: '十七歲',
      artists: ['劉德華'],
      album: '如果有一天',
      durationMs: 240_000,
    });
    const cand18 = makeTrack({
      platform: 'spotify',
      trackId: 'sp-18',
      title: '十八歲',
      artists: ['劉德華'],
      album: '如果有一天',
      durationMs: 240_000,
    });

    expect(titleSimilarity(src17, cand17)).toBe(1);
    expect(titleSimilarity(src17, cand18)).toBeLessThan(0.4);

    const scored = scoreCandidates({
      rawCandidates: [cand18, cand17],
      sourceTrack: src17,
      desiredVersion: 'STUDIO',
      effectivePriorities: ['STUDIO', 'LIVE'],
      needsCrossVersion: false,
      usedIsrcExactHit: false,
      dynamicAliases: [],
      llmEnabled: true,
    });
    expect(scored[0]?.track.trackId).toBe('sp-17');
    expect(scored[0]!.score).toBeGreaterThanOrEqual(0.98);
    expect(scored[1]!.score).toBeLessThan(0.4);
  });

  it('classifies music festival tracks as LIVE and allows same-lineup Live->Studio fallback across 119s duration diff while protecting multi-artist duets from silent solo downgrade', async () => {
    // 1) Festival Live classification + same-lineup Live -> Studio fallback (杀死那个石家庄人 2013长江迷笛音乐节 7:43 -> 5:44 Studio)
    const festivalSrc = makeTrack({
      platform: 'qqmusic',
      trackId: 'qq-midi',
      title: '杀死那个石家庄人 (2013长江迷笛音乐节)',
      artists: ['万能青年旅店'],
      durationMs: 463_000, // 7:43
    });
    expect(classifyTrackByRules(festivalSrc).versionType).toBe('LIVE');

    const studioOnly = makeTrack({
      platform: 'netease',
      trackId: 'ne-sjz',
      title: '杀死那个石家庄人',
      artists: ['万能青年旅店'],
      album: '万能青年旅店 同名专辑',
      durationMs: 344_000, // 5:44 (-119s)
      versionType: 'STUDIO',
    });
    const neAdapter = new MemoryAdapter('netease', [], {}, [studioOnly]);
    const neAccount: AccountContext<PlatformCredentials> = {
      id: 'acc-ne-fest',
      platform: 'netease',
      displayName: 'NetEase',
      credentials: { cookie: 'mock' } as PlatformCredentials,
      storefront: 'cn',
      authMode: 'cookie',
    };
    const festRes = await matchTrackAcrossPlatforms({
      sourceTrack: festivalSrc,
      targetAdapter: neAdapter,
      targetAccount: neAccount,
      policy: 'KEEP_ORIGINAL',
      versionPriorities: ['STUDIO', 'LIVE'],
      strictVersionOnly: false,
      aiSettings: NO_AI,
    });
    expect(festRes.status).toBe('DEGRADED');
    expect(festRes.selectedCandidate?.track.trackId).toBe('ne-sjz');

    // 2) Multi-artist duet protection (玫瑰少年 (Live) 蔡依林/五月天 -> solo 五月天 must go to NEEDS_REVIEW)
    const duetSrc = makeTrack({
      platform: 'qqmusic',
      trackId: 'qq-rose-duet',
      title: '玫瑰少年 (Live)',
      artists: ['蔡依林', '五月天'],
      durationMs: 235_000,
      versionType: 'LIVE',
    });
    const soloMayday = makeTrack({
      platform: 'spotify',
      trackId: 'sp-rose-solo',
      title: '玫瑰少年',
      artists: ['五月天'],
      album: '玫瑰少年',
      durationMs: 235_000,
      versionType: 'STUDIO',
    });
    const fullDuetFeat = makeTrack({
      platform: 'spotify',
      trackId: 'sp-rose-feat',
      title: '玫瑰少年 (feat. 蔡依林)',
      artists: ['五月天'],
      durationMs: 235_000,
      versionType: 'STUDIO',
    });

    expect(findMissingDuetArtists(duetSrc, soloMayday)).toEqual(['蔡依林']);
    expect(findMissingDuetArtists(duetSrc, fullDuetFeat)).toEqual([]);

    const spAdapterSolo = new MemoryAdapter('spotify', [], {}, [soloMayday]);
    const spAccount: AccountContext<PlatformCredentials> = {
      id: 'acc-sp-duet',
      platform: 'spotify',
      displayName: 'Spotify',
      credentials: { cookie: 'mock' } as PlatformCredentials,
      storefront: 'us',
      authMode: 'pkce',
    };
    const duetRes = await matchTrackAcrossPlatforms({
      sourceTrack: duetSrc,
      targetAdapter: spAdapterSolo,
      targetAccount: spAccount,
      policy: 'KEEP_ORIGINAL',
      versionPriorities: ['STUDIO', 'LIVE'],
      strictVersionOnly: false,
      aiSettings: NO_AI,
    });
    expect(duetRes.status).toBe('NEEDS_REVIEW');
    expect(duetRes.reason).toContain('合唱变独唱');
    expect(duetRes.reason).toContain('蔡依林');
  });
});

describe('Review Bucketing, Server-Side Pagination, Block Artist & AI Batch Triage E2E', () => {
  it('classifies reviews into actionable / unmatched / resolved buckets accurately', () => {
    expect(
      classifyReviewBucket({
        resolved: true,
        reason: 'LOW_CONFIDENCE',
        matchScore: 0.7,
        matchReason: null,
        candidates: [],
      }),
    ).toBe('resolved');

    expect(
      classifyReviewBucket({
        resolved: false,
        reason: 'NOT_FOUND',
        matchScore: 0,
        matchReason: '目标平台未检索到相关曲目',
        candidates: [],
      }),
    ).toBe('unmatched');

    expect(
      classifyReviewBucket({
        resolved: false,
        reason: 'LOW_CONFIDENCE',
        matchScore: 0.35,
        matchReason: 'AI 认为候选均不匹配：歌手不同',
        candidates: [
          {
            track: makeTrack({ platform: 'netease', trackId: 'c1', title: 'X', artists: ['Y'] }),
            score: 0.35,
            versionType: 'STUDIO',
            classifierSource: 'RULE',
            reason: 'test',
          },
        ],
      }),
    ).toBe('unmatched');

    expect(
      classifyReviewBucket({
        resolved: false,
        reason: 'LOW_CONFIDENCE',
        matchScore: 0.72,
        matchReason: '中等置信度',
        candidates: [
          {
            track: makeTrack({ platform: 'netease', trackId: 'c2', title: 'X', artists: ['Z'] }),
            score: 0.72,
            versionType: 'STUDIO',
            classifierSource: 'RULE',
            reason: 'test',
          },
        ],
      }),
    ).toBe('actionable');
  });

  it('paginates /api/reviews/list, blocks knockoff artists, suppresses version fallback reviews, and previews/applies AI triage', async () => {
    // 1. Start a lightweight local mock OpenAI server
    const mockOpenAiServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        if (req.url?.includes('/chat/completions')) {
          const parsed = JSON.parse(body || '{}') as { messages?: Array<{ content?: string }> };
          const userPayload = JSON.parse(parsed.messages?.[1]?.content || '{}') as {
            items?: Array<{ index: number; source?: { title?: string } }>;
          };
          const results = (userPayload.items ?? []).map((it) =>
            it.source?.title === '十年'
              ? {
                  index: it.index,
                  selectedCandidateIndex: 0,
                  confidence: 0.94,
                  reason: '同曲同歌手专辑一致',
                }
              : {
                  index: it.index,
                  selectedCandidateIndex: -1,
                  confidence: 0.55,
                  reason: '需人工核对',
                },
          );
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              id: 'chatcmpl-test',
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: 'mock-triage-model',
              choices: [
                {
                  index: 0,
                  message: {
                    role: 'assistant',
                    content: JSON.stringify({ results }),
                  },
                  finish_reason: 'stop',
                },
              ],
            }),
          );
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => mockOpenAiServer.listen(0, '127.0.0.1', () => resolve()));
    const aiPort = (mockOpenAiServer.address() as { port: number }).port;
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          mockOpenAiServer.close(() => resolve());
        }),
    );

    // 2. Setup isolated Tunesync server with memory adapters
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-triage-test-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const targetCatalog: CanonicalTrack[] = [
      makeTrack({
        platform: 'netease',
        trackId: 'nt-high',
        title: '晴天',
        artists: ['周杰伦'],
        album: '叶惠美',
        durationMs: 269_000,
      }),
      makeTrack({
        platform: 'netease',
        trackId: 'nt-borderline',
        title: '十年',
        artists: ['陈奕迅'],
        album: '黑·白·灰',
        durationMs: 205_000,
      }),
      makeTrack({
        platform: 'netease',
        trackId: 'nt-knockoff',
        title: '红豆',
        artists: ['王菲菲'],
        album: '红豆翻唱',
        durationMs: 255_000,
      }),
      makeTrack({
        platform: 'netease',
        trackId: 'nt-live-only',
        title: '孤勇者 (Live)',
        artists: ['陈奕迅'],
        durationMs: 256_000,
        versionType: 'LIVE',
      }),
    ];

    const srcAdapter = new MemoryAdapter(
      'qqmusic',
      [{ id: 'pl-src', name: 'Source PL', trackCount: 1, editable: true }],
      {
        'pl-src': [
          makeTrack({
            platform: 'qqmusic',
            trackId: 'qq-live-fallback',
            title: '孤勇者',
            artists: ['陈奕迅'],
            durationMs: 256_000,
            versionType: 'STUDIO',
          }),
        ],
      },
      [],
    );
    const dstAdapter = new MemoryAdapter(
      'netease',
      [{ id: 'pl-dst', name: 'Target PL', trackCount: 0, editable: true }],
      { 'pl-dst': [] },
      targetCatalog,
    );

    const registry = new AdapterRegistry({
      qqmusic: srcAdapter,
      netease: dstAdapter,
    });

    const { app, ctx } = await buildServer({
      dataDir: tmpDir,
      adapters: registry,
    });
    cleanups.push(async () => {
      await app.close();
      ctx.sqlite.close();
    });

    // Enable mock OpenAI provider
    const aiSaveRes = await app.inject({
      method: 'PUT',
      url: '/api/settings/ai',
      payload: {
        mode: 'openai_compatible',
        baseUrl: `http://127.0.0.1:${aiPort}/v1`,
        apiKey: 'sk-test-key',
        model: 'mock-triage-model',
        timeoutMs: 10000,
        minConfidence: 0.7,
        maxCandidates: 5,
      },
    });
    expect(aiSaveRes.statusCode).toBe(200);

    // Seed accounts & rule with coexisting versionPriorities and reviewOnVersionFallback = false
    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values({
        id: 'acc-qq',
        platform: 'qqmusic',
        displayName: 'QQ Test',
        credentialsEncrypted: encryptJson({ cookie: 'mock' } as PlatformCredentials, tmpDir),
        healthStatus: 'ACTIVE',
        createdAt: now,
      })
      .run();
    ctx.db
      .insert(platformAccounts)
      .values({
        id: 'acc-ne',
        platform: 'netease',
        displayName: 'NetEase Test',
        credentialsEncrypted: encryptJson({ cookie: 'mock' } as PlatformCredentials, tmpDir),
        healthStatus: 'ACTIVE',
        createdAt: now,
      })
      .run();

    const createRuleRes = await app.inject({
      method: 'POST',
      url: '/api/rules',
      payload: {
        name: 'QQ -> NetEase Ranked',
        sourceAccountId: 'acc-qq',
        sourcePlaylistId: 'pl-src',
        sourcePlaylistName: 'Source PL',
        targetAccountId: 'acc-ne',
        targetPlaylistId: 'pl-dst',
        targetPlaylistName: 'Target PL',
        syncMode: 'APPEND_ONLY',
        versionPolicy: 'PREFER_STUDIO',
        versionPriorities: ['STUDIO', 'LIVE'],
        strictVersionOnly: false,
        reviewOnVersionFallback: false,
        pollIntervalMinutes: 60,
        enabled: true,
      },
    });
    expect(createRuleRes.statusCode).toBe(201);
    const createdRule = createRuleRes.json() as { id: string; versionPriorities: string[] };
    expect(createdRule.versionPriorities).toEqual(['STUDIO', 'LIVE']);

    // Run sync: 孤勇者 only has LIVE on target -> should silently sync as DEGRADED with 0 review_queue entries!
    const syncRes = await app.inject({
      method: 'POST',
      url: `/api/rules/${createdRule.id}/sync`,
    });
    expect(syncRes.statusCode).toBe(200);
    expect(dstAdapter.addedIds).toContain('nt-live-only');
    const reviewsAfterFallbackSync = ctx.db.select().from(reviewQueue).all();
    expect(reviewsAfterFallbackSync).toHaveLength(0);

    // Seed 5 varied review items to test bucketing, pagination, block_artist, and AI triage
    const seedTrackCache = (t: CanonicalTrack) => {
      const key = `${t.platform}:${t.trackId}`;
      ctx.db
        .insert(trackCatalogCache)
        .values({
          cacheKey: key,
          platform: t.platform,
          trackId: t.trackId,
          title: t.title,
          artistsJson: JSON.stringify(t.artists),
          album: t.album ?? null,
          durationMs: t.durationMs ?? null,
          versionType: t.versionType,
          versionConfidence: t.versionConfidence,
          classifierSource: 'RULE',
          updatedAt: now,
        })
        .onConflictDoNothing()
        .run();
      return key;
    };

    const seedReview = (params: {
      reviewId: string;
      mappingId: string;
      source: CanonicalTrack;
      target?: CanonicalTrack;
      status: string;
      reason: string;
      matchScore: number;
      matchReason: string;
      candidates: Array<{ track: CanonicalTrack; score: number; reason: string }>;
      resolved?: boolean;
      createdAtOffset?: number;
    }) => {
      const srcKey = seedTrackCache(params.source);
      const dstKey = params.target ? seedTrackCache(params.target) : null;
      ctx.db
        .insert(syncTrackMappings)
        .values({
          id: params.mappingId,
          ruleId: createdRule.id,
          direction: 'FORWARD',
          sourceTrackKey: srcKey,
          targetTrackKey: dstKey,
          status: params.status,
          matchScore: params.matchScore,
          matchReason: params.matchReason,
          lastSyncedAt: now,
        })
        .run();
      ctx.db
        .insert(reviewQueue)
        .values({
          id: params.reviewId,
          mappingId: params.mappingId,
          candidatesJson: JSON.stringify(
            params.candidates.map((c) => ({
              track: c.track,
              score: c.score,
              versionType: c.track.versionType,
              versionConfidence: 0.9,
              reason: c.reason,
            })),
          ),
          reason: params.reason,
          resolved: Boolean(params.resolved),
          createdAt: now + (params.createdAtOffset ?? 0),
        })
        .run();
    };

    // (1) High-confidence actionable item -> Stage 1 auto-approve
    seedReview({
      reviewId: 'rev-high-auto',
      mappingId: 'map-high-auto',
      source: makeTrack({
        platform: 'qqmusic',
        trackId: 'qq-high',
        title: '晴天',
        artists: ['周杰伦'],
        album: '叶惠美',
        durationMs: 269_000,
      }),
      status: 'NEEDS_REVIEW',
      reason: 'LOW_CONFIDENCE',
      matchScore: 0.91,
      matchReason: '高置信度候选',
      candidates: [{ track: targetCatalog[0]!, score: 0.91, reason: '标题 100% / 歌手 100%' }],
      createdAtOffset: 100,
    });

    // (2) Legacy already-synced VERSION_DEGRADED -> Stage 1 auto-resolve degraded
    seedReview({
      reviewId: 'rev-legacy-degraded',
      mappingId: 'map-legacy-degraded',
      source: makeTrack({
        platform: 'qqmusic',
        trackId: 'qq-deg',
        title: '孤勇者',
        artists: ['陈奕迅'],
        durationMs: 256_000,
      }),
      target: targetCatalog[3]!,
      status: 'DEGRADED',
      reason: 'VERSION_DEGRADED',
      matchScore: 0.9,
      matchReason: '未找到 STUDIO 版本，已降级匹配为 LIVE',
      candidates: [{ track: targetCatalog[3]!, score: 0.9, reason: '现场降级' }],
      createdAtOffset: 200,
    });

    // (3) Borderline actionable item -> Stage 2 AI approves via mock OpenAI
    seedReview({
      reviewId: 'rev-borderline-ai',
      mappingId: 'map-borderline-ai',
      source: makeTrack({
        platform: 'qqmusic',
        trackId: 'qq-borderline',
        title: '十年',
        artists: ['陈奕迅'],
        album: '黑·白·灰',
        durationMs: 205_000,
      }),
      status: 'NEEDS_REVIEW',
      reason: 'LOW_CONFIDENCE',
      matchScore: 0.74,
      matchReason: '匹配置信度中等 (74%)',
      candidates: [{ track: targetCatalog[1]!, score: 0.74, reason: '标题 100% / 歌手 100%' }],
      createdAtOffset: 300,
    });

    // (4) Knockoff candidate item -> we'll test manual block_artist on this one
    seedReview({
      reviewId: 'rev-knockoff',
      mappingId: 'map-knockoff',
      source: makeTrack({
        platform: 'qqmusic',
        trackId: 'qq-knockoff',
        title: '红豆',
        artists: ['王菲'],
        durationMs: 255_000,
      }),
      status: 'NEEDS_REVIEW',
      reason: 'LOW_CONFIDENCE',
      matchScore: 0.62,
      matchReason: '疑似山寨歌手',
      candidates: [{ track: targetCatalog[2]!, score: 0.62, reason: '疑似增减字山寨/翻唱歌手(王菲 vs 王菲菲)' }],
      createdAtOffset: 400,
    });

    // (5) Unmatched NOT_FOUND item -> lands in unmatched bucket & auto-archived by triage
    seedReview({
      reviewId: 'rev-notfound',
      mappingId: 'map-notfound',
      source: makeTrack({
        platform: 'qqmusic',
        trackId: 'qq-missing',
        title: '绝版无版权单曲',
        artists: ['神秘歌手'],
      }),
      status: 'NOT_FOUND',
      reason: 'NOT_FOUND',
      matchScore: 0,
      matchReason: '目标平台未检索到相关曲目',
      candidates: [],
      createdAtOffset: 500,
    });

    // Check /api/reviews/list bucketing + pagination:
    // rev-knockoff (王菲 vs 王菲菲 knockoff-only) is automatically routed to `unmatched`!
    const listActionableRes = await app.inject({
      method: 'GET',
      url: '/api/reviews/list?bucket=actionable&page=1&pageSize=10&sort=score_desc',
    });
    expect(listActionableRes.statusCode).toBe(200);
    const listActionable = listActionableRes.json() as ReviewListResponseDto;
    expect(listActionable.counts).toEqual({ actionable: 3, unmatched: 2, resolved: 0 });
    expect(listActionable.items).toHaveLength(3);
    expect(listActionable.items[0]?.id).toBe('rev-high-auto');

    // Test score_asc sort
    const listAscRes = await app.inject({
      method: 'GET',
      url: '/api/reviews/list?bucket=actionable&page=1&pageSize=10&sort=score_asc',
    });
    const listAsc = listAscRes.json() as ReviewListResponseDto;
    expect(listAsc.items[0]?.id).toBe('rev-borderline-ai');

    // Test block_artist on rev-knockoff: removes the blocked knockoff candidate and moves item to unmatched archive
    const blockRes = await app.inject({
      method: 'POST',
      url: '/api/reviews/rev-knockoff/resolve',
      payload: { action: 'block_artist', candidateIndex: 0 },
    });
    expect(blockRes.statusCode).toBe(200);
    const afterBlockList = (
      await app.inject({ method: 'GET', url: '/api/reviews/list?bucket=actionable' })
    ).json() as ReviewListResponseDto;
    expect(afterBlockList.counts).toEqual({ actionable: 3, unmatched: 2, resolved: 0 });

    // Dry-run AI batch triage preview
    const previewRes = await app.inject({
      method: 'POST',
      url: '/api/reviews/ai-triage',
      payload: {
        dryRun: true,
        bucket: 'all_unresolved',
        useAi: true,
        autoApproveThreshold: 0.85,
        archiveUnmatched: true,
      },
    });
    expect(previewRes.statusCode).toBe(200);
    const preview = previewRes.json() as ReviewAiTriageResultDto;
    expect(preview.dryRun).toBe(true);
    expect(preview.aiUsed).toBe(true);
    expect(preview.scanned).toBe(5);
    expect(preview.autoApproveCount).toBe(2); // rev-high-auto (Stage 1) + rev-borderline-ai (Stage 2 AI)
    expect(preview.autoResolveDegradedCount).toBe(1); // rev-legacy-degraded
    expect(preview.autoArchiveUnmatchedCount).toBe(2); // rev-notfound + rev-knockoff (now 0 candidates)
    expect(preview.keepForHumanCount).toBe(0);
    expect(preview.appliedApprovedCount).toBe(0); // dryRun does NOT write!

    // Apply AI batch triage
    const applyRes = await app.inject({
      method: 'POST',
      url: '/api/reviews/ai-triage',
      payload: {
        dryRun: false,
        bucket: 'all_unresolved',
        useAi: true,
        autoApproveThreshold: 0.85,
        archiveUnmatched: true,
      },
    });
    expect(applyRes.statusCode).toBe(200);
    const applied = applyRes.json() as ReviewAiTriageResultDto;
    expect(applied.dryRun).toBe(false);
    expect(applied.appliedApprovedCount).toBe(2);
    expect(applied.appliedArchivedCount).toBe(3); // 1 degraded + 2 unmatched
    expect(applied.failedCount).toBe(0);
    expect(dstAdapter.addedIds).toContain('nt-high');
    expect(dstAdapter.addedIds).toContain('nt-borderline');

    // Verify actionable & unmatched buckets are now completely cleared and all 5 are resolved!
    const afterListRes = await app.inject({
      method: 'GET',
      url: '/api/reviews/list?bucket=actionable',
    });
    const afterList = afterListRes.json() as ReviewListResponseDto;
    expect(afterList.counts).toEqual({ actionable: 0, unmatched: 0, resolved: 5 });
  });

  it('prunes orphaned track_catalog_cache on DELETE /api/rules/:id so Insights stays clean while preserving shared cache and annotations', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-prune-cache-'));
    cleanups.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

    const { app, ctx } = await buildServer({ dataDir: tmpDir });
    cleanups.push(async () => {
      await app.close();
      ctx.sqlite.close();
    });

    const now = Date.now();
    ctx.db
      .insert(platformAccounts)
      .values({
        id: 'acc-1',
        platform: 'qqmusic',
        displayName: 'QQ',
        credentialsEncrypted: encryptJson({ cookie: 'x' } as PlatformCredentials, tmpDir),
        healthStatus: 'ACTIVE',
        createdAt: now,
      })
      .run();
    ctx.db
      .insert(platformAccounts)
      .values({
        id: 'acc-2',
        platform: 'netease',
        displayName: 'NE',
        credentialsEncrypted: encryptJson({ cookie: 'y' } as PlatformCredentials, tmpDir),
        healthStatus: 'ACTIVE',
        createdAt: now,
      })
      .run();

    ctx.db
      .insert(syncRules)
      .values({
        id: 'rule-keep',
        name: 'Keep Rule',
        sourceAccountId: 'acc-1',
        sourcePlaylistId: 'pl-1',
        targetAccountId: 'acc-2',
        targetPlaylistId: 'pl-2',
        syncMode: 'APPEND_ONLY',
        versionPolicy: 'KEEP_ORIGINAL',
        pollIntervalMinutes: 60,
        enabled: true,
        createdAt: now,
      })
      .run();
    ctx.db
      .insert(syncRules)
      .values({
        id: 'rule-del',
        name: 'Delete Rule',
        sourceAccountId: 'acc-1',
        sourcePlaylistId: 'pl-3',
        targetAccountId: 'acc-2',
        targetPlaylistId: 'pl-4',
        syncMode: 'APPEND_ONLY',
        versionPolicy: 'KEEP_ORIGINAL',
        pollIntervalMinutes: 60,
        enabled: true,
        createdAt: now,
      })
      .run();

    const insertCache = (key: string, platform: Platform, trackId: string, title: string) => {
      ctx.db
        .insert(trackCatalogCache)
        .values({
          cacheKey: key,
          platform,
          trackId,
          title,
          artistsJson: JSON.stringify(['周杰伦']),
          versionType: 'STUDIO',
          versionConfidence: 0.9,
          classifierSource: 'RULE',
          updatedAt: now,
        })
        .run();
    };
    insertCache('qqmusic:shared', 'qqmusic', 'shared', '晴天');
    insertCache('netease:shared', 'netease', 'shared', '晴天');
    insertCache('qqmusic:only-del', 'qqmusic', 'only-del', '稻香');
    insertCache('netease:only-del', 'netease', 'only-del', '稻香');

    ctx.db
      .insert(libraryTrackAnnotations)
      .values({
        cacheKey: 'qqmusic:only-del',
        tagsJson: JSON.stringify(['收藏']),
        starred: true,
        archived: false,
        updatedAt: now,
      })
      .run();

    ctx.db
      .insert(syncTrackMappings)
      .values({
        id: 'm-keep',
        ruleId: 'rule-keep',
        direction: 'FORWARD',
        sourceTrackKey: 'qqmusic:shared',
        targetTrackKey: 'netease:shared',
        status: 'SYNCED',
        matchScore: 0.95,
        lastSyncedAt: now,
      })
      .run();
    ctx.db
      .insert(syncTrackMappings)
      .values({
        id: 'm-del-shared',
        ruleId: 'rule-del',
        direction: 'FORWARD',
        sourceTrackKey: 'qqmusic:shared',
        targetTrackKey: 'netease:shared',
        status: 'SYNCED',
        matchScore: 0.95,
        lastSyncedAt: now,
      })
      .run();
    ctx.db
      .insert(syncTrackMappings)
      .values({
        id: 'm-del-only',
        ruleId: 'rule-del',
        direction: 'FORWARD',
        sourceTrackKey: 'qqmusic:only-del',
        targetTrackKey: 'netease:only-del',
        status: 'SYNCED',
        matchScore: 0.95,
        lastSyncedAt: now,
      })
      .run();

    // Seed dead_track_findings: one on rule-del's playlist (should be pruned), one on rule-keep's playlist,
    // and one on an unrelated playlist (both should be preserved)
    const deadTrackJson = JSON.stringify(
      makeTrack({ platform: 'qqmusic', trackId: 'only-del', title: '稻香', artists: ['周杰伦'] }),
    );
    ctx.db
      .insert(deadTrackFindings)
      .values({
        id: 'dead-on-del',
        accountId: 'acc-1',
        platform: 'qqmusic',
        playlistId: 'pl-3',
        playlistName: 'Del PL',
        trackId: 'only-del',
        trackJson: deadTrackJson,
        reason: 'UNAVAILABLE',
        status: 'OPEN',
        firstDetectedAt: now,
        lastDetectedAt: now,
      })
      .run();
    ctx.db
      .insert(deadTrackFindings)
      .values({
        id: 'dead-on-keep',
        accountId: 'acc-1',
        platform: 'qqmusic',
        playlistId: 'pl-1',
        playlistName: 'Keep PL',
        trackId: 'shared',
        trackJson: deadTrackJson,
        reason: 'UNAVAILABLE',
        status: 'OPEN',
        firstDetectedAt: now,
        lastDetectedAt: now,
      })
      .run();
    ctx.db
      .insert(deadTrackFindings)
      .values({
        id: 'dead-on-other',
        accountId: 'acc-1',
        platform: 'qqmusic',
        playlistId: 'pl-other',
        playlistName: 'Standalone PL',
        trackId: 'other-1',
        trackJson: deadTrackJson,
        reason: 'UNAVAILABLE',
        status: 'OPEN',
        firstDetectedAt: now,
        lastDetectedAt: now,
      })
      .run();

    // Before delete: 4 cached tracks in Insights
    const beforeInsights = (
      await app.inject({ method: 'GET', url: '/api/insights/overview?range=all' })
    ).json() as InsightsOverviewDto;
    expect(beforeInsights.summary.totalCachedTracks).toBe(4);

    // Delete rule-del -> should prune dead-on-del & only-del cache rows, keep shared/other findings, shared cache, and annotations
    const delRes = await app.inject({ method: 'DELETE', url: '/api/rules/rule-del' });
    expect(delRes.statusCode).toBe(204);

    const remainingDeadIds = ctx.db
      .select()
      .from(deadTrackFindings)
      .all()
      .map((d) => d.id)
      .sort();
    expect(remainingDeadIds).toEqual(['dead-on-keep', 'dead-on-other']);

    const afterInsights = (
      await app.inject({ method: 'GET', url: '/api/insights/overview?range=all' })
    ).json() as InsightsOverviewDto;
    expect(afterInsights.summary.totalCachedTracks).toBe(2);

    const remainingKeys = ctx.db
      .select()
      .from(trackCatalogCache)
      .all()
      .map((r) => r.cacheKey)
      .sort();
    expect(remainingKeys).toEqual(['netease:shared', 'qqmusic:shared']);

    // User annotation is preserved
    const annotations = ctx.db.select().from(libraryTrackAnnotations).all();
    expect(annotations).toHaveLength(1);
    expect(annotations[0]?.starred).toBe(true);
  });

  it('blocks short CJK 1-char coincidence, multi-song live medleys, and trap/hip-hop beat spam without false positives', () => {
    // 1. Short CJK single-char coincidence & weak overlap & asymmetric substring containment
    expect(
      areTitlesMutuallyExclusive(
        makeTrack({ platform: 'qqmusic', trackId: 's1', title: '空杯', artists: ['浅影阿'] }),
        makeTrack({ platform: 'netease', trackId: 'c1', title: '莫贪杯', artists: ['浅影阿'] }),
      ),
    ).toBe(true);
    expect(
      areTitlesMutuallyExclusive(
        makeTrack({ platform: 'qqmusic', trackId: 's2', title: '孔雀', artists: ['任然'] }),
        makeTrack({ platform: 'netease', trackId: 'c2', title: '雀跃', artists: ['任然'] }),
      ),
    ).toBe(true);
    expect(
      areTitlesMutuallyExclusive(
        makeTrack({ platform: 'qqmusic', trackId: 's3', title: '落花雨', artists: ['洛天依'] }),
        makeTrack({ platform: 'netease', trackId: 'c3', title: '撑伞接落花', artists: ['洛天依'] }),
      ),
    ).toBe(true);
    expect(
      areTitlesMutuallyExclusive(
        makeTrack({ platform: 'qqmusic', trackId: 's4', title: '追风赶月的人', artists: ['张杰'] }),
        makeTrack({ platform: 'netease', trackId: 'c4', title: '追风', artists: ['颜人中'] }),
      ),
    ).toBe(true);
    expect(
      areTitlesMutuallyExclusive(
        makeTrack({ platform: 'qqmusic', trackId: 's5', title: 'ANGEL (Explicit)', artists: ['Dima'] }),
        makeTrack({
          platform: 'spotify',
          trackId: 'c5',
          title: "The Cruel Angel's Thesis (Neon Genesis Evangelion)",
          artists: ['Steve Aoki', 'Dimatik'],
        }),
      ),
    ).toBe(true);

    // False-positive checks: real matches must NOT be marked mutually exclusive
    expect(
      areTitlesMutuallyExclusive(
        makeTrack({ platform: 'qqmusic', trackId: 'ok1', title: '17岁', artists: ['刘德华'] }),
        makeTrack({ platform: 'spotify', trackId: 'ok1c', title: '十七歲', artists: ['劉德華'] }),
      ),
    ).toBe(false);
    expect(
      areTitlesMutuallyExclusive(
        makeTrack({ platform: 'qqmusic', trackId: 'ok2', title: '下完这场雨', artists: ['后弦'] }),
        makeTrack({
          platform: 'netease',
          trackId: 'ok2c',
          title: '下完这场雨（有歌第二季第二期）Live',
          artists: ['后弦'],
        }),
      ),
    ).toBe(false);
    expect(
      areTitlesMutuallyExclusive(
        makeTrack({ platform: 'qqmusic', trackId: 'ok3', title: '孤单心事', artists: ['蓝又时'] }),
        makeTrack({ platform: 'spotify', trackId: 'ok3c', title: '孤單心事', artists: ['Shadya Lan'] }),
      ),
    ).toBe(false);
    // Prefix + subtitle / feat / bilingual suffix must NOT be falsely marked mutually exclusive
    expect(
      areTitlesMutuallyExclusive(
        makeTrack({ platform: 'qqmusic', trackId: 'ok4', title: '被动 (Live)', artists: ['徐佳莹', '伍佰'] }),
        makeTrack({ platform: 'spotify', trackId: 'ok4c', title: '被動 feat. 伍佰 - Live', artists: ['徐佳瑩', '伍佰'] }),
      ),
    ).toBe(false);
    expect(
      areTitlesMutuallyExclusive(
        makeTrack({ platform: 'qqmusic', trackId: 'ok5', title: 'Yes! Ok!', artists: ['Youth With You'] }),
        makeTrack({ platform: 'spotify', trackId: 'ok5c', title: 'YES! OK! + YOUTH WITH YOU 2 THEME SONG', artists: ['Youth With You', 'THE9'] }),
      ),
    ).toBe(false);
    expect(
      areTitlesMutuallyExclusive(
        makeTrack({ platform: 'qqmusic', trackId: 'ok6', title: '半城烟沙 (合唱版)', artists: ['许嵩', '金莎'] }),
        makeTrack({ platform: 'spotify', trackId: 'ok6c', title: '半城煙沙（合唱版）·新天龍八部懷舊服推廣曲', artists: ['許嵩', '金莎'] }),
      ),
    ).toBe(false);
    expect(
      areTitlesMutuallyExclusive(
        makeTrack({ platform: 'qqmusic', trackId: 'ok7', title: '三角题 Triangle', artists: ['戴佩妮'] }),
        makeTrack({ platform: 'spotify', trackId: 'ok7c', title: '三角題', artists: ['戴佩妮'] }),
      ),
    ).toBe(false);

    // 2. Multi-song live medleys & mixtapes
    const naYingSrc = makeTrack({
      platform: 'qqmusic',
      trackId: 'ny-src',
      title: '相见不如怀念',
      artists: ['那英'],
      durationMs: 301_000,
    });
    const naYingMedley = makeTrack({
      platform: 'netease',
      trackId: 'ny-medley',
      title: '相见不如怀念 + 默 + 白天不懂夜的黑 + 征服 - Live',
      artists: ['那英'],
      durationMs: 471_000,
      versionType: 'LIVE',
    });
    expect(isMedleyOrMixtapeCandidate(naYingSrc, naYingMedley)).toBe(true);
    expect(isUnwantedSpamCandidate(naYingSrc, naYingMedley, 'LIVE')).toBe(true);

    const ameiSrc = makeTrack({
      platform: 'qqmusic',
      trackId: 'am-src',
      title: '我最亲爱的',
      artists: ['张惠妹'],
      durationMs: 284_000,
    });
    const ameiMedley = makeTrack({
      platform: 'netease',
      trackId: 'am-medley',
      title: '这样你还要爱我吗 + 我可以抱你吗 + 记得 + 听海 + 我最亲爱的 (live)',
      artists: ['张惠妹'],
      durationMs: 628_000,
      versionType: 'LIVE',
    });
    expect(isMedleyOrMixtapeCandidate(ameiSrc, ameiMedley)).toBe(true);

    // Legitimate song containing '+' in both source and candidate is NOT flagged
    expect(
      isMedleyOrMixtapeCandidate(
        makeTrack({ platform: 'qqmusic', trackId: 'plus1', title: '1+1', artists: ['林俊杰'] }),
        makeTrack({ platform: 'netease', trackId: 'plus2', title: '1+1', artists: ['林俊杰'] }),
      ),
    ).toBe(false);

    // 3. Trap / hip-hop / type beat spam
    const jaySrc = makeTrack({
      platform: 'qqmusic',
      trackId: 'jay-src',
      title: '不该 (with aMEI)',
      artists: ['周杰伦', '张惠妹'],
      durationMs: 291_000,
    });
    const trapBeatCand = makeTrack({
      platform: 'netease',
      trackId: 'jay-beat',
      title: '周杰伦“不该”trap/hip-hop beat',
      artists: ['WEICHENG-BEAT'],
      durationMs: 151_000,
      versionType: 'STUDIO',
    });
    expect(classifyTrackByRules(trapBeatCand).versionType).toBe('INSTRUMENTAL');
    expect(isUnwantedSpamCandidate(jaySrc, trapBeatCand, 'STUDIO')).toBe(true);

    // Legacy review items containing only medley / beat / 1-char-coincidence candidates route to unmatched bucket
    expect(
      classifyReviewBucket({
        resolved: false,
        reason: 'LOW_CONFIDENCE',
        matchScore: 0,
        matchReason: null,
        sourceTrack: naYingSrc,
        candidates: [
          {
            track: naYingMedley,
            score: 0.72,
            versionType: 'LIVE',
            classifierSource: 'RULE',
            reason: 'legacy',
          },
        ],
      }),
    ).toBe('unmatched');
    expect(
      classifyReviewBucket({
        resolved: false,
        reason: 'LOW_CONFIDENCE',
        matchScore: 0,
        matchReason: null,
        sourceTrack: jaySrc,
        candidates: [
          {
            track: trapBeatCand,
            score: 0.62,
            versionType: 'STUDIO',
            classifierSource: 'RULE',
            reason: 'legacy',
          },
        ],
      }),
    ).toBe('unmatched');

    // 4. NetEase trailing-dot CJK impersonators ("周杰伦.") and cover-variant tags ("翻自", "治愈版", "降调氛围版")
    const jayPunctKnockoff = detectArtistKnockoffPair(['周杰伦'], ['周杰伦.', '街道办GDC']);
    expect(jayPunctKnockoff.isKnockoff).toBe(true);
    expect(jayPunctKnockoff.reason).toContain('标点仿冒');
    expect(detectArtistKnockoffPair(['G.E.M.邓紫棋'], ['G.E.M.邓紫棋']).isKnockoff).toBe(false);

    expect(
      isUnwantedSpamCandidate(
        makeTrack({ platform: 'qqmusic', trackId: 'lem1', title: 'Lemon', artists: ['米津玄師'] }),
        makeTrack({
          platform: 'netease',
          trackId: 'lem2',
          title: 'lemon（改大调）（翻自 米津玄師）',
          artists: ['米津玄師'],
        }),
        'STUDIO',
      ),
    ).toBe(true);
    expect(
      isUnwantedSpamCandidate(
        makeTrack({ platform: 'qqmusic', trackId: 'dx1', title: '稻香', artists: ['周杰伦'] }),
        makeTrack({
          platform: 'netease',
          trackId: 'dx2',
          title: '稻香(治愈版)',
          artists: ['周杰伦.'],
        }),
        'STUDIO',
      ),
    ).toBe(true);
    expect(
      isUnwantedSpamCandidate(
        makeTrack({ platform: 'qqmusic', trackId: 'gd1', title: '孤单心事', artists: ['蓝又时'] }),
        makeTrack({
          platform: 'netease',
          trackId: 'gd2',
          title: '孤单心事 (降调氛围版)',
          artists: ['cici_'],
        }),
        'STUDIO',
      ),
    ).toBe(true);

    // 5. Compound instrumental & DJ-instrumental suffixes ("(Live|伴奏)", "- DJ阿哲+咚鼓版伴奏")
    const djInst = makeTrack({
      platform: 'spotify',
      trackId: 'dj-inst',
      title: '第一深情 - DJ阿哲+咚鼓版伴奏',
      artists: ['李雨霏', '阿越'],
      durationMs: 219_000,
    });
    const liveInst = makeTrack({
      platform: 'netease',
      trackId: 'live-inst',
      title: '曾经是情侣 (Live|伴奏)',
      artists: ['梁博'],
      album: '我是唱作人 第4期',
      durationMs: 403_000,
      isrc: 'CNTEST0001',
    });
    expect(classifyTrackByRules(djInst).versionType).toBe('INSTRUMENTAL');
    expect(classifyTrackByRules(liveInst).versionType).toBe('INSTRUMENTAL');
    expect(
      isUnwantedSpamCandidate(
        makeTrack({ platform: 'qqmusic', trackId: 'dysq', title: '第一深情', artists: ['李雨霏', '阿越'] }),
        djInst,
        'STUDIO',
      ),
    ).toBe(true);
    expect(
      isUnwantedSpamCandidate(
        makeTrack({
          platform: 'qqmusic',
          trackId: 'cjsql',
          title: '曾经是情侣 (Live)',
          artists: ['梁博'],
          isrc: 'CNTEST0001',
        }),
        liveInst,
        'LIVE',
      ),
    ).toBe(true);

    // Even if a label lazily reused the vocal ISRC on "(Live|伴奏)", scoreCandidates must reject it
    const scoredIsrcInst = scoreCandidates({
      sourceTrack: makeTrack({
        platform: 'qqmusic',
        trackId: 'cjsql-src',
        title: '曾经是情侣 (Live)',
        artists: ['梁博'],
        isrc: 'CNTEST0001',
        durationMs: 403_000,
        versionType: 'LIVE',
      }),
      rawCandidates: [liveInst],
      desiredVersion: 'LIVE',
      needsCrossVersion: false,
      usedIsrcExactHit: true,
      dynamicAliases: [],
      llmEnabled: false,
    });
    expect(scoredIsrcInst).toHaveLength(0);

    // 6. crossScriptTitleSuspected must NEVER silently auto-sync disjoint songs (e.g. Superstar vs 9420(英文版Love u so much))
    // and must cap genuine cross-script guesses <= 0.68 so they always reach LLM verification.
    const superstarScored = scoreCandidates({
      sourceTrack: makeTrack({
        platform: 'qqmusic',
        trackId: 'ss-1',
        title: 'Superstar',
        artists: ['七元'],
        durationMs: 213_000,
      }),
      rawCandidates: [
        makeTrack({
          platform: 'netease',
          trackId: 'ne-9420',
          title: '9420(英文版Love u so much)',
          artists: ['七元'],
          durationMs: 215_000,
        }),
      ],
      desiredVersion: 'STUDIO',
      needsCrossVersion: false,
      usedIsrcExactHit: false,
      dynamicAliases: [],
      llmEnabled: true,
    });
    expect(superstarScored[0]!.score).toBeLessThan(0.7);
    expect(superstarScored[0]!.reason).not.toContain('疑似中英译名');

    const yamaScored = scoreCandidates({
      sourceTrack: makeTrack({
        platform: 'qqmusic',
        trackId: 'yama-1',
        title: '春を告げる (宣告春天)',
        artists: ['yama'],
        durationMs: 196_000,
      }),
      rawCandidates: [
        makeTrack({
          platform: 'spotify',
          trackId: 'sp-yama-1',
          title: 'Haru wo Tsugeru',
          artists: ['yama'],
          durationMs: 196_000,
        }),
      ],
      desiredVersion: 'STUDIO',
      needsCrossVersion: false,
      usedIsrcExactHit: false,
      dynamicAliases: [],
      llmEnabled: true,
    });
    expect(yamaScored[0]!.score).toBeLessThanOrEqual(0.68);
    expect(yamaScored[0]!.reason).toContain('疑似中英译名');

    // 7. Shared-surname alias collision ("Yan Wen Chen" vs "Eason Chan") & 1-char CJK title hallucination ("黑街" vs "黑洞")
    // must be blocked by evaluatePreSyncSanityGuard even if LLM outputs 0.95 confidence.
    const heijieGuard = evaluatePreSyncSanityGuard({
      sourceTrack: makeTrack({
        platform: 'qqmusic',
        trackId: 'hj-1',
        title: '黑街',
        artists: ['陈雅雯'],
        durationMs: 244_000,
      }),
      sourceVersion: 'STUDIO',
      candidate: {
        track: makeTrack({
          platform: 'spotify',
          trackId: 'hd-1',
          title: '黑洞',
          artists: ['陳奕迅'],
          durationMs: 221_933,
        }),
        score: 0.95,
        versionType: 'STUDIO',
        classifierSource: 'LLM',
        reason: 'AI 精选',
      },
      isrcMatched: false,
      dynamicAliases: ['Yan Wen Chen'],
      targetIsVideo: false,
    });
    expect(heijieGuard).toBeTruthy();
  });
});
