import { and, eq, inArray } from 'drizzle-orm';
import {
  isVideoPlatform,
  PlatformSchema,
  TrackVersionTypeSchema,
  type CanonicalTrack,
  type LibraryAuditCategory,
  type LibraryAuditDismissInput,
  type LibraryAuditDismissResultDto,
  type LibraryAuditGroupDto,
  type LibraryAuditQuery,
  type LibraryAuditRemoveInput,
  type LibraryAuditRemoveResultDto,
  type LibraryAuditResponseDto,
  type LibraryAuditTrackDto,
  type Platform,
  type TrackVersionType,
} from '@tunesync/shared';
import {
  appSettings,
  deadTrackFindings,
  decryptJson,
  encryptJson,
  platformAccounts,
  syncRules,
  syncTrackMappings,
  trackCatalogCache,
  type DbContext,
} from '../db/index.js';
import type { AdapterRegistry } from '../adapters/index.js';
import type { SyncService } from './sync-engine.js';
import {
  classifyTrackByRules,
  normalizeComparable,
  toSimplifiedChinese,
} from './classifier/rules.js';
import {
  artistSimilarity,
  buildArtistAliasLookup,
  findMissingDuetArtists,
  getArtistAliases,
  isCrossScriptArtistPair,
  isKnownArtistName,
  stringSimilarity,
  titleSimilarity,
} from './matcher.js';
import { cleanVideoTrackForMusicSync } from './video-matcher.js';

const COVER_SPAM_TITLE_PATTERNS: Array<{ re: RegExp; label: string }> = [
  {
    re: /翻唱|女声版|男声版|烟嗓|吉他弹唱|弹唱版|网红翻唱|\bcover\b|cover\s+version|acoustic\s+cover|piano\s+cover|tribute\s+to|originally\s+performed\s+by|in\s+the\s+style\s+of|made\s+famous\s+by/i,
    label: '疑似翻唱版本',
  },
  {
    re: /伴奏|消音|纯伴奏|ktv版|karaoke|minus\s+one/i,
    label: '疑似伴奏 / 卡拉OK',
  },
  {
    re: /钢琴版|钢琴翻弹|八音盒|music\s*box|lullaby|8-?bit/i,
    label: '疑似器乐/改编版本',
  },
  {
    re: /\bslowed\b|\bsped\s*up\b|\bnightcore\b|8d\s*audio|降调|升调|降速|加速|(?:0\.\d+|1\.\d+)x\s*(?:版|降速|加速)?|\bdj\s*版|\bdj\s*舞曲|dj[^\s)）]*版|车载\s*dj|串烧|medley|抖音版|抖音热歌版/i,
    label: '疑似变速 / DJ / 混剪版',
  },
];

const COVER_SPAM_ARTIST_RE =
  /karaoke|tribute\s*band|piano\s*tribute|lullaby\s*babies|8-?bit|ringtone|music\s*box|cover\s*version|prosound|hit\s*crew|翻唱|伴奏/i;

export interface AuditCandidateInput {
  key: string;
  platform: Platform;
  trackId: string;
  title: string;
  artists: string[];
  album?: string;
  durationMs?: number;
  isrc?: string;
  coverUrl?: string;
  previewUrl?: string;
  externalUrl?: string;
  versionType: TrackVersionType;
  isDead?: boolean;
  accountId?: string;
  accountName?: string;
  playlistId?: string;
  playlistName?: string;
  ruleId?: string;
  ruleName?: string;
  mappingId?: string;
  canRemove: boolean;
  pairedSource?: {
    platform: Platform;
    trackId: string;
    title: string;
    artists: string[];
    album?: string;
    isrc?: string;
    durationMs?: number;
    versionType: TrackVersionType;
  };
}

