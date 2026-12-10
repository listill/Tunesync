import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildServer } from './app.js';
import { MCP_TOOL_COUNT } from './core/mcp-server.js';
import {
  extractBilibiliMidFromInput,
  extractYouTubeChannelFromInput,
  formatCreatorFeedPlaylistId,
  parseCreatorFeedPlaylistId,
} from './core/video-creator-feed.js';
import {
  extractBilibiliSpaceCollectionRef,
  inferParentArtistAndAlbum,
  isLikelyNonMusicChapter,
  parseChaptersFromDescription,
  parseTimestampToMs,
  parseVideoChapters,
} from './core/video-chapters.js';

describe('Phase 8: Video Music Ecosystem Deepening & 46-Tool MCP Parity', () => {
  let tmpDir: string;
  let mockServer: http.Server;
  let mockBaseUrl: string;
  const origBiliBase = process.env.BILIBILI_API_BASE;
  const origYtBase = process.env.YOUTUBE_API_BASE;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-phase8-'));

    mockServer = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');

      // Mock Bilibili nav / WBI keys
      if (url.pathname === '/x/web-interface/nav') {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              isLogin: true,
              mid: 888001,
              uname: 'TestBiliUser',
              wbi_img: {
                img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
              },
            },
          }),
        );
        return;
      }

      if (url.pathname === '/x/frontend/finger/spi') {
        res.end(JSON.stringify({ code: 0, data: { b_3: 'mock_b3', b_4: 'mock_b4' } }));
        return;
      }

      if (url.pathname === '/x/web-interface/card') {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              card: {
                name: '索尼音乐中国',
                face: 'https://i0.hdslb.com/bfs/face/sony.jpg',
                fans: 1200000,
                Official: { type: 1, title: '索尼音乐官方账号' },
              },
            },
          }),
        );
        return;
      }

      if (url.pathname === '/x/space/wbi/arc/search') {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              list: {
                vlist: [
                  {
                    aid: 1001,
                    bvid: 'BV1phase8test1',
                    title: '周杰伦《晴天》官方高清MV',
                    author: '索尼音乐中国',
                    mid: 40966108,
                    pic: '//i0.hdslb.com/bfs/archive/qt.jpg',
                    length: '04:29',
                  },
                  {
                    aid: 1002,
                    bvid: 'BV1phase8test2',
                    title: 'A-Lin《挚友》录音室原版音频',
                    author: '索尼音乐中国',
                    mid: 40966108,
                    pic: '//i0.hdslb.com/bfs/archive/zy.jpg',
                    length: '04:08',
                  },
                ],
              },
            },
          }),
        );
        return;
      }

      if (url.pathname === '/x/polymer/web-space/seasons_series_list') {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              items_lists: {
                seasons_list: [
                  {
                    meta: {
                      season_id: 9001,
                      mid: 3690981392124599,
                      name: '华语金曲无损合集',
                      cover: '//i0.hdslb.com/bfs/archive/col1.jpg',
                      total: 2,
                    },
                    archives: [
                      { aid: 3001, bvid: 'BV1colTrack01', title: '林俊杰 - 江南', duration: 267 },
                      { aid: 3002, bvid: 'BV1colTrack02', title: '陈奕迅 - 富士山下', duration: 259 },
                    ],
                  },
                ],
                series_list: [
                  {
                    meta: {
                      series_id: 9002,
                      mid: 3690981392124599,
                      name: '现场 Live 精选',
                      total: 1,
                    },
                    archives: [
                      { aid: 3003, bvid: 'BV1colTrack03', title: '五月天 - 倔强 (Live)', duration: 290 },
                    ],
                  },
                ],
              },
            },
          }),
        );
        return;
      }

      if (url.pathname === '/x/polymer/web-space/seasons_archives_list') {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              meta: { name: '华语金曲无损合集', cover: '//i0.hdslb.com/bfs/archive/col1.jpg', total: 2 },
              archives: [
                { aid: 3001, bvid: 'BV1colTrack01', title: '林俊杰 - 江南', duration: 267, pic: '//i0.hdslb.com/bfs/archive/jj.jpg' },
                { aid: 3002, bvid: 'BV1colTrack02', title: '陈奕迅 - 富士山下', duration: 259, pic: '//i0.hdslb.com/bfs/archive/eason.jpg' },
              ],
            },
          }),
        );
        return;
      }

      if (url.pathname === '/x/series/archives') {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              archives: [
                { aid: 3003, bvid: 'BV1colTrack03', title: '五月天 - 倔强 (Live)', duration: 290, pic: '//i0.hdslb.com/bfs/archive/mayday.jpg' },
              ],
            },
          }),
        );
        return;
      }

      if (url.pathname === '/x/web-interface/view') {
        res.end(
          JSON.stringify({
            code: 0,
            data: {
              bvid: 'BV1ab23Cd45E',
              aid: 2001,
              title: '【无损全专】周杰伦《范特西》完整专辑合集',
              desc: '经典专辑全专合集',
              pic: '//i0.hdslb.com/bfs/archive/fantasy.jpg',
              duration: 720,
              owner: { mid: 40966108, name: '索尼音乐中国' },
              pages: [
                { cid: 1, page: 1, part: '01. 爱在西元前', duration: 234 },
                { cid: 2, page: 2, part: '02. 简单爱', duration: 270 },
                { cid: 3, page: 3, part: '03. 开场白 MC', duration: 40 },
              ],
            },
          }),
        );
        return;
      }

      // Mock YouTube InnerTube endpoints
      if (url.pathname === '/youtubei/v1/navigation/resolve_url') {
        res.end(
          JSON.stringify({
            endpoint: {
              browseEndpoint: { browseId: 'UC9zY_E8mcAo_Oq772LEZq8Q' },
            },
          }),
        );
        return;
      }

      if (url.pathname === '/youtubei/v1/browse') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
        });
        req.on('end', () => {
          const parsed = JSON.parse(body || '{}') as { browseId?: string };
          if (parsed.browseId === 'UC9zY_E8mcAo_Oq772LEZq8Q') {
            res.end(
              JSON.stringify({
                metadata: {
                  channelMetadataRenderer: {
                    title: 'THE FIRST TAKE',
                    vanityChannelUrl: 'https://www.youtube.com/@The_FirstTake',
                    avatar: { thumbnails: [{ url: 'https://yt.example/tft.jpg' }] },
                  },
                },
              }),
            );
            return;
          }
          // Uploads playlist VLUU...
          res.end(
            JSON.stringify({
              contents: {
                items: [
                  {
                    playlistVideoRenderer: {
                      videoId: 'ytTFT000001',
                      title: { simpleText: 'YOASOBI - 夜に駆ける / THE FIRST TAKE' },
                      shortBylineText: {
                        runs: [
                          {
                            text: 'THE FIRST TAKE',
                            navigationEndpoint: {
                              browseEndpoint: { browseId: 'UC9zY_E8mcAo_Oq772LEZq8Q' },
                            },
                          },
                        ],
                      },
                      lengthSeconds: '264',
                      thumbnail: { thumbnails: [{ url: 'https://yt.example/yoasobi.jpg' }] },
                    },
                  },
                ],
              },
            }),
          );
        });
        return;
      }

      if (url.pathname === '/youtubei/v1/player') {
        res.end(
          JSON.stringify({
            videoDetails: {
              videoId: 'ytConcert01',
              title: 'Coldplay - Live at River Plate (Full Concert)',
              author: 'Coldplay',
              channelId: 'UCDPM_n1atn2ijUwHd0NNRQw',
              lengthSeconds: '600',
              shortDescription:
                '0:00 Intro\n1:30 Higher Power\n5:12 Fix You\n8:45 Credits',
              thumbnail: { thumbnails: [{ url: 'https://yt.example/coldplay.jpg' }] },
            },
          }),
        );
        return;
      }

      if (url.pathname === '/youtubei/v1/next') {
        res.end(JSON.stringify({}));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ error: `Unhandled mock path ${url.pathname}` }));
    });

    await new Promise<void>((resolve) => {
      mockServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = mockServer.address();
    if (!addr || typeof addr === 'string') throw new Error('Mock server bind failed');
    mockBaseUrl = `http://127.0.0.1:${addr.port}`;
    process.env.BILIBILI_API_BASE = mockBaseUrl;
    process.env.YOUTUBE_API_BASE = `${mockBaseUrl}/youtubei/v1`;
  });

  afterAll(async () => {
    if (origBiliBase === undefined) delete process.env.BILIBILI_API_BASE;
    else process.env.BILIBILI_API_BASE = origBiliBase;
    if (origYtBase === undefined) delete process.env.YOUTUBE_API_BASE;
    else process.env.YOUTUBE_API_BASE = origYtBase;

    await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parses creator feed virtual playlist IDs and extracts creator identifiers', () => {
    const biliId = formatCreatorFeedPlaylistId('bilibili', '40966108', {
      musicOnly: true,
      limit: 25,
    });
    expect(biliId).toBe('creator:40966108?musicOnly=1&limit=25');
    expect(parseCreatorFeedPlaylistId(biliId)).toEqual({
      platform: 'bilibili',
      creatorId: '40966108',
      musicOnly: true,
      limit: 25,
    });

    const ytId = formatCreatorFeedPlaylistId('youtube', 'UC9zY_E8mcAo_Oq772LEZq8Q', { limit: 15 });
    expect(ytId).toBe('channel:UC9zY_E8mcAo_Oq772LEZq8Q?limit=15');
    expect(parseCreatorFeedPlaylistId(ytId)).toEqual({
      platform: 'youtube',
      creatorId: 'UC9zY_E8mcAo_Oq772LEZq8Q',
      musicOnly: false,
      limit: 15,
    });

    expect(extractBilibiliMidFromInput('https://space.bilibili.com/40966108/video')).toBe('40966108');
    expect(extractYouTubeChannelFromInput('https://www.youtube.com/@The_FirstTake')).toMatchObject({
      handle: '@The_FirstTake',
    });
  });

  it('extracts timestamps, non-music flags, and parent artist/album context cleanly', () => {
    expect(parseTimestampToMs('03:45')).toBe(225_000);
    expect(parseTimestampToMs('1:02:10')).toBe(3_730_000);
    expect(isLikelyNonMusicChapter('Intro')).toBe(true);
    expect(isLikelyNonMusicChapter('01. 开场白 MC')).toBe(true);
    expect(isLikelyNonMusicChapter('Fix You')).toBe(false);

    expect(inferParentArtistAndAlbum('【无损全专】周杰伦《范特西》完整专辑合集')).toEqual({
      inferredArtist: '周杰伦',
      inferredAlbum: '范特西',
    });

    const chapters = parseChaptersFromDescription(
      '0:00 Intro\n01:30 Higher Power\n05:12 Fix You',
      600_000,
    );
    expect(chapters).toHaveLength(3);
    expect(chapters[0]?.durationMs).toBe(90_000);
    expect(chapters[1]?.durationMs).toBe(222_000);
    expect(chapters[2]?.durationMs).toBe(288_000);
  });

  it('parses Bilibili multi-P albums and YouTube concert chapters end-to-end', async () => {
    const biliRes = await parseVideoChapters('https://www.bilibili.com/video/BV1ab23Cd45E');
    expect(biliRes.platform).toBe('bilibili');
    expect(biliRes.mode).toBe('multi_part');
    expect(biliRes.inferredArtist).toBe('周杰伦');
    expect(biliRes.inferredAlbum).toBe('范特西');
    expect(biliRes.entries).toHaveLength(3);
    expect(biliRes.entries[0]).toMatchObject({
      title: '爱在西元前',
      artists: ['周杰伦'],
      album: '范特西',
      partNumber: 1,
      durationMs: 234_000,
      likelyNonMusic: false,
    });
    expect(biliRes.entries[2]?.likelyNonMusic).toBe(true);

    const ytRes = await parseVideoChapters('https://www.youtube.com/watch?v=ytConcert01');
    expect(ytRes.platform).toBe('youtube');
    expect(ytRes.mode).toBe('chapters');
    expect(ytRes.entries).toHaveLength(4);
    expect(ytRes.entries[0]?.likelyNonMusic).toBe(true);
    expect(ytRes.entries[1]).toMatchObject({
      title: 'Higher Power',
      artists: ['Coldplay'],
      startMs: 90_000,
      durationMs: 222_000,
      likelyNonMusic: false,
    });
    expect(ytRes.entries[3]?.likelyNonMusic).toBe(true);
  });

  it('parses Bilibili UP space collections and series (/lists) and allows switching collections', async () => {
    expect(
      extractBilibiliSpaceCollectionRef('https://space.bilibili.com/3690981392124599/lists'),
    ).toEqual({ mid: '3690981392124599' });
    expect(
      extractBilibiliSpaceCollectionRef(
        'https://space.bilibili.com/3690981392124599/lists/9001?type=season',
      ),
    ).toEqual({ mid: '3690981392124599', collectionId: '9001', collectionType: 'season' });
    expect(
      extractBilibiliSpaceCollectionRef(
        'https://space.bilibili.com/3690981392124599/channel/seriesdetail?sid=9002',
      ),
    ).toEqual({ mid: '3690981392124599', collectionId: '9002', collectionType: 'series' });

    const overviewRes = await parseVideoChapters(
      'https://space.bilibili.com/3690981392124599/lists',
    );
    expect(overviewRes.mode).toBe('collection');
    expect(overviewRes.collections).toHaveLength(2);
    expect(overviewRes.activeCollectionId).toBe('9001');
    expect(overviewRes.entries).toHaveLength(2);
    expect(overviewRes.entries[0]).toMatchObject({
      videoId: 'BV1colTrack01',
      title: '江南',
      artists: ['林俊杰'],
      durationMs: 267_000,
    });

    const switchedRes = await parseVideoChapters(
      'https://space.bilibili.com/3690981392124599/lists',
      { mode: 'collection', collectionId: '9002', collectionType: 'series' },
    );
    expect(switchedRes.activeCollectionId).toBe('9002');
    expect(switchedRes.activeCollectionType).toBe('series');
    expect(switchedRes.entries).toHaveLength(1);
    expect(switchedRes.entries[0]?.videoId).toBe('BV1colTrack03');
  });

  it('supports Creator Feed REST APIs + all 46 MCP tools with read-only enforcement', async () => {
    const server = await buildServer({
      dataDir: tmpDir,
      enableScheduler: false,
    });

    await server.app.listen({ host: '127.0.0.1', port: 0 });
    const appAddr = server.app.server.address();
    if (!appAddr || typeof appAddr === 'string') throw new Error('App listen failed');
    const appBaseUrl = `http://127.0.0.1:${appAddr.port}`;

    try {
      // Connect a Bilibili public account, YouTube public account, and QQ Music public target
      const biliAccRes = await server.app.inject({
        method: 'POST',
        url: '/api/accounts/bilibili/connect',
        payload: { displayName: 'Bili Feed', mode: 'public_only' },
      });
      expect(biliAccRes.statusCode).toBe(201);
      const biliAcc = biliAccRes.json() as { id: string };

      const ytAccRes = await server.app.inject({
        method: 'POST',
        url: '/api/accounts/youtube/connect',
        payload: { displayName: 'YT Feed', mode: 'public_only', region: 'US' },
      });
      expect(ytAccRes.statusCode).toBe(201);
      const ytAcc = ytAccRes.json() as { id: string };

      const qqAccRes = await server.app.inject({
        method: 'POST',
        url: '/api/accounts/qqmusic',
        payload: { displayName: 'QQ Target', mode: 'public_only' },
      });
      expect(qqAccRes.statusCode).toBe(201);
      const qqAcc = qqAccRes.json() as { id: string };

      // 1) Resolve Bilibili creator & YouTube @handle
      const resolveBili = await server.app.inject({
        method: 'POST',
        url: '/api/video-library/creators/resolve',
        payload: { platform: 'bilibili', input: '40966108', accountId: biliAcc.id },
      });
      expect(resolveBili.statusCode).toBe(200);
      expect(resolveBili.json()).toMatchObject({
        platform: 'bilibili',
        creatorId: '40966108',
        name: '索尼音乐中国',
        isOfficial: true,
      });

      const resolveYt = await server.app.inject({
        method: 'POST',
        url: '/api/video-library/creators/resolve',
        payload: { platform: 'youtube', input: '@The_FirstTake', accountId: ytAcc.id },
      });
      expect(resolveYt.statusCode).toBe(200);
      expect(resolveYt.json()).toMatchObject({
        platform: 'youtube',
        creatorId: 'UC9zY_E8mcAo_Oq772LEZq8Q',
        name: 'THE FIRST TAKE',
      });

      // 2) Preview creator uploads (cleaned titles)
      const uploadsRes = await server.app.inject({
        method: 'GET',
        url: `/api/video-library/creators/uploads?platform=bilibili&creatorId=40966108&accountId=${biliAcc.id}&limit=10`,
      });
      expect(uploadsRes.statusCode).toBe(200);
      const uploads = uploadsRes.json() as { total: number; items: Array<{ cleanedTitle: string }> };
      expect(uploads.total).toBe(2);
      expect(uploads.items[0]?.cleanedTitle).toContain('晴天');

      // 3) Create & list creator subscription
      const createSubRes = await server.app.inject({
        method: 'POST',
        url: '/api/video-library/subscriptions',
        payload: {
          sourceAccountId: biliAcc.id,
          creatorId: '40966108',
          creatorName: '索尼音乐中国',
          musicOnly: true,
          limit: 20,
          targetAccountId: qqAcc.id,
          targetPlaylistId: '123456',
          targetPlaylistName: '新歌追更',
          scheduleCron: '0 */6 * * *',
        },
      });
      expect(createSubRes.statusCode).toBe(201);
      expect(createSubRes.json()).toMatchObject({
        sourcePlatform: 'bilibili',
        creatorId: '40966108',
        creatorName: '索尼音乐中国',
        targetPlaylistId: '123456',
      });

      const listSubsRes = await server.app.inject({
        method: 'GET',
        url: '/api/video-library/subscriptions',
      });
      expect(listSubsRes.statusCode).toBe(200);
      expect((listSubsRes.json() as unknown[]).length).toBe(1);

      // 4) Share-link transfer parsing supports Bilibili /lists collections & YouTube chapters directly
      const linkColRes = await server.app.inject({
        method: 'POST',
        url: '/api/transfer/parse-link',
        payload: { url: 'https://space.bilibili.com/3690981392124599/lists' },
      });
      expect(linkColRes.statusCode).toBe(200);
      expect(linkColRes.json()).toMatchObject({
        detectedPlatform: 'bilibili',
        playlistName: '华语金曲无损合集',
      });
      expect((linkColRes.json() as { tracks: unknown[] }).tracks).toHaveLength(2);

      const linkYtChapters = await server.app.inject({
        method: 'POST',
        url: '/api/transfer/parse-link',
        payload: { url: 'https://www.youtube.com/watch?v=ytConcert01' },
      });
      expect(linkYtChapters.statusCode).toBe(200);
      const ytChBody = linkYtChapters.json() as {
        detectedPlatform: string;
        tracks: Array<{ title: string }>;
      };
      expect(ytChBody.detectedPlatform).toBe('youtube');
      // Intro and Credits auto-skipped as non-music chapters, keeping Higher Power & Fix You
      expect(ytChBody.tracks.map((t) => t.title)).toEqual(['Higher Power', 'Fix You']);

      // 5) Export from Bilibili creator feed cleans video titles by default, or preserves raw when cleanVideoTitles=false
      const cleanExportRes = await server.app.inject({
        method: 'POST',
        url: '/api/transfer/export',
        payload: {
          format: 'txt',
          accountId: biliAcc.id,
          playlistId: 'creator:40966108?limit=10',
          cleanVideoTitles: true,
        },
      });
      expect(cleanExportRes.statusCode).toBe(200);
      expect((cleanExportRes.json() as { content: string }).content).toContain('晴天 - 周杰伦');

      const rawExportRes = await server.app.inject({
        method: 'POST',
        url: '/api/transfer/export',
        payload: {
          format: 'txt',
          accountId: biliAcc.id,
          playlistId: 'creator:40966108?limit=10',
          cleanVideoTitles: false,
        },
      });
      expect(rawExportRes.statusCode).toBe(200);
      expect((rawExportRes.json() as { content: string }).content).toContain('官方高清MV');

      // 6) Enable MCP and verify all 46 tools over Streamable HTTP MCP transport
      const mcpToken = 'ts_mcp_phase8_test_token_123456';
      server.mcpSettings.update({ enabled: true, readOnly: false, token: mcpToken });

      const transport = new StreamableHTTPClientTransport(new URL(`${appBaseUrl}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${mcpToken}` } },
      });
      const client = new Client({ name: 'phase8-test', version: '1.0.0' });
      await client.connect(transport);
      try {
        const toolsList = await client.listTools();
        expect(toolsList.tools).toHaveLength(MCP_TOOL_COUNT);
        expect(MCP_TOOL_COUNT).toBeGreaterThanOrEqual(55);

        const toolNames = new Set(toolsList.tools.map((t) => t.name));
        for (const expectedName of [
          'scan_library_audit',
          'clean_library_audit_items',
          'confirm_library_audit_match',
          'list_video_library_items',
          'search_video_candidates',
          'replace_video_library_item',
          'block_video_creator',
          'list_creator_subscriptions',
          'create_creator_subscription',
          'parse_video_chapters',
          'organize_library_tracks',
          'auto_tag_library_tracks',
          'add_library_tracks_to_playlist',
          'list_smart_playlists',
          'preview_smart_playlist',
          'create_smart_playlist',
          'run_smart_playlist',
          'delete_smart_playlist',
          'discover_ephemeral_playlists',
          'create_ephemeral_archive',
          'get_scrobble_insights',
          'sync_scrobble_playlist',
        ]) {
          expect(toolNames.has(expectedName)).toBe(true);
        }

        // Invoke new read-only MCP tools end-to-end
        const chaptersCall = await client.callTool({
          name: 'parse_video_chapters',
          arguments: { url: 'https://www.youtube.com/watch?v=ytConcert01' },
        });
        expect(chaptersCall.isError).toBeFalsy();
        const chaptersText = (chaptersCall.content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(chaptersText).toContain('Higher Power');

        const subsCall = await client.callTool({
          name: 'list_creator_subscriptions',
          arguments: {},
        });
        expect(subsCall.isError).toBeFalsy();
        const subsText = (subsCall.content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(subsText).toContain('40966108');

        const smartListCall = await client.callTool({
          name: 'list_smart_playlists',
          arguments: {},
        });
        expect(smartListCall.isError).toBeFalsy();

        // Verify readOnly mode blocks write tools (Phase 8 & Phase 9)
        server.mcpSettings.update({ readOnly: true });
        const blockedWrite = await client.callTool({
          name: 'organize_library_tracks',
          arguments: { cacheKeys: ['qqmusic:1'], action: 'star' },
        });
        expect(blockedWrite.isError).toBe(true);
        const blockedText = (blockedWrite.content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(blockedText).toContain('MCP_READ_ONLY');

        const blockedSmart = await client.callTool({
          name: 'delete_smart_playlist',
          arguments: { ruleId: 'smart_dummy' },
        });
        expect(blockedSmart.isError).toBe(true);
        const blockedSmartText = (blockedSmart.content as Array<{ text?: string }>)[0]?.text ?? '';
        expect(blockedSmartText).toContain('MCP_READ_ONLY');
      } finally {
        await client.close();
      }
    } finally {
      await server.app.close();
    }
  });
});
