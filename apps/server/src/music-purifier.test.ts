import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  CanonicalTrack,
  MusicPurifyExtractResultDto,
  MusicPurifyOverrideResultDto,
  MusicPurifyScanResponseDto,
  PlaylistSummary,
  SyncRunDto,
} from '@tunesync/shared';
import { buildServer, type ServerBundle } from './app.js';
import { AdapterRegistry, extractYouTubeNextMusicMetadata } from './adapters/index.js';
import type { MusicPlatformAdapter, YouTubeCredentials, YouTubeMusicCredentials } from './adapters/base.js';
import { classifyTrackMusicByRules } from './core/music-purifier.js';

const bundles: ServerBundle[] = [];
const tmpDirs: string[] = [];
const mockServers: http.Server[] = [];

async function listenHttpServer(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  mockServers.push(server);
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind mock HTTP server');
  }
  return `http://127.0.0.1:${addr.port}`;
}

async function createTestBundle(adapters: AdapterRegistry): Promise<ServerBundle> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-purifier-'));
  tmpDirs.push(dir);
  const bundle = await buildServer({
    dataDir: dir,
    dbFileName: 'test.db',
    enableScheduler: false,
    adapters,
  });
  bundles.push(bundle);
  return bundle;
}

afterEach(async () => {
  while (bundles.length > 0) {
    const b = bundles.pop()!;
    await b.app.close();
  }
  while (mockServers.length > 0) {
    const srv = mockServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('AI Music Content Classifier & Purifier', () => {
  it('classifies obvious music, non-music, and ambiguous mixed-platform items accurately via heuristics', () => {
    const topicTrack = classifyTrackMusicByRules({
      platform: 'youtube_music',
      trackId: 'vid-topic',
      title: '晴天',
      artists: ['Jay Chou - Topic'],
      channelName: 'Jay Chou - Topic',
      durationMs: 269_000,
    });
    expect(topicTrack.verdict).toBe('MUSIC');
    expect(topicTrack.confidence).toBeGreaterThanOrEqual(0.95);

    const mvTrack = classifyTrackMusicByRules({
      platform: 'youtube',
      trackId: 'vid-mv',
      title: '周杰伦 Jay Chou【稻香】Official MV',
      artists: ['杰威尔音乐'],
      durationMs: 223_000,
    });
    expect(mvTrack.verdict).toBe('MUSIC');
    expect(mvTrack.category).toBe('mv');

    const reactionVid = classifyTrackMusicByRules({
      platform: 'youtube',
      trackId: 'vid-react',
      title: '声乐老师初听反应 Reaction to 周杰伦《晴天》Official MV',
      artists: ['Music Reactor'],
      durationMs: 780_000,
    });
    expect(reactionVid.verdict).toBe('NON_MUSIC');
    expect(reactionVid.category).toBe('commentary');

    const tutorialVid = classifyTrackMusicByRules({
      platform: 'bilibili',
      trackId: 'BV1tutor',
      title: '《晴天》吉他弹唱保姆级教学教程 零基础',
      artists: ['吉他小课堂'],
      durationMs: 600_000,
    });
    expect(tutorialVid.verdict).toBe('NON_MUSIC');
    expect(tutorialVid.category).toBe('tutorial');

    const longPodcast = classifyTrackMusicByRules({
      platform: 'youtube',
      trackId: 'vid-pod',
      title: '周末和朋友聊一聊今年听过的唱片',
      artists: ['闲聊电台'],
      durationMs: 3600_000,
    });
    expect(longPodcast.verdict).toBe('NON_MUSIC');

    const ambiguousVid = classifyTrackMusicByRules({
      platform: 'youtube',
      trackId: 'vid-ambig',
      title: '晚风吹过海边',
      artists: ['某独立创作者'],
      durationMs: 240_000,
    });
    expect(ambiguousVid.verdict).toBe('UNCERTAIN');
  });

  it('prevents ama/EP false positives on real songs and uses YouTube Music Attribution card, category/zone, and Topic tags', async () => {
    // 1. Regression for real-world false positives ("yama", "Drama", "Mama", music variety "EP12")
    const yamaMv = classifyTrackMusicByRules({
      platform: 'youtube',
      trackId: 'yt_yama',
      title: 'yama - 春を告げる (Official Video)',
      artists: ['yama'],
      channelName: 'yama',
      durationMs: 197_000,
    });
    expect(yamaMv.verdict).toBe('MUSIC');
    expect(yamaMv.category).toBe('mv');

    const varietyStage = classifyTrackMusicByRules({
      platform: 'youtube',
      trackId: 'yt_wetv',
      title: '【无损纯享】#门尼 #银河快递 丝滑合唱《#种种可是》节奏吟唱+乐队演奏真的太神了 | #有歌2024 EP12 #hitsong2024 | WeTV综艺音乐',
      artists: ['WeTV综艺音乐频道 WeTV Variety Music'],
      channelName: 'WeTV综艺音乐频道 WeTV Variety Music',
      durationMs: 237_000,
    });
    expect(varietyStage.verdict).toBe('MUSIC');

    const dramaOstTopic = classifyTrackMusicByRules({
      platform: 'youtube',
      trackId: 'yt_alin',
      title: 'Tian Ruo You Qing (Theme song of TV Drama "Princess Weiyoung")',
      artists: ['A-Lin - Topic'],
      channelName: 'A-Lin - Topic',
      durationMs: 258_000,
    });
    expect(dramaOstTopic.verdict).toBe('MUSIC');
    expect(dramaOstTopic.category).toBe('soundtrack');

    const mamaTopic = classifyTrackMusicByRules({
      platform: 'youtube',
      trackId: 'yt_ronghao',
      title: 'Mama & Papa',
      artists: ['Ronghao Li - Topic'],
      channelName: 'Ronghao Li - Topic',
      durationMs: 285_000,
    });
    expect(mamaTopic.verdict).toBe('MUSIC');

    // Genuine standalone AMA / long EP podcast without music signals is still NON_MUSIC
    const genuineAma = classifyTrackMusicByRules({
      platform: 'youtube',
      trackId: 'yt_ama',
      title: 'Creator AMA Q&A answering subscriber questions',
      artists: ['Some Vlogger'],
      durationMs: 1200_000,
    });
    expect(genuineAma.verdict).toBe('NON_MUSIC');
    expect(genuineAma.category).toBe('podcast');

    // 2. YouTube bottom "音乐 · 1 首歌曲" attribution card parser (ignores "提及的人员" carousel)
    const mockNextPayload = {
      engagementPanels: [
        {
          engagementPanelSectionListRenderer: {
            content: {
              structuredDescriptionContentRenderer: {
                items: [
                  {
                    horizontalCardListRenderer: {
                      header: {
                        richListHeaderRenderer: {
                          title: { simpleText: '提及的人员' },
                          subtitle: { simpleText: '1 人' },
                        },
                      },
                      cards: [
                        {
                          videoAttributeViewModel: {
                            title: '门尼',
                            imageStyle: 'VIDEO_ATTRIBUTE_IMAGE_STYLE_CIRCLE',
                          },
                        },
                      ],
                    },
                  },
                  {
                    horizontalCardListRenderer: {
                      header: {
                        richListHeaderRenderer: {
                          title: { simpleText: '音乐' },
                          subtitle: { simpleText: '1 首歌曲' },
                        },
                      },
                      cards: [
                        {
                          videoAttributeViewModel: {
                            title: '种种可是 (Anyway)',
                            subtitle: '门尼',
                            secondarySubtitle: '种种可是 (Anyway)',
                            imageStyle: 'VIDEO_ATTRIBUTE_IMAGE_STYLE_SQUARE',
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
      ],
    };
    const extracted = extractYouTubeNextMusicMetadata(mockNextPayload);
    expect(extracted?.musicAttribution).toBe('种种可是 (Anyway) - 门尼');
    expect(extracted?.videoZone).toBe('Music');

    const attributedSong = classifyTrackMusicByRules({
      platform: 'youtube',
      trackId: 'yt_attr_1',
      title: '某个剪辑标题完全没写歌名',
      artists: ['路人频道'],
      durationMs: 237_000,
      videoMusicAttribution: extracted?.musicAttribution,
      videoZone: extracted?.videoZone,
    });
    expect(attributedSong.verdict).toBe('MUSIC');
    expect(attributedSong.reason).toContain('种种可是 (Anyway) - 门尼');

    // Hard non-music title (reaction/tutorial) still overrides music attribution card
    const reactionWithMusicCard = classifyTrackMusicByRules({
      platform: 'youtube',
      trackId: 'yt_react_card',
      title: 'Reaction to 门尼《种种可是》初听反应',
      artists: ['React Channel'],
      durationMs: 420_000,
      videoMusicAttribution: '种种可是 (Anyway) - 门尼',
    });
    expect(reactionWithMusicCard.verdict).toBe('NON_MUSIC');

    // 3. YouTube Category=Music / Topic tags & Bilibili sub-zones
    const ytCategoryMusic = classifyTrackMusicByRules({
      platform: 'youtube',
      trackId: 'yt_cat10',
      title: '夜色温柔',
      artists: ['独立厂牌'],
      durationMs: 210_000,
      videoZone: 'Music',
      videoTags: ['Pop music', 'Music of Asia'],
    });
    expect(ytCategoryMusic.verdict).toBe('MUSIC');

    const biliReviewZone = classifyTrackMusicByRules({
      platform: 'bilibili',
      trackId: 'BV1review1',
      title: '为什么这首歌这么耐听',
      artists: ['音乐UP'],
      durationMs: 480_000,
      videoZone: '乐评盘点',
    });
    expect(biliReviewZone.verdict).toBe('NON_MUSIC');
    expect(biliReviewZone.category).toBe('commentary');

    // 4. End-to-end InnerTube /next enrichment during /api/music-purifier/scan for an ambiguous 11-char YT ID
    const prevYtBase = process.env.YOUTUBE_API_BASE;
    const mockNextServer = http.createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(mockNextPayload));
    });
    const ytMockBase = await listenHttpServer(mockNextServer);
    process.env.YOUTUBE_API_BASE = ytMockBase;
    try {
      const mockYtAdapter: MusicPlatformAdapter<YouTubeCredentials> = {
        platform: 'youtube',
        checkAuthHealth: async () => ({ status: 'ACTIVE', message: 'ok' }),
        listUserPlaylists: async () => [{ id: 'PL1', name: 'Mixed', trackCount: 1, editable: true }],
        getPlaylistFingerprint: async () => 'fp',
        getPlaylistTracks: async () => [
          {
            platform: 'youtube',
            trackId: 'AbCdEf12345', // valid 11-char YouTube ID, ambiguous title
            title: '夜晚的灯火',
            artists: ['普通频道'],
            channelName: '普通频道',
            durationMs: 237_000,
          },
        ],
        searchByIsrc: async () => new Map(),
        searchTracks: async () => [],
        addTracks: async () => {},
      };
      const bundle = await createTestBundle(new AdapterRegistry({ youtube: mockYtAdapter as never }));
      const accRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/accounts/youtube/connect',
        payload: { displayName: 'YT', mode: 'public_only' },
      });
      const acc = accRes.json<{ id: string }>();
      const scanRes = await bundle.app.inject({
        method: 'POST',
        url: '/api/music-purifier/scan',
        payload: { accountId: acc.id, playlistId: 'PL1', useAi: false },
      });
      expect(scanRes.statusCode).toBe(200);
      const data = scanRes.json<MusicPurifyScanResponseDto>();
      expect(data.musicCount).toBe(1);
      expect(data.items[0]?.classification.verdict).toBe('MUSIC');
      expect(data.items[0]?.classification.reason).toContain('种种可是 (Anyway) - 门尼');
    } finally {
      if (prevYtBase === undefined) delete process.env.YOUTUBE_API_BASE;
      else process.env.YOUTUBE_API_BASE = prevYtBase;
    }
  });

  it('runs hybrid Rule + AI batch scan, preserves MANUAL overrides, skips non-music in sync, and extracts standalone music playlist', async () => {
    const mixedSourceTracks: CanonicalTrack[] = [
      {
        platform: 'youtube',
        trackId: 'yt_song_1',
        title: '周杰伦 - 晴天 Official MV',
        artists: ['杰威尔音乐'],
        channelName: '杰威尔音乐 JVR Music',
        durationMs: 269_000,
      },
      {
        platform: 'youtube',
        trackId: 'yt_ambig_music',
        title: '夏夜海风',
        artists: ['Indie Creator'],
        channelName: 'Indie Creator',
        durationMs: 215_000,
      },
      {
        platform: 'youtube',
        trackId: 'yt_ambig_talk',
        title: '为什么大家都在听老歌',
        artists: ['随便聊聊'],
        channelName: '随便聊聊',
        durationMs: 520_000,
      },
      {
        platform: 'youtube',
        trackId: 'yt_vlog_1',
        title: '周末京都探店 Vlog 日常记录',
        artists: ['Traveler'],
        channelName: 'Traveler',
        durationMs: 680_000,
      },
    ];

    const createdPlaylists: Array<{ id: string; name: string; tracks: string[] }> = [];
    const targetAddedTrackIds: string[] = [];

    const mockYouTubeAdapter: MusicPlatformAdapter<YouTubeCredentials> = {
      platform: 'youtube',
      checkAuthHealth: async () => ({ status: 'ACTIVE', message: 'ok' }),
      listUserPlaylists: async (): Promise<PlaylistSummary[]> => [
        { id: 'LL', name: 'Liked Videos', trackCount: mixedSourceTracks.length, editable: false },
      ],
      getPlaylistFingerprint: async () => 'yt-fp',
      getPlaylistTracks: async (_acc, plId) => {
        if (plId === 'LL') return mixedSourceTracks;
        const found = createdPlaylists.find((p) => p.id === plId);
        return (found?.tracks ?? []).map((id) => ({
          platform: 'youtube',
          trackId: id,
          title: id,
          artists: ['Artist'],
        }));
      },
      searchByIsrc: async () => new Map(),
      searchTracks: async () => [],
      addTracks: async (_acc, plId, trackIds) => {
        const found = createdPlaylists.find((p) => p.id === plId);
        if (found) found.tracks.push(...trackIds);
      },
      createPlaylist: async (_acc, params) => {
        const id = `PL_PURE_${createdPlaylists.length + 1}`;
        createdPlaylists.push({ id, name: params.name, tracks: [] });
        return { id, name: params.name, trackCount: 0, editable: true };
      },
    };

    const mockYtmTargetAdapter: MusicPlatformAdapter<YouTubeMusicCredentials> = {
      platform: 'youtube_music',
      checkAuthHealth: async () => ({ status: 'ACTIVE', message: 'ok' }),
      listUserPlaylists: async () => [
        { id: 'PL_DST', name: 'Clean Music Target', trackCount: 0, editable: true },
      ],
      getPlaylistFingerprint: async () => 'ytm-fp',
      getPlaylistTracks: async () => [],
      searchByIsrc: async () => new Map(),
      searchTracks: async (_acc, q) => [
        {
          platform: 'youtube_music',
          trackId: `ytm_${q.title}`,
          title: q.title,
          artists: q.artists.length > 0 ? q.artists : ['Artist'],
          durationMs: 240_000,
        },
      ],
      addTracks: async (_acc, _plId, ids) => {
        targetAddedTrackIds.push(...ids);
      },
    };

    // Mock OpenAI-compatible endpoint classifying the 2 ambiguous tracks
    let llmCallCount = 0;
    const llmServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        llmCallCount += 1;
        const parsed = JSON.parse(body) as {
          messages?: Array<{ role: string; content: string }>;
        };
        const userMsg = parsed.messages?.find((m) => m.role === 'user')?.content ?? '{}';
        const userPayload = JSON.parse(userMsg) as {
          items?: Array<{ index: number; title: string }>;
        };
        const results = (userPayload.items ?? []).map((it) => {
          if (it.title.includes('夏夜海风') || it.title.includes('晴天')) {
            return {
              index: it.index,
              verdict: 'MUSIC',
              confidence: 0.91,
              category: 'song',
              reason: '原创音乐单曲',
            };
          }
          return {
            index: it.index,
            verdict: 'NON_MUSIC',
            confidence: 0.94,
            category: 'commentary',
            reason: '音乐文化话题杂谈视频',
          };
        });
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({ results }),
                },
              },
            ],
          }),
        );
      });
    });
    const llmBaseUrl = await listenHttpServer(llmServer);

    const adapters = new AdapterRegistry({
      youtube: mockYouTubeAdapter as never,
      youtube_music: mockYtmTargetAdapter as never,
    });
    const bundle = await createTestBundle(adapters);

    // Configure AI settings to use our mock OpenAI server
    const aiRes = await bundle.app.inject({
      method: 'PUT',
      url: '/api/settings/ai',
      payload: {
        mode: 'openai_compatible',
        baseUrl: `${llmBaseUrl}/v1`,
        apiKey: 'test-key',
        model: 'mock-music-judge',
        confidenceThreshold: 0.85,
      },
    });
    expect(aiRes.statusCode).toBe(200);

    // Create source YouTube account & target YT Music account
    const srcAccRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/accounts/youtube/connect',
      payload: { displayName: 'My YouTube', mode: 'public_only' },
    });
    expect(srcAccRes.statusCode).toBe(201);
    const srcAcc = srcAccRes.json<{ id: string }>();

    const dstAccRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/accounts/youtubemusic',
      payload: { displayName: 'My YTM', mode: 'public_only' },
    });
    expect(dstAccRes.statusCode).toBe(201);
    const dstAcc = dstAccRes.json<{ id: string }>();

    // 1. Scan playlist via /api/music-purifier/scan
    const scanRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/music-purifier/scan',
      payload: {
        accountId: srcAcc.id,
        playlistId: 'LL',
        playlistName: 'Liked Videos',
        useAi: true,
      },
    });
    expect(scanRes.statusCode).toBe(200);
    const scan = scanRes.json<MusicPurifyScanResponseDto>();
    expect(scan.total).toBe(4);
    expect(scan.musicCount).toBe(2); // yt_song_1 (RULE) + yt_ambig_music (AI)
    expect(scan.nonMusicCount).toBe(2); // yt_vlog_1 (RULE) + yt_ambig_talk (AI)
    expect(scan.aiUsed).toBe(true);
    expect(scan.aiClassifiedCount).toBe(2);
    expect(llmCallCount).toBe(1);

    // 2. Manual override on yt_ambig_talk -> flip to MUSIC and verify forceReclassify preserves MANUAL
    const ovRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/music-purifier/override',
      payload: {
        overrides: [
          {
            platform: 'youtube',
            trackId: 'yt_ambig_talk',
            verdict: 'MUSIC',
            reason: '我自己要保留这一条',
          },
        ],
      },
    });
    expect(ovRes.statusCode).toBe(200);
    const ov = ovRes.json<MusicPurifyOverrideResultDto>();
    expect(ov.updated).toBe(1);

    const rescanRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/music-purifier/scan',
      payload: {
        accountId: srcAcc.id,
        playlistId: 'LL',
        useAi: true,
        forceReclassify: true,
      },
    });
    expect(rescanRes.statusCode).toBe(200);
    const rescan = rescanRes.json<MusicPurifyScanResponseDto>();
    const manualItem = rescan.items.find((i) => i.track.trackId === 'yt_ambig_talk');
    expect(manualItem?.classification.source).toBe('MANUAL');
    expect(manualItem?.classification.verdict).toBe('MUSIC');

    // Flip yt_ambig_talk back to NON_MUSIC for sync exclusion test
    await bundle.app.inject({
      method: 'POST',
      url: '/api/music-purifier/override',
      payload: {
        overrides: [{ platform: 'youtube', trackId: 'yt_ambig_talk', verdict: 'NON_MUSIC' }],
      },
    });

    // 3. Extract verified pure music items to a standalone same-platform YouTube playlist
    const extractRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/music-purifier/extract',
      payload: {
        sourceAccountId: srcAcc.id,
        sourcePlaylistId: 'LL',
        targetAccountId: srcAcc.id,
        createNewPlaylist: true,
        newPlaylistName: 'My Pure Music Only',
        trackIds: ['yt_song_1', 'yt_ambig_music'],
      },
    });
    expect(extractRes.statusCode).toBe(200);
    const extracted = extractRes.json<MusicPurifyExtractResultDto>();
    expect(extracted.createdNewPlaylist).toBe(true);
    expect(extracted.samePlatformDirect).toBe(true);
    expect(extracted.addedCount).toBe(2);
    expect(createdPlaylists[0]?.tracks).toEqual(['yt_song_1', 'yt_ambig_music']);

    // 4. Create Sync Rule with skipNonMusic: true -> must skip both NON_MUSIC videos and sync only the 2 MUSIC items
    const ruleRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/rules',
      payload: {
        name: 'YT Liked -> YTM Pure Music',
        sourceAccountId: srcAcc.id,
        sourcePlaylistId: 'LL',
        targetAccountId: dstAcc.id,
        targetPlaylistId: 'PL_DST',
        syncMode: 'APPEND_ONLY',
        versionPolicy: 'PREFER_STUDIO',
        skipNonMusic: true,
        enabled: true,
      },
    });
    expect(ruleRes.statusCode).toBe(201);
    const rule = ruleRes.json<{ id: string; skipNonMusic: boolean }>();
    expect(rule.skipNonMusic).toBe(true);

    const syncRes = await bundle.app.inject({
      method: 'POST',
      url: `/api/rules/${rule.id}/sync`,
      payload: { force: true },
    });
    expect(syncRes.statusCode).toBe(200);
    const run = syncRes.json<SyncRunDto>();
    expect(run.skippedCount).toBe(2); // yt_vlog_1 + yt_ambig_talk excluded!
    expect(run.addedCount).toBe(2); // only yt_song_1 + yt_ambig_music synced!
    expect(targetAddedTrackIds).toHaveLength(2);
  });
});
