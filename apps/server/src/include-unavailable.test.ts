import { describe, expect, it } from 'vitest';
import type { AiSettings, CanonicalTrack, Platform, PlaylistSummary } from '@tunesync/shared';
import type {
  AccountContext,
  MusicPlatformAdapter,
  PlatformCredentials,
  SearchQuery,
} from './adapters/index.js';
import { matchTrackAcrossPlatforms, scoreCandidates } from './core/matcher.js';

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

const DISABLED_AI: AiSettings = {
  mode: 'disabled',
  baseUrl: '',
  model: '',
};

function makeTargetAccount(platform: Platform = 'netease'): AccountContext {
  return {
    id: 'acc-target',
    platform,
    displayName: 'Target Account',
    storefront: 'cn',
    authMode: 'cookie',
    credentials: { cookie: '' } as PlatformCredentials,
  };
}

function makeMockAdapter(
  searchImpl: (query: SearchQuery, callIndex: number) => CanonicalTrack[],
  isrcImpl?: (isrcs: string[]) => Map<string, CanonicalTrack[]>,
): { adapter: MusicPlatformAdapter; queries: SearchQuery[] } {
  const queries: SearchQuery[] = [];
  const adapter: MusicPlatformAdapter = {
    platform: 'netease',
    async checkAuthHealth() {
      return { status: 'ACTIVE', message: 'ok' };
    },
    async listUserPlaylists(): Promise<PlaylistSummary[]> {
      return [];
    },
    async getPlaylistFingerprint() {
      return null;
    },
    async getPlaylistTracks() {
      return [];
    },
    async searchByIsrc(_ctx, isrcs) {
      return isrcImpl ? isrcImpl(isrcs) : new Map();
    },
    async searchTracks(_ctx, query) {
      const idx = queries.length;
      queries.push(query);
      return searchImpl(query, idx);
    },
    async addTracks() {},
    async removeTracks() {},
  };
  return { adapter, queries };
}

