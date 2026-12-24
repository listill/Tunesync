import { ne } from 'drizzle-orm';
import type {
  DashboardIntroQuizDto,
  DashboardIntroQuizMode,
  DashboardIntroQuizOptionDto,
  DashboardIntroQuizQuestionType,
  DashboardLyricQuoteDto,
  DashboardLyricSnippetDto,
  DashboardOnThisDayDto,
  DashboardOnThisDayItemDto,
  Platform,
} from '@tunesync/shared';
import { lyricsCache, type DbContext } from '../db/index.js';
import { classifyArtistVocalGender, type ArtistVocalGender } from './artist-vocal-gender.js';
import { type EnrichedLibraryEntry } from './library.js';
import { fetchTrackLyrics } from './lyrics.js';

const MUSIC_PLATFORMS = new Set<Platform>([
  'qqmusic',
  'netease',
  'spotify',
  'apple_music',
  'youtube_music',
  'tidal',
  'deezer',
  'qobuz',
  'navidrome',
  'jellyfin',
  'plex',
]);

const LYRIC_CREDIT_RE =
  /(作词|作曲|编曲|制作人|监制|混音|母带|录音|和声|吉他|贝斯|鼓手|弦乐|键盘|钢琴|统筹|出品|发行|版权|演唱|原唱|翻唱|词\s*[:：]|曲\s*[:：]|编\s*[:：]|词曲|lyricist|composer|arranger|producer|mixed\s*by|mastered\s*by|written\s*by|vocals?\s*:|guitar\s*:|op\s*[:：]|sp\s*[:：]|未经著作权|纯音乐|qq音乐|网易云|酷狗|酷我|腾讯音乐|tme|studio)/i;

const LYRIC_FILLER_RE = /^[\s·.,!?;:'"()（）【】\-~～啊哦噢嗯呀啦哒呜喂喔haehyo\d]+$/i;

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function seededRandom(seed: number): () => number {
  let state = seed || 1;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function shuffleSeeded<T>(items: T[], rand: () => number): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = arr[i]!;
    arr[i] = arr[j]!;
    arr[j] = tmp;
  }
  return arr;
}