export function normalizeAuditCoreTitle(rawTitle: string): string {
  const simp = toSimplifiedChinese(rawTitle || '').toLowerCase();
  return simp
    .replace(
      /\s*[\(\[（【][^\)\]）】]*(?:live|现场|演唱会|acoustic|unplugged|remix|remaster|remastered|deluxe|version|ver\.|edit|radio|bonus|album|feat\.|ft\.|伴奏|纯音乐|instrumental|重生版|独唱版|合唱版|原版|demo|dj|翻唱|cover|slowed|sped\s*up|nightcore|电影|电视剧|主题曲|插曲|片尾曲|推广曲|游戏|soundtrack|from\s+["“]|概念创作集|创作集|作品|hi-?res|无损|官方\s*mv|official)[^\)\]）】]*[\)\]）】]/gi,
      '',
    )
    .replace(
      /\s*-\s*(?:live|现场|acoustic|remix|remaster|remastered|single\s+version|album\s+version|new\s+album\s+version|radio\s+edit|独唱版|伴奏|dj版|翻唱|cover).*$/i,
      '',
    )
    .replace(/[\s\p{P}]+/gu, '')
    .trim();
}

export function detectSuspectCoverOrSpam(
  item: AuditCandidateInput,
  customAliasLookup?: Map<string, Set<string>>,
): {
  suspectFlags: string[];
  mismatchFlags: string[];
} {
  const suspectFlags: string[] = [];
  const mismatchFlags: string[] = [];

  const titleAndAlbum = toSimplifiedChinese(`${item.title} ${item.album ?? ''}`);
  const artistJoined = toSimplifiedChinese(item.artists.join(' '));

  for (const { re, label } of COVER_SPAM_TITLE_PATTERNS) {
    if (re.test(titleAndAlbum)) {
      if (!suspectFlags.includes(label)) suspectFlags.push(label);
    }
  }
  if (COVER_SPAM_ARTIST_RE.test(artistJoined)) {
    suspectFlags.push('歌手名疑似翻唱/伴奏发行方');
  }

  // Cross-check against paired source track when available (from sync_track_mappings)
  if (item.pairedSource) {
    const src = item.pairedSource;
    const cleanedTarget: CanonicalTrack = isVideoPlatform(item.platform)
      ? cleanVideoTrackForMusicSync(
          {
            platform: item.platform,
            trackId: item.trackId,
            title: item.title,
            artists: item.artists,
            channelName: item.artists[0],
          },
          {
            isKnownArtist: (n) => isKnownArtistName(n, customAliasLookup),
            pairedTitle: src.title,
            pairedArtists: src.artists,
          },
        )
      : {
          platform: item.platform,
          trackId: item.trackId,
          title: item.title,
          artists: item.artists,
        };

    const isrcMatched = Boolean(
      src.isrc && item.isrc && src.isrc.trim().toUpperCase() === item.isrc.trim().toUpperCase(),
    );
    const isVersionConflict =
      src.versionType === 'STUDIO' &&
      (item.versionType === 'INSTRUMENTAL' || item.versionType === 'REMIX');

    const artSim = Math.max(
      artistSimilarity(src.artists, item.artists, [], customAliasLookup),
      artistSimilarity(src.artists, cleanedTarget.artists, [], customAliasLookup),
    );
    const normTitle = normalizeComparable(item.title);
    // Only exempt artist-in-title on video platforms (e.g. Bilibili uploader channel "索尼音乐中国" with singer in video title);
    // on music streaming platforms, putting "- 原唱名" in title under a random uploader artist is a common pirate cover pattern.
    const srcArtistInTitle =
      isVideoPlatform(item.platform) &&
      src.artists.some((a) =>
        getArtistAliases(a).some((alias) => {
          const na = normalizeComparable(alias);
          return na.length >= 2 && normTitle.includes(na);
        }),
      );

    // Cross-script identical-recording guard:
    // Streaming platforms like Spotify / Apple Music / Tidal frequently display CJK artists
    // under English stage names or romanizations (e.g. 万芳 -> Wanfang, 王心凌 -> Cyndi Wang,
    // 孙盛希 -> Shi Shi, 英雄联盟 -> League of Legends). Use bilingual-aware titleSimilarity so
    // parenthesized bilingual titles like "不可阻挡 (Burn It All Down)" vs "Burn It All Down"
    // match at 1.00.
    const srcCoreTitle = normalizeAuditCoreTitle(src.title);
    const tgtCoreTitle = normalizeAuditCoreTitle(cleanedTarget.title);
    const srcTrackLike: CanonicalTrack = {
      platform: src.platform,
      trackId: src.trackId,
      title: src.title,
      artists: src.artists,
    };
    const coreSim =
      srcCoreTitle && tgtCoreTitle
        ? srcCoreTitle === tgtCoreTitle
          ? 1
          : stringSimilarity(srcCoreTitle, tgtCoreTitle)
        : 0;
    const titleSim = Math.max(coreSim, titleSimilarity(srcTrackLike, cleanedTarget));
    const titleStrongMatch = titleSim >= 0.88;
    const durationTightMatch = Boolean(
      src.durationMs && item.durationMs && Math.abs(src.durationMs - item.durationMs) <= 4500,
    );
    const srcCoreAlbum = src.album ? normalizeAuditCoreTitle(src.album) : '';
    const tgtCoreAlbum = item.album ? normalizeAuditCoreTitle(item.album) : '';
    const albumStrongMatch = Boolean(
      srcCoreAlbum.length >= 2 &&
        tgtCoreAlbum.length >= 2 &&
        (srcCoreAlbum === tgtCoreAlbum || stringSimilarity(srcCoreAlbum, tgtCoreAlbum) >= 0.85),
    );
    const crossScriptSameRecording =
      isCrossScriptArtistPair(src.artists, cleanedTarget.artists) &&
      titleStrongMatch &&
      (durationTightMatch || albumStrongMatch) &&
      suspectFlags.length === 0 &&
      !isVersionConflict;
    const sameArtistStrong =
      isrcMatched || artSim >= 0.7 || srcArtistInTitle || crossScriptSameRecording;

    if (
      src.artists.length > 0 &&
      cleanedTarget.artists.length > 0 &&
      !isrcMatched &&
      artSim < 0.35 &&
      !srcArtistInTitle &&
      !crossScriptSameRecording
    ) {
      mismatchFlags.push(
        `歌手不一致（源曲：${src.artists.join(' / ')}，当前：${item.artists.join(' / ')}）`,
      );
    }

    // Duet vs solo guard: if source is a multi-artist collaboration (e.g. 蔡依林 / 五月天)
    // and target dropped a lead artist into a solo version (e.g. 五月天), flag as mapping mismatch.
    const missingDuetArtists =
      !isrcMatched && !isVideoPlatform(item.platform) && artSim >= 0.35
        ? findMissingDuetArtists(srcTrackLike, cleanedTarget, [], customAliasLookup)
        : [];
    if (missingDuetArtists.length > 0) {
      mismatchFlags.push(
        `合唱阵容缺失（源曲为合唱，当前缺少：${missingDuetArtists.join(' / ')}）`,
      );
    }

    if (isVersionConflict) {
      mismatchFlags.push('源曲为录音室版，当前同步为伴奏/混音版');
    }

    if (
      !isrcMatched &&
      src.durationMs &&
      item.durationMs &&
      src.durationMs > 30_000 &&
      item.durationMs > 30_000
    ) {
      const diffSec = Math.round(Math.abs(item.durationMs - src.durationMs) / 1000);
      const srcRuleVer = classifyTrackByRules(srcTrackLike).versionType;
      const isIntentionalCrossVersion =
        src.versionType === 'LIVE' ||
        srcRuleVer === 'LIVE' ||
        item.versionType === 'LIVE' ||
        ((src.versionType === 'REMIX' || srcRuleVer === 'REMIX') && item.versionType === 'STUDIO');
      let maxAllowedSec = 35;
      if (
        isIntentionalCrossVersion &&
        sameArtistStrong &&
        missingDuetArtists.length === 0 &&
        titleStrongMatch &&
        suspectFlags.length === 0
      ) {
        // Legitimate same-lineup Live <-> Studio or Remix -> Studio sync of the exact same song
        maxAllowedSec = 180;
      } else if (
        sameArtistStrong &&
        titleStrongMatch &&
        suspectFlags.length === 0 &&
        src.versionType === item.versionType &&
        item.versionType === 'STUDIO'
      ) {
        // Legitimate Album Edit / Radio Edit / TV Cut of the exact same artist & studio song
        maxAllowedSec = 95;
      } else if (item.versionType === 'LIVE') {
        maxAllowedSec = 90;
      }
      if (diffSec > maxAllowedSec) {
        mismatchFlags.push(`时长与源曲偏差过大（相差 ${diffSec} 秒）`);
      }
    }
  }

  return { suspectFlags, mismatchFlags };
}

function qualityScoreForKeep(
  item: AuditCandidateInput,
  suspectFlags: string[],
  mismatchFlags: string[],
): number {
  let score = 0;
  if (suspectFlags.length === 0) score += 40;
  else score -= suspectFlags.length * 20;
  if (mismatchFlags.length === 0) score += 30;
  else score -= mismatchFlags.length * 25;
  if (!item.isDead) score += 15;
  if (item.versionType === 'STUDIO') score += 14;
  else if (item.versionType === 'LIVE') score += 7;
  else if (item.versionType === 'ACOUSTIC') score += 5;
  else if (item.versionType === 'REMIX' || item.versionType === 'INSTRUMENTAL') score -= 12;
  if (item.isrc) score += 6;
  if (item.coverUrl) score += 3;
  if (item.previewUrl) score += 2;
  if (item.album) score += 2;
  return score;
}

function toAuditTrackDto(
  item: AuditCandidateInput,
  recommendedAction: 'KEEP' | 'REMOVE' | 'REVIEW',
  flags: string[],
): LibraryAuditTrackDto {
  return {
    key: item.key,
    platform: item.platform,
    trackId: item.trackId,
    title: item.title,
    artists: item.artists,
    album: item.album,
    durationMs: item.durationMs,
    isrc: item.isrc,
    coverUrl: item.coverUrl,
    previewUrl: item.previewUrl,
    externalUrl: item.externalUrl,
    versionType: item.versionType,
    accountId: item.accountId,
    accountName: item.accountName,
    playlistId: item.playlistId,
    playlistName: item.playlistName,
    ruleId: item.ruleId,
    ruleName: item.ruleName,
    mappingId: item.mappingId,
    canRemove: item.canRemove,
    recommendedAction,
    flags,
    pairedSource: item.pairedSource
      ? {
          platform: item.pairedSource.platform,
          trackId: item.pairedSource.trackId,
          title: item.pairedSource.title,
          artists: item.pairedSource.artists,
          durationMs: item.pairedSource.durationMs,
          versionType: item.pairedSource.versionType,
        }
      : undefined,
  };
}

/**
 * Pure detection algorithm: analyzes a bucket of tracks belonging to the same playlist
 * (or platform playlist scope) and emits duplicate, similar-variant, cover/spam, and mapping-mismatch groups.
 */
export function analyzeTrackBucketForAudit(
  items: AuditCandidateInput[],
  customAliasLookup?: Map<string, Set<string>>,
): LibraryAuditGroupDto[] {
  if (items.length === 0) return [];

  const analyzed = items.map((item, idx) => {
    const cleaned = isVideoPlatform(item.platform)
      ? cleanVideoTrackForMusicSync(
          {
            platform: item.platform,
            trackId: item.trackId,
            title: item.title,
            artists: item.artists,
            channelName: item.artists[0],
          },
          {
            isKnownArtist: (n) => isKnownArtistName(n, customAliasLookup),
            pairedTitle: item.pairedSource?.title,
            pairedArtists: item.pairedSource?.artists,
          },
        )
      : null;
    const effectiveTitle = cleaned?.title || item.title;
    const effectiveArtists =
      cleaned && cleaned.artists.length > 0 ? cleaned.artists : item.artists;
    const coreTitle = normalizeAuditCoreTitle(effectiveTitle);
    const pairedSourceCoreTitle = item.pairedSource
      ? normalizeAuditCoreTitle(item.pairedSource.title)
      : '';
    const normIsrc = item.isrc?.trim().toUpperCase() || '';
    const { suspectFlags, mismatchFlags } = detectSuspectCoverOrSpam(item, customAliasLookup);
    const keepScore = qualityScoreForKeep(item, suspectFlags, mismatchFlags);
    return {
      idx,
      item,
      coreTitle,
      pairedSourceCoreTitle,
      effectiveArtists,
      normIsrc,
      suspectFlags,
      mismatchFlags,
      keepScore,
    };
  });

  // Disjoint-set union for grouping related tracks within this playlist bucket
  const parent = analyzed.map((_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]!]!;
      x = parent[x]!;
    }
    return x;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  type PairRelation = 'EXACT_DUPLICATE' | 'SIMILAR_VARIANT';
  const pairRelations = new Map<string, PairRelation>();
  const recordRelation = (i: number, j: number, rel: PairRelation) => {
    const a = Math.min(i, j);
    const b = Math.max(i, j);
    const key = `${a}:${b}`;
    const prev = pairRelations.get(key);
    if (prev !== 'EXACT_DUPLICATE') {
      pairRelations.set(key, rel);
    }
    union(a, b);
  };

  // Fast index by trackId, ISRC, and coreTitle
  const byTrackId = new Map<string, number[]>();
  const byIsrc = new Map<string, number[]>();
  const byCoreTitle = new Map<string, number[]>();

  for (let i = 0; i < analyzed.length; i++) {
    const a = analyzed[i]!;
    const tidArr = byTrackId.get(a.item.trackId) ?? [];
    tidArr.push(i);
    byTrackId.set(a.item.trackId, tidArr);

    if (a.normIsrc) {
      const isrcArr = byIsrc.get(a.normIsrc) ?? [];
      isrcArr.push(i);
      byIsrc.set(a.normIsrc, isrcArr);
    }

    if (a.coreTitle) {
      const ctArr = byCoreTitle.get(a.coreTitle) ?? [];
      ctArr.push(i);
      byCoreTitle.set(a.coreTitle, ctArr);
    }
  }

  // 1) Exact same trackId inside same playlist
  for (const idxs of byTrackId.values()) {
    if (idxs.length < 2) continue;
    for (let k = 1; k < idxs.length; k++) {
      recordRelation(idxs[0]!, idxs[k]!, 'EXACT_DUPLICATE');
    }
  }

  // 2) Exact same ISRC inside same playlist
  for (const idxs of byIsrc.values()) {
    if (idxs.length < 2) continue;
    for (let k = 1; k < idxs.length; k++) {
      recordRelation(idxs[0]!, idxs[k]!, 'EXACT_DUPLICATE');
    }
  }

  const haveDistinctPairedSources = (
    a: (typeof analyzed)[number],
    b: (typeof analyzed)[number],
  ): boolean => {
    if (a.item.trackId === b.item.trackId) return false;
    if (!a.pairedSourceCoreTitle || !b.pairedSourceCoreTitle) return false;
    if (a.pairedSourceCoreTitle === b.pairedSourceCoreTitle) return false;
    return stringSimilarity(a.pairedSourceCoreTitle, b.pairedSourceCoreTitle) < 0.55;
  };

  const SOLO_EDITION_RE = /(?:独唱版|\bsolo\s*version\b)/i;
  const DUET_EDITION_RE = /(?:合唱版|对唱版|\bduet\s*version\b)/i;

  const haveDuetVsSoloDistinction = (
    a: (typeof analyzed)[number],
    b: (typeof analyzed)[number],
  ): boolean => {
    if (a.item.trackId === b.item.trackId) return false;
    // Explicit solo vs duet title edition markers (e.g. 千里之外 vs 千里之外 (独唱版))
    const aSolo = SOLO_EDITION_RE.test(a.item.title);
    const bSolo = SOLO_EDITION_RE.test(b.item.title);
    const aDuet = DUET_EDITION_RE.test(a.item.title);
    const bDuet = DUET_EDITION_RE.test(b.item.title);
    if (aSolo !== bSolo || aDuet !== bDuet) return true;

    const trackA: CanonicalTrack = {
      platform: a.item.platform,
      trackId: a.item.trackId,
      title: a.item.title,
      artists: a.effectiveArtists,
    };
    const trackB: CanonicalTrack = {
      platform: b.item.platform,
      trackId: b.item.trackId,
      title: b.item.title,
      artists: b.effectiveArtists,
    };
    return (
      findMissingDuetArtists(trackA, trackB, [], customAliasLookup).length > 0 ||
      findMissingDuetArtists(trackB, trackA, [], customAliasLookup).length > 0
    );
  };

  // 3) Same coreTitle inside same playlist
  for (const [coreTitle, idxs] of byCoreTitle.entries()) {
    if (idxs.length < 2) continue;
    for (let p = 0; p < idxs.length; p++) {
      for (let q = p + 1; q < idxs.length; q++) {
        const a = analyzed[idxs[p]!]!;
        const b = analyzed[idxs[q]!]!;
        if (haveDistinctPairedSources(a, b)) continue;
        const artSim = artistSimilarity(
          a.effectiveArtists,
          b.effectiveArtists,
          [],
          customAliasLookup,
        );
        const crossScriptCloseDur =
          isCrossScriptArtistPair(a.effectiveArtists, b.effectiveArtists) &&
          Boolean(
            a.item.durationMs &&
              b.item.durationMs &&
              Math.abs(a.item.durationMs - b.item.durationMs) <= 4500,
          );
        const eitherSuspect =
          a.suspectFlags.length > 0 ||
          b.suspectFlags.length > 0 ||
          a.mismatchFlags.length > 0 ||
          b.mismatchFlags.length > 0;

        if (!eitherSuspect && haveDuetVsSoloDistinction(a, b)) {
          // Keep intentional duet vs solo editions separate (e.g. 蔡依林/五月天 玫瑰少年 vs 五月天 玫瑰少年)
          continue;
        }

        if (artSim >= 0.7 || crossScriptCloseDur) {
          if (a.item.versionType === b.item.versionType) {
            recordRelation(idxs[p]!, idxs[q]!, 'EXACT_DUPLICATE');
          } else {
            recordRelation(idxs[p]!, idxs[q]!, 'SIMILAR_VARIANT');
          }
        } else if (coreTitle.length >= 2 && eitherSuspect) {
          // Same song title where one entry is a suspected cover/spam/mismatch
          recordRelation(idxs[p]!, idxs[q]!, 'SIMILAR_VARIANT');
        }
      }
    }
  }

  // 4) Fuzzy title similarity for same primary artist (catches slight subtitle/punctuation drift)
  const byArtistBucket = new Map<string, number[]>();
  for (let i = 0; i < analyzed.length; i++) {
    const primaryArtist = normalizeComparable(analyzed[i]!.effectiveArtists[0] ?? '');
    if (!primaryArtist || primaryArtist.length < 2) continue;
    const arr = byArtistBucket.get(primaryArtist) ?? [];
    arr.push(i);
    byArtistBucket.set(primaryArtist, arr);
  }
  for (const idxs of byArtistBucket.values()) {
    if (idxs.length < 2 || idxs.length > 250) continue;
    for (let p = 0; p < idxs.length; p++) {
      for (let q = p + 1; q < idxs.length; q++) {
        const i = idxs[p]!;
        const j = idxs[q]!;
        if (find(i) === find(j)) continue;
        const a = analyzed[i]!;
        const b = analyzed[j]!;
        if (haveDistinctPairedSources(a, b)) continue;
        const eitherSuspect =
          a.suspectFlags.length > 0 ||
          b.suspectFlags.length > 0 ||
          a.mismatchFlags.length > 0 ||
          b.mismatchFlags.length > 0;
        if (!eitherSuspect && haveDuetVsSoloDistinction(a, b)) continue;
        if (a.coreTitle.length < 3 || b.coreTitle.length < 3) continue;
        const sim = stringSimilarity(a.coreTitle, b.coreTitle);
        if (sim >= 0.88) {
          recordRelation(
            i,
            j,
            a.item.versionType === b.item.versionType ? 'EXACT_DUPLICATE' : 'SIMILAR_VARIANT',
          );
        }
      }
    }
  }

  // Build connected components
  const components = new Map<number, number[]>();
  for (let i = 0; i < analyzed.length; i++) {
    const r = find(i);
    const arr = components.get(r) ?? [];
    arr.push(i);
    components.set(r, arr);
  }

  const groups: LibraryAuditGroupDto[] = [];
  const firstMeta = items[0]!;

  for (const memberIdxs of components.values()) {
    if (memberIdxs.length >= 2) {
      // Determine whether this component has any EXACT_DUPLICATE pair
      let hasExact = false;
      for (let p = 0; p < memberIdxs.length && !hasExact; p++) {
        for (let q = p + 1; q < memberIdxs.length; q++) {
          const a = Math.min(memberIdxs[p]!, memberIdxs[q]!);
          const b = Math.max(memberIdxs[p]!, memberIdxs[q]!);
          if (pairRelations.get(`${a}:${b}`) === 'EXACT_DUPLICATE') {
            hasExact = true;
            break;
          }
        }
      }

      const sortedMembers = memberIdxs
        .map((idx) => analyzed[idx]!)
        .sort((a, b) => b.keepScore - a.keepScore);
      const best = sortedMembers[0]!;
      const category: LibraryAuditCategory = hasExact ? 'EXACT_DUPLICATE' : 'SIMILAR_VARIANT';

      const trackDtos = sortedMembers.map((m, pos) => {
        const flags = [...m.mismatchFlags, ...m.suspectFlags];
        let action: 'KEEP' | 'REMOVE' | 'REVIEW';
        if (pos === 0 && m.suspectFlags.length === 0 && m.mismatchFlags.length === 0) {
          action = 'KEEP';
        } else if (hasExact || m.suspectFlags.length > 0 || m.mismatchFlags.length > 0) {
          action = 'REMOVE';
          if (hasExact && flags.length === 0) {
            flags.push('重复曲目副本');
          }
        } else {
          action = 'REVIEW';
          if (flags.length === 0) {
            flags.push('同曲不同版本');
          }
        }
        return toAuditTrackDto(m.item, action, flags);
      });

      groups.push({
        id: `${category}:${firstMeta.platform}:${firstMeta.playlistId ?? 'all'}:${best.item.trackId}:${memberIdxs.length}`,
        category,
        title: best.item.title,
        summary:
          category === 'EXACT_DUPLICATE'
            ? `同一歌单中存在 ${trackDtos.length} 首重复曲目`
            : `同一歌单中存在 ${trackDtos.length} 首相似 / 多版本曲目`,
        platform: firstMeta.platform,
        playlistId: firstMeta.playlistId,
        playlistName: firstMeta.playlistName,
        accountId: firstMeta.accountId,
        accountName: firstMeta.accountName,
        tracks: trackDtos,
      });
    } else {
      // Standalone track: check for mapping mismatch or suspect cover/spam
      const m = analyzed[memberIdxs[0]!]!;
      if (m.mismatchFlags.length > 0) {
        const flags = [...m.mismatchFlags, ...m.suspectFlags];
        groups.push({
          id: `MAPPING_MISMATCH:${m.item.platform}:${m.item.playlistId ?? 'all'}:${m.item.trackId}`,
          category: 'MAPPING_MISMATCH',
          title: m.item.title,
          summary: m.mismatchFlags[0]!,
          platform: m.item.platform,
          playlistId: m.item.playlistId,
          playlistName: m.item.playlistName,
          accountId: m.item.accountId,
          accountName: m.item.accountName,
          tracks: [toAuditTrackDto(m.item, 'REMOVE', flags)],
        });
      } else if (m.suspectFlags.length > 0) {
        groups.push({
          id: `SUSPECT_COVER_SPAM:${m.item.platform}:${m.item.playlistId ?? 'all'}:${m.item.trackId}`,
          category: 'SUSPECT_COVER_SPAM',
          title: m.item.title,
          summary: m.suspectFlags[0]!,
          platform: m.item.platform,
          playlistId: m.item.playlistId,
          playlistName: m.item.playlistName,
          accountId: m.item.accountId,
          accountName: m.item.accountName,
          tracks: [toAuditTrackDto(m.item, 'REMOVE', m.suspectFlags)],
        });
      }
    }
  }

  return groups;
}

function safeParseArtists(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((v) => String(v ?? '').trim()).filter(Boolean);
    }
  } catch {
    // ignore malformed json
  }
  return [];
}

