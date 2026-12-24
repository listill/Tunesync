import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildServer, type ServerBundle } from './app.js';
import { isAllowedCoverProxyUrl } from './core/dashboard-home.js';
import {
  buildIntroQuiz,
  buildOnThisDay,
  extractPoeticLyricQuotes,
} from './core/dashboard-delights.js';
import { classifyArtistVocalGender } from './core/artist-vocal-gender.js';
import { synthesizeWebLinerNote } from './core/music-encyclopedia.js';
import { encryptJson } from './db/crypto.js';
import { platformAccounts, syncRules, syncTrackMappings, trackCatalogCache } from './db/index.js';

const tempDirs: string[] = [];
const bundles: ServerBundle[] = [];

async function createTestBundle(): Promise<ServerBundle> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunesync-dashboard-home-test-'));
  tempDirs.push(dir);
  const bundle = await buildServer({
    dataDir: dir,
    enableScheduler: false,
    logger: false,
  });
  bundles.push(bundle);
  return bundle;
}

afterEach(async () => {
  while (bundles.length > 0) {
    const b = bundles.pop();
    if (b) await b.app.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Music Home (Dashboard Redesign)', () => {
  it('enforces SSRF-safe CDN allowlist on cover proxy URLs', () => {
    expect(isAllowedCoverProxyUrl('https://p1.music.126.net/abc/123.jpg')).toBe(true);
    expect(isAllowedCoverProxyUrl('https://y.gtimg.cn/music/photo_new/T002R300x300M000abc.jpg')).toBe(
      true,
    );
    expect(isAllowedCoverProxyUrl('https://i.scdn.co/image/ab67616d0000b273123')).toBe(true);
    expect(isAllowedCoverProxyUrl('https://is1-ssl.mzstatic.com/image/thumb/a.jpg')).toBe(true);

    expect(isAllowedCoverProxyUrl('http://127.0.0.1:3000/api/health')).toBe(false);
    expect(isAllowedCoverProxyUrl('http://localhost:8080/secret')).toBe(false);
    expect(isAllowedCoverProxyUrl('http://192.168.1.1/admin')).toBe(false);
    expect(isAllowedCoverProxyUrl('https://evil.example.com/cover.jpg')).toBe(false);
    expect(isAllowedCoverProxyUrl('file:///etc/passwd')).toBe(false);
  });

  it('computes Music Passport, Time Capsule, and Daily Liner Notes from real SQLite library data', async () => {
    const bundle = await createTestBundle();
    const now = Date.now();

    bundle.ctx.db
      .insert(platformAccounts)
      .values([
        {
          id: 'acc-ne',
          userId: 'default',
          platform: 'netease',
          displayName: '我的网易云',
          authMode: 'cookie',
          credentialsEncrypted: encryptJson({ cookie: 'a=1' }, bundle.ctx.dataDir),
          healthStatus: 'ACTIVE',
          createdAt: now,
        },
        {
          id: 'acc-qq',
          userId: 'default',
          platform: 'qqmusic',
          displayName: '我的 QQ',
          authMode: 'cookie',
          credentialsEncrypted: encryptJson({ cookie: 'b=2' }, bundle.ctx.dataDir),
          healthStatus: 'ACTIVE',
          createdAt: now,
        },
      ])
      .run();

    bundle.ctx.db
      .insert(syncRules)
      .values({
        id: 'rule-1',
        userId: 'default',
        name: 'NE -> QQ',
        sourceAccountId: 'acc-ne',
        sourcePlaylistId: 'pl-1',
        sourcePlaylistName: 'Favs',
        targetAccountId: 'acc-qq',
        targetPlaylistId: 'pl-2',
        targetPlaylistName: 'Favs QQ',
        syncMode: 'APPEND_ONLY',
        versionPolicy: 'PREFER_STUDIO',
        enabled: true,
        pollIntervalMinutes: 60,
        createdAt: now,
      })
      .run();

    const sampleTracks = [
      {
        key: 'netease:t1',
        platform: 'netease',
        trackId: 't1',
        title: '晴天',
        artists: ['周杰伦'],
        album: '叶惠美',
        releaseDate: '2003-07-31',
        durationMs: 269_000,
        coverUrl: 'https://p1.music.126.net/a.jpg',
      },
      {
        key: 'netease:t2',
        platform: 'netease',
        trackId: 't2',
        title: '七里香',
        artists: ['周杰伦'],
        album: '七里香',
        releaseDate: '2004-08-03',
        durationMs: 299_000,
        coverUrl: 'https://p1.music.126.net/b.jpg',
      },
      {
        key: 'netease:t3',
        platform: 'netease',
        trackId: 't3',
        title: '江南',
        artists: ['林俊杰'],
        album: '第二天堂',
        releaseDate: '2004-06-04',
        durationMs: 267_000,
        coverUrl: 'https://p1.music.126.net/c.jpg',
      },
      {
        key: 'netease:t4',
        platform: 'netease',
        trackId: 't4',
        title: '海阔天空',
        artists: ['Beyond'],
        album: '乐与怒',
        releaseDate: '1993-05-14',
        durationMs: 326_000,
        coverUrl: 'https://p1.music.126.net/d.jpg',
      },
    ];

    for (const tr of sampleTracks) {
      bundle.ctx.db
        .insert(trackCatalogCache)
        .values({
          cacheKey: tr.key,
          platform: tr.platform,
          trackId: tr.trackId,
          title: tr.title,
          artistsJson: JSON.stringify(tr.artists),
          album: tr.album,
          releaseDate: tr.releaseDate,
          durationMs: tr.durationMs,
          coverUrl: tr.coverUrl,
          versionType: 'STUDIO',
          classifierSource: 'RULE',
          versionConfidence: 0.95,
          updatedAt: now,
        })
        .run();

      bundle.ctx.db
        .insert(syncTrackMappings)
        .values({
          id: `map-${tr.trackId}`,
          ruleId: 'rule-1',
          sourceTrackKey: tr.key,
          targetTrackKey: tr.key,
          status: 'SYNCED',
          matchScore: 1,
          lastSyncedAt: now,
        })
        .run();
    }

    const res = await bundle.app.inject({
      method: 'GET',
      url: '/api/dashboard/home?shuffle=0&locale=zh',
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();

    expect(body.passport.totalTracks).toBe(4);
    expect(body.passport.totalArtists).toBe(3);
    expect(body.passport.totalDurationMs).toBe(269_000 + 299_000 + 267_000 + 326_000);
    expect(body.passport.topArtists[0].name).toBe('周杰伦');
    expect(body.passport.topArtists[0].trackCount).toBe(2);
    expect(body.passport.oldestTrack.year).toBe(1993);
    expect(body.passport.oldestTrack.title).toBe('海阔天空');
    expect(body.passport.mosaicCovers).toHaveLength(4);
    expect(body.passport.dailySpotlight).toBeDefined();
    expect(body.passport.dailySpotlight.editionNumber).toBeGreaterThanOrEqual(1);
    expect(body.passport.dailySpotlight.totalLenses).toBeGreaterThanOrEqual(3);
    expect(body.passport.dailySpotlight.headlineZh.length).toBeGreaterThan(0);
    expect(body.timeCapsule).toHaveLength(4);
    expect(body.linerNote).not.toBeNull();
    expect(body.linerNote.source).toBe('local');
    expect(body.linerNote.needsAiEnrich).toBe(true);
    expect(body.onThisDay).toBeDefined();
    expect(body.introQuiz).not.toBeNull();
    expect(body.introQuiz.options).toHaveLength(4);
    expect(body.introQuiz.options.some((o: { key: string }) => o.key === body.introQuiz.answerKey)).toBe(true);
    expect(body.lightStatus.scheduledRulesCount).toBe(1);

    // Bonus intro quiz endpoint rotates to a fresh round and supports mode param
    const quizRes = await bundle.app.inject({
      method: 'GET',
      url: `/api/dashboard/intro-quiz?round=1&mode=title&excludeKey=${encodeURIComponent(body.introQuiz.answerKey)}`,
    });
    expect(quizRes.statusCode).toBe(200);
    expect(quizRes.json().quiz).not.toBeNull();
    expect(quizRes.json().quiz.questionType).toBe('guess_title');
    expect(quizRes.json().quiz.answerKey).not.toBe(body.introQuiz.answerKey);

    // Hard intro quiz modes: guess_artist returns 4 distinct peer artists without bilingual OST leaks,
    // and guess_title triggers same-artist challenges when an artist has 4+ tracks
    const makeEntry = (
      id: string,
      title: string,
      artist: string,
      releaseDate: string,
    ) => ({
      dto: {
        cacheKey: `netease:${id}`,
        platform: 'netease' as const,
        trackId: id,
        title,
        artists: [artist],
        album: `${title} 专辑`,
        releaseDate,
        coverUrl: `https://example.com/${id}.jpg`,
        versionType: 'STUDIO' as const,
        classifierSource: 'RULE' as const,
        versionConfidence: 0.95,
        updatedAt: now,
        isDead: false,
        rules: [],
        mappedPlatforms: ['netease' as const],
        mappings: [],
        otherVersions: [],
        tags: [],
        starred: false,
        archived: false,
        language: 'zh' as const,
        decade: '2010s' as const,
      },
      memberKeys: new Set([`netease:${id}`]),
      ruleIds: new Set<string>(),
      accountIds: new Set<string>(),
      platforms: new Set(['netease' as const]),
      versionTypes: new Set(['STUDIO' as const]),
      searchHaystack: `${title} ${artist}`,
      normalizedArtists: new Set([artist.toLowerCase()]),
      normalizedAlbum: `${title} 专辑`,
    });

    const richLibrary = [
      makeEntry('z1', '绽放', '张杰', '2024-05-01'),
      makeEntry('z2', '逆战', '张杰', '2012-03-01'),
      makeEntry('z3', '天下', '张杰', '2008-09-01'),
      makeEntry('z4', '着魔', '张杰', '2011-08-01'),
      makeEntry('l1', '江南', '林俊杰', '2004-06-04'),
      makeEntry('l2', '修炼爱情', '林俊杰', '2013-03-13'),
      makeEntry('j1', '晴天', '周杰伦', '2003-07-31'),
      makeEntry('j2', '搁浅', '周杰伦', '2004-08-03'),
      makeEntry('e1', '富士山下', '陈奕迅', '2006-11-23'),
      makeEntry('e2', '十年', '陈奕迅', '2003-04-01'),
      makeEntry('ost1', 'Legends Never Die 传奇永不熄', '英雄联盟', '2017-09-14'),
    ];

    const artistRound = buildIntroQuiz('u1', richLibrary, '2026-12-14', 1, undefined, 'artist');
    expect(artistRound).not.toBeNull();
    expect(artistRound!.questionType).toBe('guess_artist');
    const optionArtists = new Set(artistRound!.options.map((o) => o.primaryArtist));
    expect(optionArtists.size).toBe(4);
    expect(optionArtists.has('英雄联盟')).toBe(false);

    // Vocal gender parity: a female answer (e.g. 田馥甄) must be paired with female distractors
    // rather than leaking via 3 male singers + 1 female singer
    const mixedGenderLibrary = [
      makeEntry('f1', '小幸运', '田馥甄', '2015-07-10'),
      makeEntry('f2', '魔鬼中的天使', '田馥甄', '2011-09-02'),
      makeEntry('f3', '勇气', '梁静茹', '2000-08-02'),
      makeEntry('f4', '遇见', '孙燕姿', '2003-08-22'),
      makeEntry('f5', '倒带', '蔡依林', '2004-02-27'),
      makeEntry('m1', '成都', '赵雷', '2016-10-24'),
      makeEntry('m2', '江南', '林俊杰', '2004-06-04'),
      makeEntry('m3', '年少有为', '李荣浩', '2018-07-19'),
      makeEntry('m4', '晴天', '周杰伦', '2003-07-31'),
    ];
    for (let r = 0; r < 12; r += 1) {
      const roundQuiz = buildIntroQuiz('u1', mixedGenderLibrary, '2026-12-15', r, undefined, 'artist');
      expect(roundQuiz).not.toBeNull();
      const answerGender = classifyArtistVocalGender(roundQuiz!.answer.artists);
      expect(answerGender === 'female' || answerGender === 'male').toBe(true);
      for (const opt of roundQuiz!.options) {
        expect(classifyArtistVocalGender(opt.primaryArtist)).toBe(answerGender);
      }
    }

    // Across a few title rounds, same-artist hard rounds should appear with all 4 options by the same artist
    const titleRounds = Array.from({ length: 8 }, (_, idx) =>
      buildIntroQuiz('u1', richLibrary, '2026-12-14', idx, undefined, 'title'),
    ).filter((r): r is NonNullable<typeof r> => Boolean(r));
    expect(titleRounds.every((r) => r.questionType === 'guess_title')).toBe(true);
    const sameArtistRound = titleRounds.find((r) => r.sameArtistChallenge);
    expect(sameArtistRound).toBeDefined();
    expect(
      new Set(sameArtistRound!.options.map((o) => o.primaryArtist)).size,
    ).toBe(1);

    // Poetic lyric quote extractor filters out credits and pairs real lines cleanly
    const quotes = extractPoeticLyricQuotes(
      [
        '[00:00.00]作词 : 方文山',
        '[00:01.00]作曲 : 周杰伦',
        '[00:15.00]故事的小黄花',
        '[00:18.00]从出生那年就飘着',
        '[00:22.00]童年的荡秋千',
        '[00:26.00]随记忆一直晃到现在',
      ].join('\n'),
      null,
      null,
    );
    expect(quotes.length).toBeGreaterThan(0);
    expect(quotes[0]!.lines.join(' ')).not.toContain('作词');
    expect(quotes[0]!.lines.join(' ')).toContain('故事的小黄花');

    // On This Day matches exact release anniversaries accurately
    const exactAnniv = buildOnThisDay(
      [
        {
          dto: {
            cacheKey: 'netease:t1',
            platform: 'netease',
            trackId: 't1',
            title: '晴天',
            artists: ['周杰伦'],
            album: '叶惠美',
            releaseDate: '2003-07-31',
            versionType: 'STUDIO',
            classifierSource: 'RULE',
            versionConfidence: 0.95,
            updatedAt: now,
            isDead: false,
            rules: [],
            mappedPlatforms: ['netease'],
            mappings: [],
            otherVersions: [],
            tags: [],
            starred: false,
            archived: false,
            language: 'zh',
            decade: '2000s',
          },
          memberKeys: new Set(['netease:t1']),
          ruleIds: new Set(),
          accountIds: new Set(),
          platforms: new Set(['netease']),
          versionTypes: new Set(['STUDIO']),
          searchHaystack: '晴天 周杰伦',
          normalizedArtists: new Set(['周杰伦']),
          normalizedAlbum: '叶惠美',
        },
      ],
      '2026-07-31',
    );
    expect(exactAnniv.mode).toBe('exact_day');
    expect(exactAnniv.items).toHaveLength(1);
    expect(exactAnniv.items[0]!.yearsAgo).toBe(23);

    // Random lens jump with excludeLens always switches away from current category
    const lensRes = await bundle.app.inject({
      method: 'GET',
      url: `/api/dashboard/home?shuffle=0&lens=428191&excludeLens=${encodeURIComponent(body.passport.dailySpotlight.kind)}&locale=zh`,
    });
    expect(lensRes.statusCode).toBe(200);
    expect(lensRes.json().passport.dailySpotlight.kind).not.toBe(
      body.passport.dailySpotlight.kind,
    );

    // Synthesizing web encyclopedia liner notes works across rotating angles
    const webNote = synthesizeWebLinerNote(
      body.linerNote.track,
      {
        angle: 'album_story',
        entityKind: 'album',
        pageTitle: '叶惠美',
        extract: '《叶惠美》是周杰伦第四张录音室专辑，发行于2003年7月31日，获得第15届金曲奖最佳流行音乐演唱专辑奖。',
        focusedSnippet: '《叶惠美》是周杰伦第四张录音室专辑，发行于2003年7月31日。',
        highlightFact: '该专辑获得第15届金曲奖最佳流行音乐演唱专辑奖。',
        sourceName: '维基百科',
        sourceUrl: 'https://zh.wikipedia.org/wiki/%E5%8F%B6%E6%83%A0%E7%BE%8E',
        wikiLang: 'zh',
      },
      'zh',
    );
    expect(webNote.category).toBe('album_story');
    expect(webNote.sourceName).toBe('维基百科');
    expect(webNote.sourceUrl).toContain('zh.wikipedia.org');
    expect(webNote.story).toContain('叶惠美');

    // Flipping liner note persists and rotates to another track
    const flipRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/dashboard/liner-note',
      payload: { forceNext: true, locale: 'zh' },
    });
    expect(flipRes.statusCode).toBe(200);
    const flippedZh = flipRes.json().linerNote;
    expect(flippedZh).not.toBeNull();
    expect(flippedZh.headline.length).toBeGreaterThan(0);

    // Switching language to English stays locked to the exact same active track & translates cleanly
    const enHomeRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/dashboard/home?shuffle=0&locale=en',
    });
    expect(enHomeRes.statusCode).toBe(200);
    const enHomeNote = enHomeRes.json().linerNote;
    expect(enHomeNote).not.toBeNull();
    expect(enHomeNote.track.key).toBe(flippedZh.track.key);
    expect(enHomeNote.needsAiEnrich).toBe(true);

    const enGenRes = await bundle.app.inject({
      method: 'POST',
      url: '/api/dashboard/liner-note',
      payload: { forceNext: false, locale: 'en' },
    });
    expect(enGenRes.statusCode).toBe(200);
    expect(enGenRes.json().linerNote.track.key).toBe(flippedZh.track.key);

    // Switching back to Chinese returns the cached Chinese note for the exact same track
    const zhBackRes = await bundle.app.inject({
      method: 'GET',
      url: '/api/dashboard/home?shuffle=0&locale=zh',
    });
    expect(zhBackRes.statusCode).toBe(200);
    expect(zhBackRes.json().linerNote.track.key).toBe(flippedZh.track.key);
    expect(zhBackRes.json().linerNote.id).toBe(flippedZh.id);

    // Cover proxy rejects unsafe host cleanly with 400
    const badProxy = await bundle.app.inject({
      method: 'GET',
      url: '/api/dashboard/cover-proxy?url=http%3A%2F%2F127.0.0.1%3A3000%2Fapi%2Fhealth',
    });
    expect(badProxy.statusCode).toBe(400);
  });

  it('draws from the full library with artist-balanced sampling and zero repeats across 60 rounds', () => {
    const now = Date.now();
    const makeEntry = (id: string, title: string, artist: string, hasPreview: boolean) => ({
      dto: {
        cacheKey: `netease:${id}`,
        platform: 'netease' as const,
        trackId: id,
        title,
        artists: [artist],
        album: `${artist} Album`,
        releaseDate: '2018-06-01',
        coverUrl: `https://example.com/${id}.jpg`,
        ...(hasPreview ? { previewUrl: `https://example.com/${id}.mp3` } : {}),
        versionType: 'STUDIO' as const,
        classifierSource: 'RULE' as const,
        versionConfidence: 0.95,
        updatedAt: now,
        isDead: false,
        rules: [],
        mappedPlatforms: ['netease' as const],
        mappings: [],
        otherVersions: [],
        tags: [],
        starred: false,
        archived: false,
        language: 'zh' as const,
        decade: '2010s' as const,
      },
      memberKeys: new Set([`netease:${id}`]),
      ruleIds: new Set<string>(),
      accountIds: new Set<string>(),
      platforms: new Set(['netease' as const]),
      versionTypes: new Set(['STUDIO' as const]),
      searchHaystack: `${title} ${artist}`,
      normalizedArtists: new Set([artist.toLowerCase()]),
      normalizedAlbum: `${artist} Album`,
    });

    // 1 mega-artist with 120 tracks (all having previewUrl) + 29 diverse artists with 6 tracks each (no previewUrl)
    // Previously the top-140 rankQuality slice trapped 90% of quizzes inside the mega-artist!
    const largeLib = [];
    for (let i = 0; i < 120; i += 1) {
      largeLib.push(makeEntry(`mega-${i}`, `热门曲目 ${i}`, '周杰伦', true));
    }
    for (let a = 1; a <= 29; a += 1) {
      for (let t = 0; t < 6; t += 1) {
        largeLib.push(makeEntry(`a${a}-t${t}`, `独立单曲 ${a}-${t}`, `独立音乐人${a}`, false));
      }
    }

    const recentKeys: string[] = [];
    const recentArtists: string[] = [];
    const seenKeys = new Set<string>();
    const seenArtists = new Set<string>();
    let backToBackSameArtist = 0;
    let prevArtist = '';

    for (let r = 0; r < 60; r += 1) {
      const quiz = buildIntroQuiz(
        'u1',
        largeLib,
        '2026-12-24',
        r,
        recentKeys[0],
        'mixed',
        { excludeKeys: recentKeys, recentArtists },
      );
      expect(quiz).not.toBeNull();
      seenKeys.add(quiz!.answerKey);
      const primaryArtist = (quiz!.answer.artists[0] || '').trim().toLowerCase();
      seenArtists.add(primaryArtist);
      if (prevArtist && primaryArtist === prevArtist) {
        backToBackSameArtist += 1;
      }
      prevArtist = primaryArtist;
      recentKeys.unshift(quiz!.answerKey);
      recentArtists.unshift(primaryArtist);
    }

    // All 60 rounds must be 100% distinct songs (0 repeats), broad artist spread, and zero back-to-back repeats
    expect(seenKeys.size).toBe(60);
    expect(seenArtists.size).toBeGreaterThanOrEqual(20);
    expect(backToBackSameArtist).toBe(0);
  });
});