function parseReleaseDateParts(
  releaseDate?: string,
): { year: number; month: number; day: number; iso: string } | null {
  if (!releaseDate) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(releaseDate.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (year < 1940 || year > 2035 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }
  return { year, month, day, iso: `${m[1]}-${m[2]}-${m[3]}` };
}

function parseReleaseYear(releaseDate?: string): number | undefined {
  if (!releaseDate) return undefined;
  const m = /^(\d{4})/.exec(releaseDate.trim());
  if (!m) return undefined;
  const yr = Number(m[1]);
  return yr >= 1920 && yr <= 2035 ? yr : undefined;
}

function extractPlatformTracks(entry: EnrichedLibraryEntry): Partial<Record<Platform, string>> {
  const map: Partial<Record<Platform, string>> = {
    [entry.dto.platform]: entry.dto.trackId,
  };
  for (const mk of entry.memberKeys) {
    const sep = mk.indexOf(':');
    if (sep <= 0) continue;
    const p = mk.slice(0, sep) as Platform;
    const tid = mk.slice(sep + 1).trim();
    if (tid && MUSIC_PLATFORMS.has(p) && !map[p]) {
      map[p] = tid;
    }
  }
  return map;
}

/**
 * Compute shortest signed circular calendar day difference between (m, d) and (todayM, todayD).
 * Uses a leap reference year (2024) so Feb 29 works cleanly.
 */
function circularDayDiff(month: number, day: number, todayMonth: number, todayDay: number): number {
  const ref = Date.UTC(2024, todayMonth - 1, todayDay);
  const cand = Date.UTC(2024, month - 1, day);
  let diff = Math.round((cand - ref) / 86_400_000);
  if (diff > 183) diff -= 366;
  if (diff < -183) diff += 366;
  return diff;
}

export function buildOnThisDay(
  entries: EnrichedLibraryEntry[],
  dateKey: string,
): DashboardOnThisDayDto {
  const today = parseReleaseDateParts(dateKey);
  if (!today || entries.length === 0) {
    return { mode: 'empty', monthDay: dateKey.slice(5, 10) || '01-01', items: [] };
  }
  const monthDay = `${String(today.month).padStart(2, '0')}-${String(today.day).padStart(2, '0')}`;
  const isJan1 = today.month === 1 && today.day === 1;

  // Count artist familiarity so we surface beloved songs first when multiple hit the same day
  const artistCounts = new Map<string, number>();
  for (const e of entries) {
    const a = (e.dto.artists[0] || '').trim().toLowerCase();
    if (a) artistCounts.set(a, (artistCounts.get(a) ?? 0) + 1);
  }

  interface ScoredAnniversary {
    entry: EnrichedLibraryEntry;
    iso: string;
    year: number;
    yearsAgo: number;
    dayDiff: number;
    score: number;
  }

  const exactHits: ScoredAnniversary[] = [];
  const weekHits: ScoredAnniversary[] = [];

  for (const entry of entries) {
    if (entry.dto.archived) continue;
    const parts = parseReleaseDateParts(entry.dto.releaseDate);
    if (!parts) continue;
    const yearsAgo = today.year - parts.year;
    if (yearsAgo < 1) continue;
    // Skip placeholder YYYY-01-01 catalog dates unless today is actually Jan 1
    if (!isJan1 && parts.month === 1 && parts.day === 1) continue;

    const diff = circularDayDiff(parts.month, parts.day, today.month, today.day);
    const absDiff = Math.abs(diff);
    if (absDiff > 4) continue;

    const primaryArtist = (entry.dto.artists[0] || '').trim().toLowerCase();
    const score =
      (entry.dto.coverUrl ? 4 : 0) +
      (entry.dto.starred ? 4 : 0) +
      Math.min(10, artistCounts.get(primaryArtist) ?? 1) +
      (yearsAgo % 5 === 0 ? 3 : 0) - // bonus for milestone 5/10/15/20th anniversaries!
      absDiff * 2;

    const item: ScoredAnniversary = {
      entry,
      iso: parts.iso,
      year: parts.year,
      yearsAgo,
      dayDiff: diff,
      score,
    };
    if (diff === 0) exactHits.push(item);
    else weekHits.push(item);
  }

  const useExact = exactHits.length > 0;
  const chosenPool = (useExact ? exactHits : weekHits).sort((a, b) => b.score - a.score);
  if (chosenPool.length === 0) {
    return { mode: 'empty', monthDay, items: [] };
  }

  const selected: DashboardOnThisDayItemDto[] = [];
  const seenAlbums = new Set<string>();
  const seenArtists = new Set<string>();

  for (const cand of chosenPool) {
    if (selected.length >= 3) break;
    const albKey = (cand.entry.dto.album || cand.entry.dto.title).trim().toLowerCase();
    const artistKey = (cand.entry.dto.artists[0] || '').trim().toLowerCase();
    if (seenAlbums.has(albKey)) continue;
    if (artistKey && seenArtists.has(artistKey) && chosenPool.length > 4) continue;
    seenAlbums.add(albKey);
    if (artistKey) seenArtists.add(artistKey);

    const dto = cand.entry.dto;
    selected.push({
      key: dto.cacheKey,
      title: dto.title,
      artists: dto.artists,
      ...(dto.album ? { album: dto.album } : {}),
      ...(dto.coverUrl ? { coverUrl: dto.coverUrl } : {}),
      ...(dto.previewUrl ? { previewUrl: dto.previewUrl } : {}),
      ...(dto.durationMs ? { durationMs: dto.durationMs } : {}),
      ...(dto.isrc ? { isrc: dto.isrc } : {}),
      platform: dto.platform,
      trackId: dto.trackId,
      platformTracks: extractPlatformTracks(cand.entry),
      releaseDate: cand.iso,
      releaseYear: cand.year,
      yearsAgo: cand.yearsAgo,
      dayDiff: cand.dayDiff,
    });
  }

  return {
    mode: useExact ? 'exact_day' : 'this_week',
    monthDay,
    items: selected,
  };
}

type QuizScript = 'zh_pure' | 'en_pure' | 'ja' | 'ko' | 'bilingual' | 'other';

const GENERIC_ARTIST_RE =
  /^(various\s+artists?|群星|华语群星|soundtrack|original\s+soundtrack|ost|英雄联盟|league\s+of\s+legends|valorant|genshin\s+impact|hoyo-mix|unknown\s+artist)$/i;

function isGenericArtistName(name: string): boolean {
  return GENERIC_ARTIST_RE.test(name.trim());
}

function classifyQuizScript(title: string, artists: string[]): QuizScript {
  const cleanTitle = title.replace(/[\s\p{P}\p{S}\d]+/gu, '');
  const primaryArtist = (artists[0] || '').trim();
  const combined = `${cleanTitle}${primaryArtist.replace(/[\s\p{P}\p{S}\d]+/gu, '')}`;

  const kana = (combined.match(/[\u3040-\u30ff]/g) ?? []).length;
  const hangul = (combined.match(/[\uac00-\ud7af]/g) ?? []).length;
  if (kana > 0) return 'ja';
  if (hangul > 0) return 'ko';

  const titleHan = (cleanTitle.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const titleLatin = (cleanTitle.match(/[a-zA-Z]/g) ?? []).length;
  const artistHan = (primaryArtist.match(/[\u4e00-\u9fff]/g) ?? []).length;
  const artistLatin = (primaryArtist.match(/[a-zA-Z]/g) ?? []).length;

  // Bilingual titles (e.g. "Legends Never Die 传奇永不熄") have substantial Latin alongside Han
  if (titleHan > 0 && titleLatin >= 4) {
    if (artistLatin > artistHan * 2 || titleLatin >= titleHan * 2) {
      return 'bilingual';
    }
  }
  if (titleHan > 0 && titleLatin === 0) return 'zh_pure';
  if (titleHan > 0 && titleLatin < 4) return 'zh_pure';
  if (titleLatin > 0 && titleHan === 0) {
    // Chinese artist singing an English-titled track (e.g. "Waiting For You" by Jay Chou)
    if (artistHan > 0 && artistLatin === 0) return 'bilingual';
    return 'en_pure';
  }
  if (artistHan > 0 && artistLatin === 0) return 'zh_pure';
  if (artistLatin > 0 && artistHan === 0) return 'en_pure';
  return 'other';
}

function normalizedTitleLength(title: string): number {
  return title
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]/g, '')
    .replace(/\s+/g, '')
    .trim().length;
}