describe('includeUnavailable matching behavior', () => {
  const sourceTrack = makeTrack({
    platform: 'spotify',
    trackId: 'sp-1',
    title: '晴天',
    artists: ['周杰伦'],
    album: '叶惠美',
    releaseDate: '2003-07-31',
    durationMs: 269_000,
  });

  const greyOriginal = makeTrack({
    platform: 'netease',
    trackId: 'ne-grey',
    title: '晴天',
    artists: ['周杰伦'],
    album: '叶惠美',
    releaseDate: '2003-07-31',
    durationMs: 269_000,
    availability: 'UNAVAILABLE',
  });

  const playableReissue = makeTrack({
    platform: 'netease',
    trackId: 'ne-playable',
    title: '晴天',
    artists: ['周杰伦'],
    album: '华语经典精选辑',
    releaseDate: '2018-01-01',
    durationMs: 270_000,
    availability: 'AVAILABLE',
  });

  it('drops UNAVAILABLE candidates when includeUnavailable is false', async () => {
    const scored = scoreCandidates({
      rawCandidates: [greyOriginal],
      sourceTrack,
      desiredVersion: 'STUDIO',
      needsCrossVersion: false,
      usedIsrcExactHit: false,
      dynamicAliases: [],
      llmEnabled: false,
      includeUnavailable: false,
    });
    expect(scored).toHaveLength(0);

    const { adapter } = makeMockAdapter(() => [greyOriginal]);
    const outcome = await matchTrackAcrossPlatforms({
      sourceTrack,
      policy: 'PREFER_STUDIO',
      targetAdapter: adapter,
      targetAccount: makeTargetAccount('netease'),
      aiSettings: DISABLED_AI,
      includeUnavailable: false,
    });
    expect(outcome.status).toBe('NOT_FOUND');
    expect(outcome.selectedCandidate).toBeNull();
  });

  it('strictly prefers a qualifying playable candidate over an UNAVAILABLE one even if the grey track scores slightly higher', async () => {
    const scored = scoreCandidates({
      rawCandidates: [greyOriginal, playableReissue],
      sourceTrack,
      desiredVersion: 'STUDIO',
      needsCrossVersion: false,
      usedIsrcExactHit: false,
      dynamicAliases: [],
      llmEnabled: false,
      includeUnavailable: true,
    });
    expect(scored.length).toBe(2);
    expect(scored[0]!.track.trackId).toBe('ne-playable');
    expect(scored[1]!.track.trackId).toBe('ne-grey');

    const { adapter } = makeMockAdapter(() => [greyOriginal, playableReissue]);
    const outcome = await matchTrackAcrossPlatforms({
      sourceTrack,
      policy: 'PREFER_STUDIO',
      targetAdapter: adapter,
      targetAccount: makeTargetAccount('netease'),
      aiSettings: DISABLED_AI,
      includeUnavailable: true,
    });
    expect(outcome.status).toBe('SYNCED');
    expect(outcome.selectedCandidate?.track.trackId).toBe('ne-playable');
  });

  it('falls back to the UNAVAILABLE candidate when no qualifying playable candidate exists', async () => {
    const unrelatedPlayable = makeTrack({
      platform: 'netease',
      trackId: 'ne-wrong',
      title: '完全不同的歌',
      artists: ['其他歌手'],
      durationMs: 180_000,
      availability: 'AVAILABLE',
    });

    const scored = scoreCandidates({
      rawCandidates: [unrelatedPlayable, greyOriginal],
      sourceTrack,
      desiredVersion: 'STUDIO',
      needsCrossVersion: false,
      usedIsrcExactHit: false,
      dynamicAliases: [],
      llmEnabled: false,
      includeUnavailable: true,
    });
    expect(scored[0]!.track.trackId).toBe('ne-grey');

    const { adapter } = makeMockAdapter(() => [greyOriginal]);
    const outcome = await matchTrackAcrossPlatforms({
      sourceTrack,
      policy: 'PREFER_STUDIO',
      targetAdapter: adapter,
      targetAccount: makeTargetAccount('netease'),
      aiSettings: DISABLED_AI,
      includeUnavailable: true,
    });
    expect(outcome.status).toBe('SYNCED');
    expect(outcome.selectedCandidate?.track.trackId).toBe('ne-grey');
  });

  it('does not short-circuit Pass 1 or ISRC lookup on an UNAVAILABLE hit so later passes can find a playable match', async () => {
    const sourceWithIsrc = makeTrack({
      ...sourceTrack,
      isrc: 'TWK970300103',
    });
    const greyWithIsrc = makeTrack({
      ...greyOriginal,
      isrc: 'TWK970300103',
    });

    const { adapter, queries } = makeMockAdapter(
      (_query, callIndex) => (callIndex === 0 ? [greyOriginal] : [playableReissue]),
      (isrcs) => new Map([[isrcs[0]!.toUpperCase(), [greyWithIsrc]]]),
    );

    const outcome = await matchTrackAcrossPlatforms({
      sourceTrack: sourceWithIsrc,
      policy: 'PREFER_STUDIO',
      targetAdapter: adapter,
      targetAccount: makeTargetAccount('netease'),
      aiSettings: DISABLED_AI,
      includeUnavailable: true,
    });
    expect(queries.length).toBeGreaterThanOrEqual(2);
    expect(outcome.status).toBe('SYNCED');
    expect(outcome.selectedCandidate?.track.trackId).toBe('ne-playable');
  });

  it('keeps qualifying playable candidate first across all 3-candidate permutations (comparator transitivity)', () => {
    const playableLive = makeTrack({
      platform: 'netease',
      trackId: 'ne-live',
      title: '晴天 (Live)',
      artists: ['周杰伦'],
      album: '叶惠美',
      releaseDate: '2003-07-31',
      durationMs: 269_000,
      versionType: 'LIVE',
      availability: 'AVAILABLE',
    });

    const permutations: CanonicalTrack[][] = [
      [playableReissue, greyOriginal, playableLive],
      [playableReissue, playableLive, greyOriginal],
      [greyOriginal, playableReissue, playableLive],
      [greyOriginal, playableLive, playableReissue],
      [playableLive, playableReissue, greyOriginal],
      [playableLive, greyOriginal, playableReissue],
    ];

    for (const rawCandidates of permutations) {
      const scored = scoreCandidates({
        rawCandidates,
        sourceTrack,
        desiredVersion: 'STUDIO',
        needsCrossVersion: false,
        usedIsrcExactHit: false,
        dynamicAliases: [],
        llmEnabled: false,
        includeUnavailable: true,
      });
      expect(scored.length).toBe(3);
      expect(scored[0]!.track.trackId).toBe('ne-playable');
    }
  });
});