function parsePlatformSafe(value: string | null | undefined): Platform | null {
  if (!value) return null;
  const parsed = PlatformSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function parseVersionTypeSafe(value: string | null | undefined): TrackVersionType {
  const parsed = TrackVersionTypeSchema.safeParse(value);
  return parsed.success ? parsed.data : 'UNKNOWN';
}

const CATEGORY_ORDER: Record<LibraryAuditCategory, number> = {
  EXACT_DUPLICATE: 0,
  MAPPING_MISMATCH: 1,
  SUSPECT_COVER_SPAM: 2,
  SIMILAR_VARIANT: 3,
};

function finalizeAuditResponse(
  scope: LibraryAuditQuery['scope'],
  scannedTrackCount: number,
  allGroups: LibraryAuditGroupDto[],
  query: LibraryAuditQuery,
  dismissedIds: Set<string>,
): LibraryAuditResponseDto {
  let filtered = allGroups.filter((g) => !dismissedIds.has(g.id));
  const dismissedCount = dismissedIds.size;
  const q = query.q?.trim().toLowerCase();
  if (q) {
    filtered = filtered.filter((g) => {
      if (g.title.toLowerCase().includes(q) || g.summary.toLowerCase().includes(q)) return true;
      if (g.playlistName?.toLowerCase().includes(q)) return true;
      return g.tracks.some(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          t.artists.some((a) => a.toLowerCase().includes(q)) ||
          t.album?.toLowerCase().includes(q) ||
          t.pairedSource?.title.toLowerCase().includes(q) ||
          t.pairedSource?.artists.some((a) => a.toLowerCase().includes(q)),
      );
    });
  }

  const counts = {
    totalGroups: filtered.length,
    exactDuplicate: filtered.filter((g) => g.category === 'EXACT_DUPLICATE').length,
    similarVariant: filtered.filter((g) => g.category === 'SIMILAR_VARIANT').length,
    suspectCoverSpam: filtered.filter((g) => g.category === 'SUSPECT_COVER_SPAM').length,
    mappingMismatch: filtered.filter((g) => g.category === 'MAPPING_MISMATCH').length,
    suggestedRemoveCount: filtered.reduce(
      (sum, g) => sum + g.tracks.filter((t) => t.recommendedAction === 'REMOVE').length,
      0,
    ),
  };

  if (query.category) {
    filtered = filtered.filter((g) => g.category === query.category);
  }

  filtered.sort((a, b) => {
    const diff = CATEGORY_ORDER[a.category] - CATEGORY_ORDER[b.category];
    if (diff !== 0) return diff;
    return b.tracks.length - a.tracks.length;
  });

  return {
    scope,
    scannedTrackCount,
    generatedAt: Date.now(),
    dismissedCount,
    counts,
    groups: filtered,
  };
}

const AUDIT_DISMISSED_SETTINGS_KEY = 'library_audit_dismissed';

export function loadDismissedAuditGroupIds(ctx: DbContext): Set<string> {
  const row = ctx.db
    .select()
    .from(appSettings)
    .where(eq(appSettings.key, AUDIT_DISMISSED_SETTINGS_KEY))
    .get();
  if (!row) return new Set();
  try {
    const parsed = decryptJson<unknown>(row.valueEncrypted, ctx.dataDir);
    if (Array.isArray(parsed)) {
      return new Set(parsed.map((v) => String(v ?? '').trim()).filter(Boolean));
    }
  } catch {
    // ignore corrupt setting
  }
  return new Set();
}

function saveDismissedAuditGroupIds(ctx: DbContext, ids: Set<string>): void {
  const arr = [...ids].slice(-2000);
  const encrypted = encryptJson(arr, ctx.dataDir);
  const now = Date.now();
  ctx.db
    .insert(appSettings)
    .values({ key: AUDIT_DISMISSED_SETTINGS_KEY, valueEncrypted: encrypted, updatedAt: now })
    .onConflictDoUpdate({
      target: appSettings.key,
      set: { valueEncrypted: encrypted, updatedAt: now },
    })
    .run();
}

export function dismissLibraryAuditGroups(
  ctx: DbContext,
  syncService: SyncService,
  input: LibraryAuditDismissInput,
): LibraryAuditDismissResultDto {
  const dismissed = loadDismissedAuditGroupIds(ctx);
  for (const id of input.groupIds) {
    dismissed.add(id);
  }
  saveDismissedAuditGroupIds(ctx, dismissed);

  let learnedAlias = false;
  if (input.learnArtistAlias) {
    const srcArtist = input.learnArtistAlias.sourceArtist.trim();
    const tgtArtist = input.learnArtistAlias.targetArtist.trim();
    if (
      srcArtist &&
      tgtArtist &&
      normalizeComparable(srcArtist) !== normalizeComparable(tgtArtist)
    ) {
      const currentAliases = syncService.getArtistAliases();
      const existing = currentAliases[srcArtist] ?? [];
      if (!existing.some((a) => normalizeComparable(a) === normalizeComparable(tgtArtist))) {
        currentAliases[srcArtist] = [...existing, tgtArtist];
        syncService.saveArtistAliases(currentAliases);
        learnedAlias = true;
      }
    }
  }

  return {
    ok: true,
    dismissedCount: dismissed.size,
    learnedAlias,
  };
}

export function restoreLibraryAuditDismissed(
  ctx: DbContext,
  groupId?: string,
): LibraryAuditDismissResultDto {
  const dismissed = loadDismissedAuditGroupIds(ctx);
  if (groupId) {
    dismissed.delete(groupId);
  } else {
    dismissed.clear();
  }
  saveDismissedAuditGroupIds(ctx, dismissed);
  return {
    ok: true,
    dismissedCount: dismissed.size,
  };
}

function buildAuditAliasLookup(
  syncService: SyncService,
  cachedTrackRows: Array<{ isrc: string | null; artistsJson: string }>,
): Map<string, Set<string>> {
  const mergedAliases: Record<string, string[]> = {};
  for (const [k, vals] of Object.entries(syncService.getArtistAliases())) {
    if (Array.isArray(vals) && vals.length > 0) {
      mergedAliases[k] = [...vals];
    }
  }

  // Also infer verified cross-script artist aliases from cached tracks sharing the exact same ISRC
  const byIsrc = new Map<string, string[]>();
  for (const row of cachedTrackRows) {
    const isrc = row.isrc?.trim().toUpperCase();
    if (!isrc) continue;
    const artists = safeParseArtists(row.artistsJson);
    if (artists.length !== 1) continue;
    const arr = byIsrc.get(isrc) ?? [];
    arr.push(artists[0]!);
    byIsrc.set(isrc, arr);
  }
  for (const artists of byIsrc.values()) {
    if (artists.length < 2) continue;
    const unique = Array.from(new Set(artists));
    if (unique.length < 2) continue;
    for (let i = 0; i < unique.length; i++) {
      for (let j = i + 1; j < unique.length; j++) {
        if (isCrossScriptArtistPair([unique[i]!], [unique[j]!])) {
          const list = mergedAliases[unique[i]!] ?? [];
          if (!list.includes(unique[j]!)) list.push(unique[j]!);
          mergedAliases[unique[i]!] = list;
        }
      }
    }
  }

  return buildArtistAliasLookup(mergedAliases);
}

export async function runLibraryAudit(
  ctx: DbContext,
  adapters: AdapterRegistry,
  syncService: SyncService,
  query: LibraryAuditQuery,
): Promise<LibraryAuditResponseDto> {
  const allTrackRows = ctx.db.select().from(trackCatalogCache).all();
  const customAliasLookup = buildAuditAliasLookup(syncService, allTrackRows);
  const dismissedIds = loadDismissedAuditGroupIds(ctx);

  // Mode A: Live deep scan of a specific playlist directly from the platform API
  if (query.scope === 'live_playlist') {
    if (!query.accountId || !query.playlistId) {
      throw new Error('实时歌单深度体检需要指定账号与歌单');
    }
    const accountCtx = syncService.loadAccountContext(query.accountId);
    const adapter = adapters.get(accountCtx.platform);
    const liveTracks = await adapter.getPlaylistTracks(accountCtx, query.playlistId);
    const canRemove =
      typeof adapter.removeTracks === 'function' && accountCtx.authMode !== 'public_only';

    // Load any confirmed mappings targeting this account+playlist to enrich source comparison
    const matchingRules = ctx.db
      .select()
      .from(syncRules)
      .where(
        and(
          eq(syncRules.targetAccountId, accountCtx.id),
          eq(syncRules.targetPlaylistId, query.playlistId),
        ),
      )
      .all();
    const ruleById = new Map(matchingRules.map((r) => [r.id, r]));
    const mappingByTargetKey = new Map<
      string,
      { mappingId: string; ruleId: string; ruleName: string; sourceTrackKey: string }
    >();
    if (matchingRules.length > 0) {
      const mRows = ctx.db
        .select()
        .from(syncTrackMappings)
        .where(
          inArray(
            syncTrackMappings.ruleId,
            matchingRules.map((r) => r.id),
          ),
        )
        .all();
      for (const m of mRows) {
        if ((m.status === 'SYNCED' || m.status === 'DEGRADED') && m.targetTrackKey) {
          const rule = ruleById.get(m.ruleId);
          mappingByTargetKey.set(m.targetTrackKey, {
            mappingId: m.id,
            ruleId: m.ruleId,
            ruleName: rule?.name ?? '',
            sourceTrackKey: m.sourceTrackKey,
          });
        }
      }
    }

    const sourceKeys = Array.from(
      new Set([...mappingByTargetKey.values()].map((v) => v.sourceTrackKey)),
    );
    const sourceCacheMap = new Map<
      string,
      {
        platform: Platform;
        trackId: string;
        title: string;
        artists: string[];
        album?: string;
        isrc?: string;
        durationMs?: number;
        versionType: TrackVersionType;
      }
    >();
    if (sourceKeys.length > 0) {
      const srcRows = ctx.db
        .select()
        .from(trackCatalogCache)
        .where(inArray(trackCatalogCache.cacheKey, sourceKeys))
        .all();
      for (const row of srcRows) {
        const p = parsePlatformSafe(row.platform);
        if (!p) continue;
        sourceCacheMap.set(row.cacheKey, {
          platform: p,
          trackId: row.trackId,
          title: row.title,
          artists: safeParseArtists(row.artistsJson),
          album: row.album ?? undefined,
          isrc: row.isrc ?? undefined,
          durationMs: row.durationMs ?? undefined,
          versionType: parseVersionTypeSafe(row.versionType),
        });
      }
    }

    const bucket: AuditCandidateInput[] = liveTracks.map((t, index) => {
      const cacheKey = `${accountCtx.platform}:${t.trackId}`;
      const cls = classifyTrackByRules(t);
      const mapInfo = mappingByTargetKey.get(cacheKey);
      const pairedSource = mapInfo ? sourceCacheMap.get(mapInfo.sourceTrackKey) : undefined;
      return {
        key: `${accountCtx.id}:${query.playlistId}:${t.trackId}:${index}`,
        platform: accountCtx.platform,
        trackId: t.trackId,
        title: t.title,
        artists: t.artists,
        album: t.album,
        durationMs: t.durationMs,
        isrc: t.isrc,
        coverUrl: t.coverUrl,
        previewUrl: t.previewUrl,
        externalUrl: t.externalUrl,
        versionType: t.versionType && t.versionType !== 'UNKNOWN' ? t.versionType : cls.versionType,
        isDead: t.availability === 'UNAVAILABLE',
        accountId: accountCtx.id,
        accountName: accountCtx.displayName,
        playlistId: query.playlistId,
        playlistName: query.playlistName || matchingRules[0]?.targetPlaylistName || query.playlistId,
        ruleId: mapInfo?.ruleId,
        ruleName: mapInfo?.ruleName,
        mappingId: mapInfo?.mappingId,
        canRemove,
        pairedSource,
      };
    });

    const groups = analyzeTrackBucketForAudit(bucket, customAliasLookup);
    return finalizeAuditResponse('live_playlist', liveTracks.length, groups, query, dismissedIds);
  }

  // Mode B: Instant library & mapping cache audit across synced rules / playlists
  const accountRows = ctx.db.select().from(platformAccounts).all();
  const ruleRows = ctx.db.select().from(syncRules).all();
  const mappingRows = ctx.db.select().from(syncTrackMappings).all();
  const trackRows = allTrackRows;
  const deadRows = ctx.db
    .select()
    .from(deadTrackFindings)
    .where(eq(deadTrackFindings.status, 'OPEN'))
    .all();

  const accountMap = new Map(
    accountRows
      .map((a) => {
        const p = parsePlatformSafe(a.platform);
        return p ? ([a.id, { ...a, platform: p }] as const) : null;
      })
      .filter((x): x is NonNullable<typeof x> => x !== null),
  );
  const trackMap = new Map(trackRows.map((t) => [t.cacheKey, t]));
  const deadSet = new Set(deadRows.map((d) => `${d.platform}:${d.trackId}`));

  const buckets = new Map<string, AuditCandidateInput[]>();
  const seenInBucket = new Set<string>();
  let scannedTrackCount = 0;

  const pushToBucket = (bucketId: string, dedupId: string, entry: AuditCandidateInput) => {
    const fullDedup = `${bucketId}::${dedupId}`;
    if (seenInBucket.has(fullDedup)) return;
    seenInBucket.add(fullDedup);
    const list = buckets.get(bucketId) ?? [];
    list.push(entry);
    buckets.set(bucketId, list);
    scannedTrackCount += 1;
  };

  for (const rule of ruleRows) {
    if (query.ruleId && rule.id !== query.ruleId) continue;
    const srcAcc = accountMap.get(rule.sourceAccountId);
    const tgtAcc = accountMap.get(rule.targetAccountId);
    if (!srcAcc || !tgtAcc) continue;

    const ruleMappings = mappingRows.filter(
      (m) => m.ruleId === rule.id && (m.status === 'SYNCED' || m.status === 'DEGRADED'),
    );

    // 1) Inspect target playlist tracks synced by this rule (paired with source track for mismatch detection!)
    if (!query.platform || tgtAcc.platform === query.platform) {
      const tgtAdapter = adapters.get(tgtAcc.platform);
      const tgtCanRemove =
        typeof tgtAdapter.removeTracks === 'function' && tgtAcc.authMode !== 'public_only';
      const tgtBucketKey = `${tgtAcc.id}:${rule.targetPlaylistId}`;

      for (const m of ruleMappings) {
        if (!m.targetTrackKey) continue;
        const tgtRow = trackMap.get(m.targetTrackKey);
        if (!tgtRow) continue;
        const srcRow = trackMap.get(m.sourceTrackKey);
        const srcPlatform = srcRow ? parsePlatformSafe(srcRow.platform) : null;

        pushToBucket(tgtBucketKey, m.targetTrackKey, {
          key: `${tgtAcc.id}:${rule.targetPlaylistId}:${tgtRow.trackId}:${m.id}`,
          platform: tgtAcc.platform,
          trackId: tgtRow.trackId,
          title: tgtRow.title,
          artists: safeParseArtists(tgtRow.artistsJson),
          album: tgtRow.album ?? undefined,
          durationMs: tgtRow.durationMs ?? undefined,
          isrc: tgtRow.isrc ?? undefined,
          coverUrl: tgtRow.coverUrl ?? undefined,
          previewUrl: tgtRow.previewUrl ?? undefined,
          externalUrl: tgtRow.externalUrl ?? undefined,
          versionType: parseVersionTypeSafe(tgtRow.versionType),
          isDead: deadSet.has(tgtRow.cacheKey),
          accountId: tgtAcc.id,
          accountName: tgtAcc.displayName,
          playlistId: rule.targetPlaylistId,
          playlistName: rule.targetPlaylistName || rule.targetPlaylistId,
          ruleId: rule.id,
          ruleName: rule.name,
          mappingId: m.id,
          canRemove: tgtCanRemove,
          pairedSource:
            srcRow && srcPlatform
              ? {
                  platform: srcPlatform,
                  trackId: srcRow.trackId,
                  title: srcRow.title,
                  artists: safeParseArtists(srcRow.artistsJson),
                  album: srcRow.album ?? undefined,
                  isrc: srcRow.isrc ?? undefined,
                  durationMs: srcRow.durationMs ?? undefined,
                  versionType: parseVersionTypeSafe(srcRow.versionType),
                }
              : undefined,
        });
      }
    }

    // 2) Also inspect source playlist tracks cached for this rule (for duplicates & covers in source playlist)
    if (!query.platform || srcAcc.platform === query.platform) {
      const srcAdapter = adapters.get(srcAcc.platform);
      const srcCanRemove =
        typeof srcAdapter.removeTracks === 'function' && srcAcc.authMode !== 'public_only';
      const srcBucketKey = `${srcAcc.id}:${rule.sourcePlaylistId}`;

      const allRuleMappings = mappingRows.filter(
        (m) => m.ruleId === rule.id && m.status !== 'NEEDS_REVIEW' && m.status !== 'IGNORED',
      );
      for (const m of allRuleMappings) {
        const srcRow = trackMap.get(m.sourceTrackKey);
        if (!srcRow) continue;
        pushToBucket(srcBucketKey, m.sourceTrackKey, {
          key: `${srcAcc.id}:${rule.sourcePlaylistId}:${srcRow.trackId}`,
          platform: srcAcc.platform,
          trackId: srcRow.trackId,
          title: srcRow.title,
          artists: safeParseArtists(srcRow.artistsJson),
          album: srcRow.album ?? undefined,
          durationMs: srcRow.durationMs ?? undefined,
          isrc: srcRow.isrc ?? undefined,
          coverUrl: srcRow.coverUrl ?? undefined,
          previewUrl: srcRow.previewUrl ?? undefined,
          externalUrl: srcRow.externalUrl ?? undefined,
          versionType: parseVersionTypeSafe(srcRow.versionType),
          isDead: deadSet.has(srcRow.cacheKey),
          accountId: srcAcc.id,
          accountName: srcAcc.displayName,
          playlistId: rule.sourcePlaylistId,
          playlistName: rule.sourcePlaylistName || rule.sourcePlaylistId,
          ruleId: rule.id,
          ruleName: rule.name,
          canRemove: srcCanRemove,
        });
      }
    }
  }

  const allGroups: LibraryAuditGroupDto[] = [];
  for (const bucketItems of buckets.values()) {
    allGroups.push(...analyzeTrackBucketForAudit(bucketItems, customAliasLookup));
  }

  return finalizeAuditResponse('library_cache', scannedTrackCount, allGroups, query, dismissedIds);
}

export async function removeLibraryAuditItems(
  ctx: DbContext,
  adapters: AdapterRegistry,
  syncService: SyncService,
  input: LibraryAuditRemoveInput,
): Promise<LibraryAuditRemoveResultDto> {
  // Group removal requests by (accountId, playlistId)
  const grouped = new Map<
    string,
    {
      accountId: string;
      playlistId: string;
      platform: Platform;
      items: LibraryAuditRemoveInput['items'];
    }
  >();

  for (const item of input.items) {
    const key = `${item.accountId}::${item.playlistId}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.items.push(item);
    } else {
      grouped.set(key, {
        accountId: item.accountId,
        playlistId: item.playlistId,
        platform: item.platform,
        items: [item],
      });
    }
  }

  let removedCount = 0;
  let resetMappingsCount = 0;
  const failedItems: LibraryAuditRemoveResultDto['failedItems'] = [];

  for (const group of grouped.values()) {
    let accountCtx;
    try {
      accountCtx = syncService.loadAccountContext(group.accountId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      for (const item of group.items) {
        failedItems.push({
          platform: item.platform,
          trackId: item.trackId,
          playlistId: item.playlistId,
          error: msg,
        });
      }
      continue;
    }

    const adapter = adapters.get(accountCtx.platform);
    if (typeof adapter.removeTracks !== 'function' || accountCtx.authMode === 'public_only') {
      for (const item of group.items) {
        failedItems.push({
          platform: item.platform,
          trackId: item.trackId,
          playlistId: item.playlistId,
          error: '当前账号模式不支持从歌单移除曲目',
        });
      }
      continue;
    }

    const uniqueTrackIds = Array.from(new Set(group.items.map((i) => i.trackId)));
    try {
      await adapter.removeTracks(accountCtx, group.playlistId, uniqueTrackIds);
      removedCount += uniqueTrackIds.length;

      // Clean up open dead track findings for removed tracks
      for (const trackId of uniqueTrackIds) {
        ctx.db
          .delete(deadTrackFindings)
          .where(
            and(
              eq(deadTrackFindings.accountId, group.accountId),
              eq(deadTrackFindings.playlistId, group.playlistId),
              eq(deadTrackFindings.trackId, trackId),
            ),
          )
          .run();
      }

      // Optionally reset/remove sync_track_mappings pointing to the removed tracks
      // so the next sync run can cleanly re-match the proper original version
      if (input.resetMappings !== false) {
        const targetKeys = uniqueTrackIds.map((id) => `${accountCtx.platform}:${id}`);
        const relatedRules = ctx.db
          .select({ id: syncRules.id })
          .from(syncRules)
          .where(
            and(
              eq(syncRules.targetAccountId, group.accountId),
              eq(syncRules.targetPlaylistId, group.playlistId),
            ),
          )
          .all();
        const ruleIds = new Set(relatedRules.map((r) => r.id));
        for (const item of group.items) {
          if (item.ruleId) ruleIds.add(item.ruleId);
        }

        const explicitMappingIds = group.items
          .map((i) => i.mappingId)
          .filter((id): id is string => Boolean(id));
        if (explicitMappingIds.length > 0) {
          const delExplicit = ctx.db
            .delete(syncTrackMappings)
            .where(inArray(syncTrackMappings.id, explicitMappingIds))
            .run();
          resetMappingsCount += delExplicit.changes;
        }

        if (ruleIds.size > 0 && targetKeys.length > 0) {
          const delByTarget = ctx.db
            .delete(syncTrackMappings)
            .where(
              and(
                inArray(syncTrackMappings.ruleId, Array.from(ruleIds)),
                inArray(syncTrackMappings.targetTrackKey, targetKeys),
              ),
            )
            .run();
          resetMappingsCount += delByTarget.changes;
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      for (const item of group.items) {
        failedItems.push({
          platform: item.platform,
          trackId: item.trackId,
          playlistId: item.playlistId,
          error: msg,
        });
      }
    }
  }

  return {
    ok: failedItems.length === 0,
    removedCount,
    resetMappingsCount,
    failedItems,
  };
}