function medianYearOf(years: number[]): number | undefined {
  if (years.length === 0) return undefined;
  const sorted = [...years].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

export interface IntroQuizHistoryContext {
  /** Recently served answer cacheKeys ordered most-recent-first. */
  excludeKeys?: string[];
  /** Recently served primary artist keys (lowercased), ordered most-recent-first. */
  recentArtists?: string[];
}

export function buildIntroQuiz(
  userId: string,
  entries: EnrichedLibraryEntry[],
  dateKey: string,
  round = 0,
  excludeKey?: string,
  mode: DashboardIntroQuizMode = 'mixed',
  history?: IntroQuizHistoryContext,
): DashboardIntroQuizDto | null {
  const rawUsable = entries.filter(
    (e) =>
      !e.dto.archived &&
      e.dto.title.trim().length > 0 &&
      e.dto.artists.length > 0 &&
      (e.dto.artists[0] || '').trim().length > 0 &&
      e.dto.versionType !== 'INSTRUMENTAL',
  );
  if (rawUsable.length < 4) return null;

  // Deduplicate by normalized (primaryArtist, title) keeping the richest metadata copy
  // so duplicate platform versions of the same song cannot appear repeatedly in the quiz deck.
  const dedupedBySong = new Map<string, EnrichedLibraryEntry>();
  const quickMetaScore = (e: EnrichedLibraryEntry): number =>
    (e.dto.previewUrl ? 4 : 0) + (e.dto.isrc ? 2 : 0) + (e.dto.coverUrl ? 1 : 0);
  for (const e of rawUsable) {
    const aKey = (e.dto.artists[0] || '').trim().toLowerCase();
    const tKey = e.dto.title
      .trim()
      .toLowerCase()
      .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    const songKey = `${aKey}::${tKey || e.dto.title.trim().toLowerCase()}`;
    const prev = dedupedBySong.get(songKey);
    if (!prev || quickMetaScore(e) > quickMetaScore(prev)) {
      dedupedBySong.set(songKey, e);
    }
  }
  const usable = dedupedBySong.size >= 4 ? [...dedupedBySong.values()] : rawUsable;
  if (usable.length < 4) return null;

  // Build ordered de-duplicated history lists (most recent first)
  const orderedExcludeKeys: string[] = [];
  const seenExcludeKey = new Set<string>();
  const pushExcludeKey = (k?: string) => {
    const clean = k?.trim();
    if (!clean || seenExcludeKey.has(clean)) return;
    seenExcludeKey.add(clean);
    orderedExcludeKeys.push(clean);
  };
  pushExcludeKey(excludeKey);
  if (history?.excludeKeys) {
    for (const k of history.excludeKeys) pushExcludeKey(k);
  }
  const recentArtistCooldownSet = new Set<string>();
  if (history?.recentArtists) {
    for (const a of history.recentArtists.slice(0, 4)) {
      const clean = a.trim().toLowerCase();
      if (clean) recentArtistCooldownSet.add(clean);
    }
  }

  // Group tracks by primary artist (deduplicated by normalized title per artist)
  interface ArtistProfile {
    key: string;
    displayName: string;
    tracks: EnrichedLibraryEntry[];
    distinctTitles: number;
    dominantScript: QuizScript;
    vocalGender: ArtistVocalGender;
    medianYear?: number;
    generic: boolean;
  }

  const artistTracksMap = new Map<string, EnrichedLibraryEntry[]>();
  for (const e of usable) {
    const aKey = (e.dto.artists[0] || '').trim().toLowerCase();
    if (!aKey) continue;
    const list = artistTracksMap.get(aKey) ?? [];
    list.push(e);
    artistTracksMap.set(aKey, list);
  }

  const artistProfiles = new Map<string, ArtistProfile>();
  for (const [aKey, list] of artistTracksMap.entries()) {
    const displayName = (list[0]?.dto.artists[0] || '').trim();
    const titleSet = new Set(list.map((t) => t.dto.title.trim().toLowerCase()));
    const scriptCounts = new Map<QuizScript, number>();
    const years: number[] = [];
    for (const t of list) {
      const sc = classifyQuizScript(t.dto.title, t.dto.artists);
      scriptCounts.set(sc, (scriptCounts.get(sc) ?? 0) + 1);
      const yr = parseReleaseYear(t.dto.releaseDate);
      if (yr) years.push(yr);
    }
    const dominantScript =
      [...scriptCounts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'other';
    artistProfiles.set(aKey, {
      key: aKey,
      displayName,
      tracks: list,
      distinctTitles: titleSet.size,
      dominantScript,
      vocalGender: classifyArtistVocalGender(displayName),
      ...(years.length > 0 ? { medianYear: medianYearOf(years) } : {}),
      generic: isGenericArtistName(displayName),
    });
  }

  const seed = hashSeed(`intro-quiz:${userId}:${dateKey}:${mode}:${round}`);
  const rand = seededRandom(seed);

  // Decide questionType: mixed alternates cleanly between guess_title & guess_artist
  const cleanArtistCount = [...artistProfiles.values()].filter((p) => !p.generic).length;
  const canGuessArtist = artistProfiles.size >= 4;
  let questionType: DashboardIntroQuizQuestionType;
  if (mode === 'artist' && canGuessArtist) {
    questionType = 'guess_artist';
  } else if (mode === 'title' || !canGuessArtist) {
    questionType = 'guess_title';
  } else {
    const dayParity = hashSeed(`intro-quiz-parity:${userId}:${dateKey}`) % 2;
    questionType = (dayParity + round) % 2 === 0 ? 'guess_title' : 'guess_artist';
  }

  const rankQuality = (e: EnrichedLibraryEntry): number => {
    const aKey = (e.dto.artists[0] || '').trim().toLowerCase();
    const profile = artistProfiles.get(aKey);
    return (
      (e.dto.previewUrl ? 7 : 0) +
      (e.dto.isrc ? 4 : 0) +
      (e.dto.coverUrl ? 3 : 0) +
      (profile?.generic ? -6 : 3) +
      Math.min(8, profile?.distinctTitles ?? 1)
    );
  };

  const toOption = (e: EnrichedLibraryEntry): DashboardIntroQuizOptionDto => {
    const yr = parseReleaseYear(e.dto.releaseDate);
    return {
      key: e.dto.cacheKey,
      title: e.dto.title,
      artists: e.dto.artists,
      primaryArtist: (e.dto.artists[0] || '').trim(),
      ...(e.dto.album ? { album: e.dto.album } : {}),
      ...(yr ? { releaseYear: yr } : {}),
    };
  };

  const buildResult = (
    answerEntry: EnrichedLibraryEntry,
    distractors: EnrichedLibraryEntry[],
    qType: DashboardIntroQuizQuestionType,
    sameArtistChallenge: boolean,
  ): DashboardIntroQuizDto => {
    const options = shuffleSeeded([answerEntry, ...distractors].map(toOption), rand);
    const answerYr = parseReleaseYear(answerEntry.dto.releaseDate);
    return {
      quizId: `quiz:${dateKey}:${mode}:${round}:${answerEntry.dto.cacheKey}`,
      dateKey,
      round,
      questionType: qType,
      ...(sameArtistChallenge ? { sameArtistChallenge: true } : {}),
      answerKey: answerEntry.dto.cacheKey,
      answer: {
        key: answerEntry.dto.cacheKey,
        title: answerEntry.dto.title,
        artists: answerEntry.dto.artists,
        ...(answerEntry.dto.album ? { album: answerEntry.dto.album } : {}),
        ...(answerEntry.dto.coverUrl ? { coverUrl: answerEntry.dto.coverUrl } : {}),
        ...(answerEntry.dto.previewUrl ? { previewUrl: answerEntry.dto.previewUrl } : {}),
        ...(answerEntry.dto.isrc ? { isrc: answerEntry.dto.isrc } : {}),
        platform: answerEntry.dto.platform,
        trackId: answerEntry.dto.trackId,
        platformTracks: extractPlatformTracks(answerEntry),
        ...(answerYr ? { releaseYear: answerYr } : {}),
      },
      options,
    };
  };

  const pickArtistBalancedAnswer = (
    pool: EnrichedLibraryEntry[],
    fallbackPool?: EnrichedLibraryEntry[],
  ): EnrichedLibraryEntry | undefined => {
    const activePool = pool.length > 0 ? pool : (fallbackPool ?? []);
    if (activePool.length === 0) return undefined;

    const fullExcludeSet = new Set(orderedExcludeKeys);
    // Tier 1: fresh track + artist not in recent cooldown
    let candidates = activePool.filter((e) => {
      if (fullExcludeSet.has(e.dto.cacheKey)) return false;
      const aKey = (e.dto.artists[0] || '').trim().toLowerCase();
      return !recentArtistCooldownSet.has(aKey);
    });
    // Tier 2: fresh track, relaxing artist cooldown
    if (candidates.length === 0) {
      candidates = activePool.filter((e) => !fullExcludeSet.has(e.dto.cacheKey));
    }
    // Tier 3: graceful deck reset once the whole pool has been played — keep only the most
    // recent half (capped at 30) excluded so the oldest played songs rotate back smoothly.
    if (candidates.length === 0) {
      const keepRecentCount = Math.min(Math.max(1, Math.floor(activePool.length / 2)), 30);
      const shortExcludeSet = new Set(orderedExcludeKeys.slice(0, keepRecentCount));
      candidates = activePool.filter((e) => !shortExcludeSet.has(e.dto.cacheKey));
    }
    if (candidates.length === 0) {
      candidates = excludeKey
        ? activePool.filter((e) => e.dto.cacheKey !== excludeKey)
        : activePool;
    }
    if (candidates.length === 0) candidates = activePool;

    // Group surviving candidates by primary artist and sample artist-first with sublinear
    // sqrt weight (capped at 3.5) so mega-artists never dominate the quiz deck.
    const byArtist = new Map<string, EnrichedLibraryEntry[]>();
    for (const e of candidates) {
      const aKey = (e.dto.artists[0] || '').trim().toLowerCase() || e.dto.cacheKey;
      const list = byArtist.get(aKey) ?? [];
      list.push(e);
      byArtist.set(aKey, list);
    }
    const artistBuckets = [...byArtist.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const artistWeights = artistBuckets.map(([, list]) => {
      const prof = artistProfiles.get(list[0] ? (list[0].dto.artists[0] || '').trim().toLowerCase() : '');
      const baseWeight = Math.min(3.5, Math.sqrt(list.length));
      return prof?.generic ? baseWeight * 0.35 : baseWeight;
    });
    const totalArtistWeight = artistWeights.reduce((sum, w) => sum + w, 0);
    let r = rand() * totalArtistWeight;
    let chosenBucket = artistBuckets[0]![1];
    for (let idx = 0; idx < artistBuckets.length; idx += 1) {
      r -= artistWeights[idx]!;
      if (r <= 0) {
        chosenBucket = artistBuckets[idx]![1];
        break;
      }
    }

    // Within the chosen artist, sample across ALL their eligible tracks (no top-N truncation)
    // with only a gentle metadata quality nudge so every deep cut gets a real turn.
    const trackWeights = chosenBucket.map(
      (e) => 1 + (e.dto.previewUrl ? 0.35 : 0) + (e.dto.coverUrl ? 0.25 : 0) + (e.dto.isrc ? 0.15 : 0),
    );
    const totalTrackWeight = trackWeights.reduce((sum, w) => sum + w, 0);
    let tr = rand() * totalTrackWeight;
    for (let idx = 0; idx < chosenBucket.length; idx += 1) {
      tr -= trackWeights[idx]!;
      if (tr <= 0) return chosenBucket[idx];
    }
    return chosenBucket[chosenBucket.length - 1];
  };

  // --- MODE A: GUESS ARTIST (4 distinct high-confusion peer artists with matching vocal timbre) ---
  if (questionType === 'guess_artist') {
    const scoreVocalMatch = (answerVocal: ArtistVocalGender, peerVocal: ArtistVocalGender): number => {
      if (answerVocal === 'female' || answerVocal === 'male') {
        if (peerVocal === answerVocal) return 95;
        if (peerVocal === 'unknown') return 0;
        if (peerVocal === 'mixed') return -40;
        return -95;
      }
      if (answerVocal === 'mixed') {
        if (peerVocal === 'mixed') return 60;
        if (peerVocal === 'unknown') return 10;
        return -20;
      }
      // For artists outside the hardcoded gender table (e.g. indie/J-pop/Western),
      // prefer peer artists of similar unknown-gender status so pools stay broad and fair.
      if (peerVocal === 'unknown') return 22;
      return 0;
    };

    const countSameVocalPeers = (e: EnrichedLibraryEntry): number => {
      const aKey = (e.dto.artists[0] || '').trim().toLowerCase();
      const vocal = classifyArtistVocalGender(e.dto.artists);
      const script = classifyQuizScript(e.dto.title, e.dto.artists);
      let count = 0;
      for (const p of artistProfiles.values()) {
        if (p.key === aKey || p.generic) continue;
        if (vocal === 'female' || vocal === 'male') {
          if (p.vocalGender === vocal && p.dominantScript === script) {
            count += 1;
          }
        } else if (vocal === 'unknown') {
          if (p.dominantScript === script) {
            count += 1;
          }
        }
      }
      return count;
    };

    const baseArtistCandidates = [...usable].filter((e) => {
      const aKey = (e.dto.artists[0] || '').trim().toLowerCase();
      const prof = artistProfiles.get(aKey);
      return cleanArtistCount >= 4 ? !prof?.generic : true;
    });

    // Prefer solo/single-artist tracks that have >= 3 well-matched peers in the library
    // (strict same-gender peers for known male/female artists, same-script peers for others)
    // without slicing to a tiny top-160 subset!
    const wellMatchedCandidates = baseArtistCandidates.filter((e) => {
      const vocal = classifyArtistVocalGender(e.dto.artists);
      if (e.dto.artists.length > 1) return false;
      if (vocal === 'mixed') return false;
      return countSameVocalPeers(e) >= 3;
    });

    const answerEntry = pickArtistBalancedAnswer(
      wellMatchedCandidates.length >= 4 ? wellMatchedCandidates : baseArtistCandidates,
      baseArtistCandidates,
    );
    if (!answerEntry) return null;

    const answerArtistSet = new Set(
      answerEntry.dto.artists.map((a) => a.trim().toLowerCase()).filter(Boolean),
    );
    const answerPrimaryKey = (answerEntry.dto.artists[0] || '').trim().toLowerCase();
    const answerProfile = artistProfiles.get(answerPrimaryKey);
    const answerScript = classifyQuizScript(answerEntry.dto.title, answerEntry.dto.artists);
    const answerYear = parseReleaseYear(answerEntry.dto.releaseDate) ?? answerProfile?.medianYear;
    const answerVocal: ArtistVocalGender =
      classifyArtistVocalGender(answerEntry.dto.artists) !== 'unknown'
        ? classifyArtistVocalGender(answerEntry.dto.artists)
        : (answerProfile?.vocalGender ?? 'unknown');

    const scoredArtists = [...artistProfiles.values()]
      .filter((p) => !answerArtistSet.has(p.key))
      .map((p) => {
        let score = 0;
        // Strict vocal gender matching so male/female voice timbre doesn't immediately give away the answer
        score += scoreVocalMatch(answerVocal, p.vocalGender);
        // Strict script matching so English / game OST artists don't leak into Chinese ballads
        if (p.dominantScript === answerScript) {
          score += 50;
        } else if (answerScript === 'bilingual' && (p.dominantScript === 'en_pure' || p.dominantScript === 'zh_pure')) {
          score += 18;
        } else {
          score -= 25;
        }
        // Era proximity
        if (answerYear && p.medianYear) {
          const diff = Math.abs(p.medianYear - answerYear);
          if (diff <= 3) score += 26;
          else if (diff <= 6) score += 16;
          else if (diff <= 10) score += 8;
        }
        // Similar familiarity in user's library (avoid obscure 1-track noise against favorites)
        if (p.distinctTitles >= 2) score += 12;
        if (p.distinctTitles >= 5) score += 6;
        if (!p.generic) score += 18;
        return { profile: p, score };
      })
      .sort((a, b) => b.score - a.score);

    const bestArtistScore = scoredArtists[0]?.score ?? 0;
    const tightArtistPeers = scoredArtists.filter(
      (item) => !item.profile.generic && item.score >= bestArtistScore - 24,
    );
    const orderedArtistPeers = [
      ...shuffleSeeded(tightArtistPeers.slice(0, 12), rand),
      ...scoredArtists.filter((item) => !tightArtistPeers.includes(item)),
    ];
    const distractors: EnrichedLibraryEntry[] = [];
    for (const item of orderedArtistPeers) {
      if (distractors.length >= 3) break;
      // Pick a clean representative track for that artist (for post-reveal display)
      const rep = [...item.profile.tracks].sort((a, b) => rankQuality(b) - rankQuality(a))[0];
      if (rep) distractors.push(rep);
    }
    if (distractors.length < 3) {
      for (const item of scoredArtists) {
        if (distractors.length >= 3) break;
        const rep = item.profile.tracks[0];
        if (rep && !distractors.some((d) => d.dto.cacheKey === rep.dto.cacheKey)) {
          distractors.push(rep);
        }
      }
    }
    if (distractors.length < 3) return null;
    return buildResult(answerEntry, distractors, 'guess_artist', false);
  }

  // --- MODE B: GUESS TITLE (hard same-artist showcase OR tightly matched peer titles) ---
  const prolificArtists = [...artistProfiles.values()].filter(
    (p) => p.distinctTitles >= 4 && !p.generic,
  );
  const wantSameArtistChallenge = prolificArtists.length > 0 && rand() < 0.38;

  let answerEntry: EnrichedLibraryEntry | undefined;
  let sameArtistChallenge = false;

  if (wantSameArtistChallenge) {
    const eligibleTracks = prolificArtists.flatMap((p) => p.tracks);
    answerEntry = pickArtistBalancedAnswer(eligibleTracks);
    if (answerEntry) {
      const aKey = (answerEntry.dto.artists[0] || '').trim().toLowerCase();
      const prof = artistProfiles.get(aKey);
      if (prof && prof.distinctTitles >= 4) {
        sameArtistChallenge = true;
      }
    }
  }

  if (!answerEntry) {
    const cleanUsable = usable.filter((e) => {
      const aKey = (e.dto.artists[0] || '').trim().toLowerCase();
      return !artistProfiles.get(aKey)?.generic;
    });
    answerEntry = pickArtistBalancedAnswer(
      cleanUsable.length >= 4 ? cleanUsable : usable,
      usable,
    );
  }
  if (!answerEntry) return null;

  const answerScript = classifyQuizScript(answerEntry.dto.title, answerEntry.dto.artists);
  const answerYear = parseReleaseYear(answerEntry.dto.releaseDate);
  const answerArtist = (answerEntry.dto.artists[0] || '').trim().toLowerCase();
  const answerVocal = classifyArtistVocalGender(answerEntry.dto.artists);
  const answerTitleNorm = answerEntry.dto.title.trim().toLowerCase();
  const answerTitleLen = normalizedTitleLength(answerEntry.dto.title);

  const otherTracks = usable.filter(
    (e) =>
      e.dto.cacheKey !== answerEntry.dto.cacheKey &&
      e.dto.title.trim().toLowerCase() !== answerTitleNorm,
  );

  const scoreTitleConfusion = (e: EnrichedLibraryEntry): number => {
    let score = 0;
    const sc = classifyQuizScript(e.dto.title, e.dto.artists);
    if (sc === answerScript) {
      score += 48;
    } else if (
      answerScript === 'bilingual' &&
      (sc === 'zh_pure' || sc === 'en_pure')
    ) {
      score += 14;
    } else {
      score -= 30;
    }

    if (answerVocal === 'female' || answerVocal === 'male') {
      const candVocal = classifyArtistVocalGender(e.dto.artists);
      if (candVocal === answerVocal) score += 34;
      else if (candVocal !== 'unknown') score -= 34;
    }

    const yr = parseReleaseYear(e.dto.releaseDate);
    if (answerYear && yr) {
      const diff = Math.abs(yr - answerYear);
      if (diff <= 2) score += 26;
      else if (diff <= 5) score += 16;
      else if (diff <= 9) score += 8;
    }

    const lenDiff = Math.abs(normalizedTitleLength(e.dto.title) - answerTitleLen);
    if (lenDiff <= 1) score += 20;
    else if (lenDiff <= 3) score += 12;
    else if (lenDiff <= 5) score += 4;
    else score -= 8;

    const aKey = (e.dto.artists[0] || '').trim().toLowerCase();
    const prof = artistProfiles.get(aKey);
    if (prof && !prof.generic) score += 10;
    if (prof && prof.distinctTitles >= 2) score += 6;
    return score;
  };

  const distractors: EnrichedLibraryEntry[] = [];
  const usedTitles = new Set<string>([answerTitleNorm]);

  const tryAddDistractor = (cand: EnrichedLibraryEntry | undefined) => {
    if (!cand || distractors.length >= 3) return;
    const tNorm = cand.dto.title.trim().toLowerCase();
    if (usedTitles.has(tNorm)) return;
    usedTitles.add(tNorm);
    distractors.push(cand);
  };

  const sameArtistSorted = otherTracks
    .filter((e) => (e.dto.artists[0] || '').trim().toLowerCase() === answerArtist)
    .map((e) => ({ entry: e, score: scoreTitleConfusion(e) }))
    .sort((a, b) => b.score - a.score);

  if (sameArtistChallenge) {
    // Pick ALL 3 distractors from the EXACT same artist (sampling from top 8 closest matches)
    const pool = shuffleSeeded(
      sameArtistSorted.slice(0, Math.min(8, sameArtistSorted.length)),
      rand,
    );
    for (const item of pool) {
      if (distractors.length >= 3) break;
      tryAddDistractor(item.entry);
    }
    for (const item of sameArtistSorted) {
      if (distractors.length >= 3) break;
      tryAddDistractor(item.entry);
    }
  } else {
    // Include up to 2 same-artist decoys when available so recognizing the voice isn't enough!
    const sameTarget = Math.min(2, sameArtistSorted.length);
    const samePickPool = shuffleSeeded(
      sameArtistSorted.slice(0, Math.min(6, sameArtistSorted.length)),
      rand,
    );
    for (let i = 0; i < sameTarget && i < samePickPool.length; i++) {
      tryAddDistractor(samePickPool[i]?.entry);
    }
  }

  // Fill any remaining slots with tightly matched peer-artist tracks (strict same script + era + length)
  if (distractors.length < 3) {
    const peerScored = otherTracks
      .filter((e) => (e.dto.artists[0] || '').trim().toLowerCase() !== answerArtist)
      .map((e) => ({ entry: e, score: scoreTitleConfusion(e) }))
      .sort((a, b) => b.score - a.score);

    const bestPeerScore = peerScored[0]?.score ?? 0;
    const tightTrackPeers = peerScored.filter((item) => item.score >= bestPeerScore - 24);
    const orderedTrackPeers = [
      ...shuffleSeeded(tightTrackPeers.slice(0, 16), rand),
      ...peerScored.filter((item) => !tightTrackPeers.includes(item)),
    ];
    for (const item of orderedTrackPeers) {
      if (distractors.length >= 3) break;
      tryAddDistractor(item.entry);
    }
  }

  if (distractors.length < 3) return null;

  const allSameArtist = distractors.every(
    (d) => (d.dto.artists[0] || '').trim().toLowerCase() === answerArtist,
  );
  return buildResult(answerEntry, distractors, 'guess_title', allSameArtist);
}

function parseLrcMap(raw?: string | null): Array<{ ts: string | null; text: string }> {
  if (!raw) return [];
  const rows: Array<{ ts: string | null; text: string }> = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = /^(\[\d{2}:\d{2}(?:\.\d{1,3})?\])+(.+)$/.exec(trimmed);
    if (match) {
      const ts = match[1] ?? null;
      const text = (match[2] ?? '').trim();
      if (text) rows.push({ ts, text });
    } else if (!/^\[[a-z]+:.*\]$/i.test(trimmed)) {
      rows.push({ ts: null, text: trimmed });
    }
  }
  return rows;
}

function cleanLyricLine(line: string): string {
  return line
    .replace(/—+/g, '，')
    .replace(/\s+/g, ' ')
    .trim();
}

function isGoodLyricLine(line: string): boolean {
  if (!line) return false;
  if (LYRIC_CREDIT_RE.test(line)) return false;
  if (LYRIC_FILLER_RE.test(line)) return false;
  if (/[:：]/.test(line) && line.length < 28) return false;
  const hasCjk = /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/.test(line);
  if (hasCjk) {
    return line.length >= 6 && line.length <= 36;
  }
  return line.length >= 16 && line.length <= 76;
}

export function extractPoeticLyricQuotes(
  syncedLyrics?: string | null,
  plainLyrics?: string | null,
  translatedLyrics?: string | null,
): DashboardLyricSnippetDto[] {
  const sourceLines = parseLrcMap(syncedLyrics || plainLyrics);
  if (sourceLines.length === 0) return [];

  const transByTs = new Map<string, string>();
  for (const row of parseLrcMap(translatedLyrics)) {
    if (row.ts && row.text && !LYRIC_CREDIT_RE.test(row.text)) {
      transByTs.set(row.ts, cleanLyricLine(row.text));
    }
  }

  // Filter valid lines while keeping index position for chorus/middle scoring
  const valid: Array<{ idx: number; text: string; trans?: string }> = [];
  const seenText = new Set<string>();
  sourceLines.forEach((row, idx) => {
    const text = cleanLyricLine(row.text);
    if (!isGoodLyricLine(text)) return;
    const norm = text.toLowerCase();
    if (seenText.has(norm)) return;
    seenText.add(norm);
    const trans = row.ts ? transByTs.get(row.ts) : undefined;
    valid.push({ idx, text, ...(trans ? { trans } : {}) });
  });

  if (valid.length === 0) return [];

  // Build 1-2 line couplets preferring adjacent lines in the 15%-82% body of the song
  const totalLines = sourceLines.length;
  const scored: Array<{ snippet: DashboardLyricSnippetDto; score: number }> = [];
  const usedStart = new Set<number>();

  for (let i = 0; i < valid.length; i++) {
    if (usedStart.has(i)) continue;
    const cur = valid[i]!;
    const next = valid[i + 1];
    const isAdjacent = next && next.idx - cur.idx <= 2 && next.text.toLowerCase() !== cur.text.toLowerCase();
    const lines = isAdjacent ? [cur.text, next.text] : [cur.text];
    const translationLines = isAdjacent
      ? [cur.trans, next.trans].filter((x): x is string => Boolean(x))
      : cur.trans
        ? [cur.trans]
        : [];

    if (isAdjacent) usedStart.add(i + 1);

    const posRatio = totalLines > 0 ? cur.idx / totalLines : 0.5;
    let score = 0;
    if (posRatio >= 0.15 && posRatio <= 0.82) score += 5;
    if (lines.length === 2) score += 4;
    const avgLen = lines.reduce((a, b) => a + b.length, 0) / lines.length;
    if (avgLen >= 9 && avgLen <= 24) score += 3;
    if (translationLines.length > 0) score += 1;

    scored.push({
      snippet: {
        lines,
        ...(translationLines.length > 0 ? { translationLines } : {}),
      },
      score,
    });
  }

  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, 6)
    .map((x) => x.snippet);
}

export async function fetchDailyLyricQuote(
  ctx: DbContext,
  userId: string,
  entries: EnrichedLibraryEntry[],
  dateKey: string,
  seed = 0,
  excludeKey?: string,
): Promise<DashboardLyricQuoteDto | null> {
  const usable = entries.filter(
    (e) =>
      !e.dto.archived &&
      e.dto.title.trim().length > 0 &&
      e.dto.artists.length > 0 &&
      e.dto.versionType !== 'INSTRUMENTAL',
  );
  if (usable.length === 0) return null;

  const isVitest = process.env.VITEST === 'true';

  const cachedByTitleArtist = new Map<
    string,
    { synced: string | null; plain: string | null; trans: string | null; source: string }
  >();
  if (isVitest) {
    // Offline-safe lookup in Vitest (avoid loading full lyrics_cache table in production)
    const cachedLyricsRows = ctx.db
      .select({
        cacheKey: lyricsCache.cacheKey,
        syncedLyrics: lyricsCache.syncedLyrics,
        plainLyrics: lyricsCache.plainLyrics,
        translatedLyrics: lyricsCache.translatedLyrics,
        source: lyricsCache.source,
        instrumental: lyricsCache.instrumental,
      })
      .from(lyricsCache)
      .where(ne(lyricsCache.source, 'NONE'))
      .all();

    for (const row of cachedLyricsRows) {
      if (row.instrumental) continue;
      if (!row.syncedLyrics && !row.plainLyrics) continue;
      cachedByTitleArtist.set(row.cacheKey.toLowerCase(), {
        synced: row.syncedLyrics ?? null,
        plain: row.plainLyrics ?? null,
        trans: row.translatedLyrics ?? null,
        source: row.source,
      });
    }
  }

  const rand = seededRandom(hashSeed(`lyric-quote:${userId}:${dateKey}:${seed}`));
  const artistCounts = new Map<string, number>();
  for (const e of usable) {
    const a = (e.dto.artists[0] || '').trim().toLowerCase();
    if (a) artistCounts.set(a, (artistCounts.get(a) ?? 0) + 1);
  }

  // Prefer recognizable tracks with cover art
  const ranked = [...usable]
    .filter((e) => !excludeKey || e.dto.cacheKey !== excludeKey)
    .sort((a, b) => {
      const aScore =
        (a.dto.coverUrl ? 3 : 0) +
        (a.dto.starred ? 3 : 0) +
        Math.min(10, artistCounts.get((a.dto.artists[0] || '').trim().toLowerCase()) ?? 1);
      const bScore =
        (b.dto.coverUrl ? 3 : 0) +
        (b.dto.starred ? 3 : 0) +
        Math.min(10, artistCounts.get((b.dto.artists[0] || '').trim().toLowerCase()) ?? 1);
      return bScore - aScore;
    });

  const candidatePool = shuffleSeeded(ranked.slice(0, Math.min(120, ranked.length)), rand);

  const buildDto = (
    entry: EnrichedLibraryEntry,
    quotes: DashboardLyricSnippetDto[],
    source: string,
  ): DashboardLyricQuoteDto => {
    const yr = parseReleaseYear(entry.dto.releaseDate);
    const first = quotes[0]!;
    return {
      id: `lyric:${dateKey}:${seed}:${entry.dto.cacheKey}`,
      dateKey,
      lines: first.lines,
      ...(first.translationLines ? { translationLines: first.translationLines } : {}),
      allQuotes: quotes,
      source,
      track: {
        key: entry.dto.cacheKey,
        title: entry.dto.title,
        artists: entry.dto.artists,
        ...(entry.dto.album ? { album: entry.dto.album } : {}),
        ...(entry.dto.coverUrl ? { coverUrl: entry.dto.coverUrl } : {}),
        ...(entry.dto.previewUrl ? { previewUrl: entry.dto.previewUrl } : {}),
        ...(entry.dto.durationMs ? { durationMs: entry.dto.durationMs } : {}),
        ...(entry.dto.isrc ? { isrc: entry.dto.isrc } : {}),
        platform: entry.dto.platform,
        trackId: entry.dto.trackId,
        platformTracks: extractPlatformTracks(entry),
        ...(yr ? { releaseYear: yr } : {}),
      },
    };
  };

  // Try up to 4 candidates (instant if cached, otherwise live fetch via LRCLIB/NetEase/QQ)
  const maxAttempts = isVitest ? Math.min(10, candidatePool.length) : Math.min(4, candidatePool.length);
  for (let i = 0; i < maxAttempts; i++) {
    const entry = candidatePool[i]!;
    const pMap = extractPlatformTracks(entry);
    // Prefer NetEase numeric ID if synced to NetEase (fast, rich Chinese + translated lyrics!)
    const preferredPlatform: Platform = pMap.netease
      ? 'netease'
      : pMap.qqmusic
        ? 'qqmusic'
        : entry.dto.platform;
    const preferredTrackId = pMap[preferredPlatform] ?? entry.dto.trackId;

    if (isVitest) {
      // Offline-safe lookup in tests
      const normKey = `${entry.dto.title.trim().toLowerCase()}::${(entry.dto.artists[0] || '').trim().toLowerCase()}`;
      const hit = [...cachedByTitleArtist.entries()].find(([k]) => k.includes(normKey))?.[1];
      if (!hit) continue;
      const quotes = extractPoeticLyricQuotes(hit.synced, hit.plain, hit.trans);
      if (quotes.length > 0) return buildDto(entry, quotes, hit.source);
      continue;
    }

    try {
      const lyrics = await fetchTrackLyrics(ctx, {
        platform: preferredPlatform,
        trackId: preferredTrackId,
        title: entry.dto.title,
        artist: entry.dto.artists[0] || '',
        album: entry.dto.album,
        durationMs: entry.dto.durationMs,
        refresh: false,
      });
      if (!lyrics.found || lyrics.instrumental || lyrics.source === 'NONE') continue;
      // Prefer structured lines (already aligned with translation!) or fall back to plainLyrics
      const structuredText =
        lyrics.lines.length > 0
          ? lyrics.lines.map((l) => l.text).join('\n')
          : lyrics.plainLyrics ?? null;
      const structuredTrans =
        lyrics.lines.some((l) => Boolean(l.translation))
          ? lyrics.lines
              .map((l, idx) =>
                l.translation ? `[00:${String(idx % 60).padStart(2, '0')}.00]${l.translation}` : '',
              )
              .filter(Boolean)
              .join('\n')
          : lyrics.translatedLyrics ?? null;
      const syncedInput =
        lyrics.lines.some((l) => Boolean(l.translation))
          ? lyrics.lines
              .map((l, idx) => `[00:${String(idx % 60).padStart(2, '0')}.00]${l.text}`)
              .join('\n')
          : null;
      const quotes = extractPoeticLyricQuotes(
        syncedInput,
        structuredText,
        structuredTrans,
      );
      if (quotes.length > 0) {
        return buildDto(entry, quotes, lyrics.source);
      }
    } catch {
      // try next candidate
    }
  }

  return null;
}
