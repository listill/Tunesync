import crypto from 'node:crypto';
import OpenAI from 'openai';
import { and, desc, eq } from 'drizzle-orm';
import type {
  AiSettings,
  DashboardCapsuleTagKind,
  DashboardDecadeKey,
  DashboardEraBucketDto,
  DashboardHomeDto,
  DashboardIntroQuizDto,
  DashboardLightStatusDto,
  DashboardLinerNoteCategory,
  DashboardLinerNoteDto,
  DashboardLinerNoteTrackDto,
  DashboardLyricQuoteDto,
  DashboardMosaicCoverDto,
  DashboardPassportDto,
  DashboardPlatformFootprintDto,
  DashboardPulseTrackDto,
  DashboardTimeCapsuleTrackDto,
  DashboardTodayPulseDto,
  DashboardTopArtistDto,
  Platform,
} from '@tunesync/shared';
import {
  buildIntroQuiz,
  buildOnThisDay,
  fetchDailyLyricQuote,
} from './dashboard-delights.js';
import {
  fetchMusicEncyclopediaContext,
  synthesizeWebLinerNote,
  type EditorialLinerAngle,
} from './music-encyclopedia.js';
import { buildDailyPassportSpotlight } from './passport-lenses.js';
import {
  appSettings,
  dailyDiscoveryRuns,
  dailyDiscoveryTracks,
  dailyLinerNotes,
  platformAccounts,
  releaseRadarRuns,
  syncRules,
  type DbContext,
} from '../db/index.js';
import { decryptJson, encryptJson } from '../db/crypto.js';
import type { DailyDiscoveryService } from './daily-discovery.js';
import {
  formatDateKeyInTimezone,
  resolveDefaultTimezone,
  type DailyMixService,
} from './daily-mix.js';
import type { DeadTrackMonitorService } from './dead-track-monitor.js';
import { buildLibraryIndex, type EnrichedLibraryEntry } from './library.js';
import type { SyncService } from './sync-engine.js';
import { getCurrentUserId } from './user-context.js';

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

const PLATFORM_NAMES_ZH: Partial<Record<Platform, string>> = {
  qqmusic: 'QQ 音乐',
  netease: '网易云音乐',
  spotify: 'Spotify',
  apple_music: 'Apple Music',
  youtube_music: 'YouTube Music',
  tidal: 'Tidal',
  deezer: 'Deezer',
  qobuz: 'Qobuz',
  navidrome: 'Navidrome',
  jellyfin: 'Jellyfin',
  plex: 'Plex',
  bilibili: 'B 站',
  youtube: 'YouTube',
};

const VALID_LINER_CATEGORIES = new Set<DashboardLinerNoteCategory>([
  'inspiration',
  'awards',
  'artist_trivia',
  'album_story',
  'library_memory',
]);

export const COVER_PROXY_HOST_SUFFIXES = [
  '.gtimg.cn',
  '.qq.com',
  '.music.126.net',
  '.126.net',
  '.scdn.co',
  '.mzstatic.com',
  '.dzcdn.net',
  '.deezer.com',
  '.googleusercontent.com',
  '.ytimg.com',
  '.tidal.com',
  '.qobuz.com',
  '.hdslb.com',
  '.bilivideo.com',
];

export function isAllowedCoverProxyUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
    ) {
      return false;
    }
    return COVER_PROXY_HOST_SUFFIXES.some(
      (suffix) => host === suffix.slice(1) || host.endsWith(suffix),
    );
  } catch {
    return false;
  }
}

const ROTATING_EDITORIAL_ANGLES: EditorialLinerAngle[] = [
  'album_story',
  'inspiration',
  'awards',
  'artist_trivia',
];

function computeDayOfYear(dateKey: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
  if (!m) return 1;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const start = Date.UTC(year, 0, 0);
  const current = Date.UTC(year, month - 1, day);
  return Math.max(1, Math.floor((current - start) / 86_400_000));
}

function parseReleaseYear(releaseDate?: string): number | undefined {
  if (!releaseDate) return undefined;
  const m = /^(\d{4})/.exec(releaseDate.trim());
  if (!m) return undefined;
  const yr = Number(m[1]);
  if (yr < 1920 || yr > 2035) return undefined;
  return yr;
}

function yearToDecade(year: number): DashboardDecadeKey {
  if (year < 1990) return 'before90s';
  if (year < 2000) return '90s';
  if (year < 2010) return '00s';
  if (year < 2020) return '10s';
  return '20s';
}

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

function pickSeeded<T>(items: T[], rand: () => number): T | null {
  if (items.length === 0) return null;
  const idx = Math.floor(rand() * items.length);
  return items[idx] ?? items[0] ?? null;
}

function extractJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1]?.trim() || (() => {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    return start >= 0 && end > start ? trimmed.slice(start, end + 1) : trimmed;
  })();
  try {
    const parsed = JSON.parse(candidate) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function cleanEditorialText(input: string): string {
  return input
    .replace(/—+/g, '，')
    .replace(/\s+/g, ' ')
    .trim();
}

function pickRepresentativeVariant(entry: EnrichedLibraryEntry): {
  platform: Platform;
  trackId: string;
} {
  return {
    platform: entry.dto.platform,
    trackId: entry.dto.trackId,
  };
}

function decadeLabelZh(d: DashboardDecadeKey): string {
  switch (d) {
    case 'before90s':
      return '80s 及以前';
    case '90s':
      return '90 年代';
    case '00s':
      return '00 年代';
    case '10s':
      return '10 年代';
    case '20s':
      return '20 年代';
  }
}

function decadeLabelEn(d: DashboardDecadeKey): string {
  switch (d) {
    case 'before90s':
      return 'Pre-90s';
    case '90s':
      return '1990s';
    case '00s':
      return '2000s';
    case '10s':
      return '2010s';
    case '20s':
      return '2020s';
  }
}

export class DashboardHomeService {
  constructor(
    private readonly ctx: DbContext,
    private readonly syncService: SyncService,
    private readonly dailyMixService: DailyMixService,
    private readonly dailyDiscoveryService: DailyDiscoveryService,
    private readonly deadTrackMonitor: DeadTrackMonitorService,
  ) {}

  private resolveLlmConfig(): AiSettings | null {
    const discoveryAi = this.syncService.getAiSettingsForScope('discovery');
    if (discoveryAi.mode !== 'disabled' && discoveryAi.model?.trim()) {
      return discoveryAi;
    }
    const full = this.syncService.getAiSettings();
    if (full.cloud?.enabled && full.cloud.model?.trim()) {
      return {
        mode: 'openai_compatible',
        baseUrl: full.cloud.baseUrl,
        model: full.cloud.model,
        ...(full.cloud.apiKey ? { apiKey: full.cloud.apiKey } : {}),
      };
    }
    if (full.ollama?.enabled && full.ollama.model?.trim()) {
      return {
        mode: 'ollama',
        baseUrl: full.ollama.baseUrl,
        model: full.ollama.model,
      };
    }
    if (full.mode !== 'disabled' && full.model?.trim()) {
      return full;
    }
    return null;
  }

  private getTodayDateKey(userId: string): string {
    try {
      const cfg = this.dailyMixService.getConfig(userId);
      return formatDateKeyInTimezone(new Date(), cfg.timezone);
    } catch {
      return formatDateKeyInTimezone(new Date(), resolveDefaultTimezone());
    }
  }

  private buildPassport(
    userId: string,
    entries: EnrichedLibraryEntry[],
    dateKey: string,
    lensOffset = 0,
    excludeLens?: string,
  ): DashboardPassportDto {
    const accounts = this.ctx.db
      .select()
      .from(platformAccounts)
      .where(eq(platformAccounts.userId, userId))
      .all();
    const connectedPlatforms = [
      ...new Set(accounts.map((a) => a.platform as Platform).filter((p) => MUSIC_PLATFORMS.has(p))),
    ];

    let totalDurationMs = 0;
    let multiPlatformGemsCount = 0;
    let classifiedCount = 0;
    let studioCount = 0;

    interface ArtistAgg {
      displayName: string;
      count: number;
      multiPlatformCount: number;
      earliestYear?: number;
      platforms: Set<Platform>;
      coverUrl?: string;
      sampleTrackTitle?: string;
    }
    const artistMap = new Map<string, ArtistAgg>();
    interface AlbumAgg {
      albumName: string;
      artistName: string;
      count: number;
      year?: number;
      coverUrl?: string;
      sampleTrackTitle?: string;
    }
    const albumMap = new Map<string, AlbumAgg>();
    const platformCounts = new Map<Platform, number>();
    const decadeCounts: Record<DashboardDecadeKey, number> = {
      before90s: 0,
      '90s': 0,
      '00s': 0,
      '10s': 0,
      '20s': 0,
    };
    const decadeArtists: Record<DashboardDecadeKey, Map<string, ArtistAgg>> = {
      before90s: new Map(),
      '90s': new Map(),
      '00s': new Map(),
      '10s': new Map(),
      '20s': new Map(),
    };
    let oldestTrack: DashboardPassportDto['oldestTrack'] = null;
    let newestYear: number | null = null;

    for (const entry of entries) {
      const dto = entry.dto;
      if (dto.durationMs && dto.durationMs > 0 && dto.durationMs < 3_600_000) {
        totalDurationMs += dto.durationMs;
      }
      if (entry.platforms.size >= 3) {
        multiPlatformGemsCount += 1;
      }
      if (dto.versionType && dto.versionType !== 'UNKNOWN') {
        classifiedCount += 1;
        if (dto.versionType === 'STUDIO') studioCount += 1;
      }

      for (const p of entry.platforms) {
        if (!MUSIC_PLATFORMS.has(p)) continue;
        platformCounts.set(p, (platformCounts.get(p) ?? 0) + 1);
      }

      const yr = parseReleaseYear(dto.releaseDate);
      const primaryArtist = dto.artists[0]?.trim();
      const albumName = dto.album?.trim();
      if (albumName && primaryArtist) {
        const albumKey = `${albumName.toLowerCase()}::${primaryArtist.toLowerCase()}`;
        const existingAlbum = albumMap.get(albumKey);
        if (existingAlbum) {
          existingAlbum.count += 1;
          if (!existingAlbum.coverUrl && dto.coverUrl) existingAlbum.coverUrl = dto.coverUrl;
          if (!existingAlbum.year && yr) existingAlbum.year = yr;
        } else {
          albumMap.set(albumKey, {
            albumName,
            artistName: primaryArtist,
            count: 1,
            ...(yr ? { year: yr } : {}),
            ...(dto.coverUrl ? { coverUrl: dto.coverUrl } : {}),
            sampleTrackTitle: dto.title,
          });
        }
      }
      if (primaryArtist) {
        const key = primaryArtist.toLowerCase();
        const existing = artistMap.get(key);
        if (existing) {
          existing.count += 1;
          if (entry.platforms.size >= 2) existing.multiPlatformCount += 1;
          for (const p of entry.platforms) {
            if (MUSIC_PLATFORMS.has(p)) existing.platforms.add(p);
          }
          if (yr && (!existing.earliestYear || yr < existing.earliestYear)) {
            existing.earliestYear = yr;
          }
          if (!existing.coverUrl && dto.coverUrl) {
            existing.coverUrl = dto.coverUrl;
            existing.sampleTrackTitle = dto.title;
          }
        } else {
          const pSet = new Set<Platform>();
          for (const p of entry.platforms) {
            if (MUSIC_PLATFORMS.has(p)) pSet.add(p);
          }
          artistMap.set(key, {
            displayName: primaryArtist,
            count: 1,
            multiPlatformCount: entry.platforms.size >= 2 ? 1 : 0,
            ...(yr ? { earliestYear: yr } : {}),
            platforms: pSet,
            ...(dto.coverUrl ? { coverUrl: dto.coverUrl } : {}),
            sampleTrackTitle: dto.title,
          });
        }

        if (yr) {
          const dec = yearToDecade(yr);
          const decMap = decadeArtists[dec];
          const decExisting = decMap.get(key);
          if (decExisting) {
            decExisting.count += 1;
            if (!decExisting.coverUrl && dto.coverUrl) {
              decExisting.coverUrl = dto.coverUrl;
              decExisting.sampleTrackTitle = dto.title;
            }
          } else {
            decMap.set(key, {
              displayName: primaryArtist,
              count: 1,
              multiPlatformCount: entry.platforms.size >= 2 ? 1 : 0,
              earliestYear: yr,
              platforms: new Set<Platform>(),
              ...(dto.coverUrl ? { coverUrl: dto.coverUrl } : {}),
              sampleTrackTitle: dto.title,
            });
          }
        }
      }

      if (yr) {
        decadeCounts[yearToDecade(yr)] += 1;
        if (!newestYear || yr > newestYear) newestYear = yr;
        if (yr >= 1950 && (!oldestTrack || yr < oldestTrack.year)) {
          oldestTrack = {
            title: dto.title,
            artist: primaryArtist || dto.artists.join(' / ') || 'Unknown',
            year: yr,
            ...(dto.coverUrl ? { coverUrl: dto.coverUrl } : {}),
          };
        }
      }
    }

    const totalPlatformHits = [...platformCounts.values()].reduce((a, b) => a + b, 0);
    const platformFootprint: DashboardPlatformFootprintDto[] = [...platformCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .map(([platform, trackCount]) => ({
        platform,
        trackCount,
        percentage:
          totalPlatformHits > 0 ? Math.round((trackCount / totalPlatformHits) * 100) : 0,
      }));

    const allRankedArtists = [...artistMap.values()].sort((a, b) => b.count - a.count);
    const toArtistDto = (a: ArtistAgg): DashboardTopArtistDto => ({
      name: a.displayName,
      trackCount: a.count,
      ...(a.coverUrl ? { coverUrl: a.coverUrl } : {}),
      ...(a.sampleTrackTitle ? { sampleTrackTitle: a.sampleTrackTitle } : {}),
    });
    const topArtists: DashboardTopArtistDto[] = allRankedArtists.slice(0, 3).map(toArtistDto);

    const totalDated = Object.values(decadeCounts).reduce((a, b) => a + b, 0);
    const orderedDecades: DashboardDecadeKey[] = ['before90s', '90s', '00s', '10s', '20s'];
    const eras: DashboardEraBucketDto[] = orderedDecades.map((decade) => ({
      decade,
      count: decadeCounts[decade],
      percentage: totalDated > 0 ? Math.round((decadeCounts[decade] / totalDated) * 100) : 0,
    }));

    let dominantDecade: DashboardDecadeKey | null = null;
    let dominantDecadeCount = 0;
    for (const bucket of eras) {
      if (bucket.count > dominantDecadeCount) {
        dominantDecadeCount = bucket.count;
        dominantDecade = bucket.decade;
      }
    }

    const studioRatio =
      classifiedCount > 0 ? Math.round((studioCount / classifiedCount) * 100) : 100;

    // Derive crisp, human-sounding personality title & badges
    let titleZh = '私藏唱片客厅';
    let titleEn = 'Curated Listening Room';
    if (connectedPlatforms.length >= 4 && entries.length >= 200) {
      titleZh = '跨平台游牧乐迷';
      titleEn = 'Cross-Platform Nomad';
    } else if (dominantDecade === '00s' && totalDated >= 30) {
      titleZh = '千禧旋律收藏家';
      titleEn = '2000s Melody Collector';
    } else if ((dominantDecade === '90s' || dominantDecade === 'before90s') && totalDated >= 30) {
      titleZh = '黄金年代唱片控';
      titleEn = 'Golden Era Crate Digger';
    } else if (dominantDecade === '20s' && totalDated >= 30) {
      titleZh = '新声脉搏捕手';
      titleEn = 'New Wave Listener';
    } else if (entries.length >= 800) {
      titleZh = '深夜唱片店常客';
      titleEn = 'Midnight Crate Digger';
    }

    const badgesZh: string[] = [];
    const badgesEn: string[] = [];
    if (connectedPlatforms.length >= 2) {
      badgesZh.push(`跨 ${connectedPlatforms.length} 平台曲库`);
      badgesEn.push(`${connectedPlatforms.length} Platforms`);
    }
    if (dominantDecade && totalDated >= 10) {
      const pct = eras.find((e) => e.decade === dominantDecade)?.percentage ?? 0;
      if (pct >= 20) {
        badgesZh.push(`${decadeLabelZh(dominantDecade)}浓度 ${pct}%`);
        badgesEn.push(`${pct}% ${decadeLabelEn(dominantDecade)}`);
      }
    }
    const totalAlbums = albumMap.size;
    if (studioRatio >= 85 && classifiedCount >= 20) {
      badgesZh.push(`录音室原版 ${studioRatio}%`);
      badgesEn.push(`${studioRatio}% Studio`);
    } else if (totalAlbums >= 10) {
      badgesZh.push(`收录 ${totalAlbums} 张专辑`);
      badgesEn.push(`${totalAlbums} Albums`);
    }
    if (topArtists[0] && badgesZh.length < 3) {
      badgesZh.push(`最常收 ${topArtists[0].name}`);
      badgesEn.push(`Top: ${topArtists[0].name}`);
    }

    // Build daily rotating spotlight edition (up to 20 data-driven categories with daily micro-variation)
    const dayOfYear = computeDayOfYear(dateKey);
    const {
      spotlight: dailySpotlight,
      scoreEntry: scoreEntryForLens,
      focusArtistKey,
    } = buildDailyPassportSpotlight({
      userId,
      dateKey,
      dayOfYear,
      lensOffset,
      excludeLens,
      totalDurationMs,
      entries,
      connectedPlatforms,
      allRankedArtists,
      topArtists,
      albumMap,
      eras,
      decadeArtists,
      oldestTrack,
      newestYear,
      studioRatio,
      personaTitleZh: titleZh,
      personaTitleEn: titleEn,
      personaBadgesZh: badgesZh.slice(0, 3),
      personaBadgesEn: badgesEn.slice(0, 3),
    });

    // Build 12-cover real mosaic wall (daily rotating + tuned to today's spotlight lens!)
    const coverCandidates = entries.filter(
      (e) => Boolean(e.dto.coverUrl) && !e.dto.archived,
    );
    const rand = seededRandom(
      hashSeed(`mosaic:${userId}:${dateKey}:${dailySpotlight.kind}:${lensOffset}`),
    );
    const scoredCovers = coverCandidates
      .map((e) => ({
        entry: e,
        score:
          scoreEntryForLens(e) +
          (e.dto.starred ? 2 : 0) +
          rand() * 4.5,
      }))
      .sort((a, b) => b.score - a.score);

    const mosaicCovers: DashboardMosaicCoverDto[] = [];
    const seenCoverUrls = new Set<string>();
    const seenAlbumKeys = new Set<string>();
    const artistCap = new Map<string, number>();

    for (const { entry } of scoredCovers) {
      if (mosaicCovers.length >= 12) break;
      const cover = entry.dto.coverUrl?.trim();
      if (!cover || seenCoverUrls.has(cover)) continue;
      const albumKey = (entry.dto.album || entry.dto.title).trim().toLowerCase();
      if (seenAlbumKeys.has(albumKey)) continue;
      const primary = (entry.dto.artists[0] || '').trim().toLowerCase();
      const artistUsed = artistCap.get(primary) ?? 0;
      const maxForArtist = focusArtistKey && primary === focusArtistKey ? 3 : 2;
      if (primary && artistUsed >= maxForArtist && scoredCovers.length > 24) continue;

      seenCoverUrls.add(cover);
      seenAlbumKeys.add(albumKey);
      if (primary) artistCap.set(primary, artistUsed + 1);

      const rep = pickRepresentativeVariant(entry);
      const yr = parseReleaseYear(entry.dto.releaseDate);
      const platformTracks: Partial<Record<Platform, string>> = {
        [rep.platform]: rep.trackId,
      };
      for (const mk of entry.memberKeys) {
        const sepIdx = mk.indexOf(':');
        if (sepIdx <= 0) continue;
        const p = mk.slice(0, sepIdx) as Platform;
        const tid = mk.slice(sepIdx + 1).trim();
        if (tid && MUSIC_PLATFORMS.has(p) && !platformTracks[p]) {
          platformTracks[p] = tid;
        }
      }
      mosaicCovers.push({
        key: entry.dto.cacheKey,
        title: entry.dto.title,
        artists: entry.dto.artists,
        ...(entry.dto.album ? { album: entry.dto.album } : {}),
        coverUrl: cover,
        ...(entry.dto.previewUrl ? { previewUrl: entry.dto.previewUrl } : {}),
        ...(entry.dto.durationMs ? { durationMs: entry.dto.durationMs } : {}),
        platform: rep.platform,
        trackId: rep.trackId,
        platformTracks,
        ...(entry.dto.isrc ? { isrc: entry.dto.isrc } : {}),
        ...(yr ? { releaseYear: yr } : {}),
        platformCount: entry.platforms.size,
      });
    }

    return {
      totalTracks: entries.length,
      totalArtists: artistMap.size,
      totalDurationMs,
      connectedPlatforms,
      platformFootprint,
      topArtists,
      eras,
      dominantDecade,
      oldestTrack,
      multiPlatformGemsCount,
      studioRatio,
      persona: {
        titleZh,
        titleEn,
        badgesZh: badgesZh.slice(0, 3),
        badgesEn: badgesEn.slice(0, 3),
      },
      dailySpotlight,
      mosaicCovers,
    };
  }

  private buildTodayPulse(userId: string): DashboardTodayPulseDto {
    // 1. Prefer Official Daily Mix overlaps or fetched today mix
    try {
      const mixView = this.dailyMixService.getDailyMixView(undefined, userId);
      if (mixView.groups.length > 0) {
        const overlaps = mixView.comparable ? mixView.groups.filter((g) => g.isOverlap) : [];
        const useOverlapMode = overlaps.length > 0;
        const picked = (useOverlapMode ? overlaps : mixView.groups).slice(0, 4);
        const tracks: DashboardPulseTrackDto[] = picked.map((grp) => {
          const rep = grp.occurrences[0];
          return {
            key: grp.groupKey,
            title: grp.title,
            artists: grp.artists,
            ...(grp.album ? { album: grp.album } : {}),
            ...(grp.coverUrl ? { coverUrl: grp.coverUrl } : {}),
            ...(grp.previewUrl ? { previewUrl: grp.previewUrl } : {}),
            ...(grp.durationMs ? { durationMs: grp.durationMs } : {}),
            ...(grp.isrc ? { isrc: grp.isrc } : {}),
            platform: rep?.platform ?? 'netease',
            trackId: rep?.track.trackId ?? grp.groupKey,
            ...(grp.matchReason ? { badgeText: grp.matchReason } : {}),
            ranks: grp.occurrences.map((o) => ({ platform: o.platform, rank: o.rank })),
          };
        });
        return {
          mode: useOverlapMode ? 'daily_mix_overlap' : 'daily_mix',
          dateKey: mixView.dateKey,
          overlapCount: overlaps.length,
          totalCount: mixView.summary.totalGroups,
          tracks,
        };
      }
    } catch {
      // fall through
    }

    // 2. Fall back to latest Daily Discovery run
    const latestRun = this.ctx.db
      .select()
      .from(dailyDiscoveryRuns)
      .where(eq(dailyDiscoveryRuns.userId, userId))
      .orderBy(desc(dailyDiscoveryRuns.createdAt))
      .limit(1)
      .get();

    if (latestRun) {
      const ddTracks = this.ctx.db
        .select()
        .from(dailyDiscoveryTracks)
        .where(eq(dailyDiscoveryTracks.runId, latestRun.id))
        .orderBy(dailyDiscoveryTracks.position)
        .limit(4)
        .all();

      if (ddTracks.length > 0) {
        return {
          mode: 'daily_discovery',
          dateKey: latestRun.runDate,
          overlapCount: 0,
          totalCount: latestRun.trackCount || ddTracks.length,
          tracks: ddTracks.map((tr) => {
            let artists: string[] = [];
            try {
              artists = JSON.parse(tr.artistsJson) as string[];
            } catch {
              artists = [];
            }
            let links: Partial<Record<Platform, { trackId?: string }>> = {};
            try {
              links = JSON.parse(tr.platformLinksJson) as Partial<
                Record<Platform, { trackId?: string }>
              >;
            } catch {
              links = {};
            }
            const firstLinkEntry = Object.entries(links)[0];
            const platform = (firstLinkEntry?.[0] as Platform | undefined) ?? 'qqmusic';
            const trackId = firstLinkEntry?.[1]?.trackId ?? tr.id;
            return {
              key: tr.id,
              title: tr.title,
              artists,
              ...(tr.album ? { album: tr.album } : {}),
              ...(tr.coverUrl ? { coverUrl: tr.coverUrl } : {}),
              ...(tr.previewUrl ? { previewUrl: tr.previewUrl } : {}),
              ...(tr.durationMs ? { durationMs: tr.durationMs } : {}),
              ...(tr.isrc ? { isrc: tr.isrc } : {}),
              platform,
              trackId,
              ...(tr.reason ? { badgeText: tr.reason } : {}),
            };
          }),
        };
      }
    }

    return {
      mode: 'empty',
      dateKey: null,
      overlapCount: 0,
      totalCount: 0,
      tracks: [],
    };
  }

  private buildTimeCapsule(
    userId: string,
    entries: EnrichedLibraryEntry[],
    dateKey: string,
    shuffle: number,
  ): DashboardTimeCapsuleTrackDto[] {
    if (entries.length === 0) return [];
    const active = entries.filter((e) => !e.dto.archived);
    const pool = active.filter((e) => Boolean(e.dto.coverUrl));
    const usable = pool.length >= 3 ? pool : active.length > 0 ? active : entries;

    const rand = seededRandom(hashSeed(`capsule:${userId}:${dateKey}:${shuffle}`));
    const chosen: Array<{
      entry: EnrichedLibraryEntry;
      tagKind: DashboardCapsuleTagKind;
      tagMeta?: string;
    }> = [];
    const usedIds = new Set<string>();
    const usedArtists = new Set<string>();

    const tryPickFrom = (
      candidates: EnrichedLibraryEntry[],
      tagKind: DashboardCapsuleTagKind,
      metaFn?: (e: EnrichedLibraryEntry) => string | undefined,
    ): boolean => {
      const filtered = candidates.filter((e) => {
        if (usedIds.has(e.dto.cacheKey)) return false;
        const a = (e.dto.artists[0] || '').trim().toLowerCase();
        if (a && usedArtists.has(a)) return false;
        return true;
      });
      const picked = pickSeeded(filtered, rand);
      if (!picked) return false;
      usedIds.add(picked.dto.cacheKey);
      const a = (picked.dto.artists[0] || '').trim().toLowerCase();
      if (a) usedArtists.add(a);
      chosen.push({ entry: picked, tagKind, tagMeta: metaFn?.(picked) });
      return true;
    };

    // Slot 1: Deep-collected album pick (>= 3 tracks saved from the same album) or top artist pick
    const albumCounts = new Map<string, number>();
    const artistCounts = new Map<string, number>();
    for (const e of usable) {
      const a = (e.dto.artists[0] || '').trim().toLowerCase();
      if (a) artistCounts.set(a, (artistCounts.get(a) ?? 0) + 1);
      const alb = (e.dto.album || '').trim().toLowerCase();
      if (alb && a) {
        const ak = `${alb}::${a}`;
        albumCounts.set(ak, (albumCounts.get(ak) ?? 0) + 1);
      }
    }
    const albumGemPool = usable.filter((e) => {
      const a = (e.dto.artists[0] || '').trim().toLowerCase();
      const alb = (e.dto.album || '').trim().toLowerCase();
      return Boolean(alb && a && (albumCounts.get(`${alb}::${a}`) ?? 0) >= 3);
    });
    if (
      !tryPickFrom(albumGemPool, 'album_gem', (e) => {
        const a = (e.dto.artists[0] || '').trim().toLowerCase();
        const alb = (e.dto.album || '').trim().toLowerCase();
        return String(albumCounts.get(`${alb}::${a}`) ?? 3);
      })
    ) {
      const topArtistPool = usable.filter(
        (e) => (artistCounts.get((e.dto.artists[0] || '').trim().toLowerCase()) ?? 0) >= 4,
      );
      tryPickFrom(topArtistPool, 'top_artist');
    }

    // Slot 2: Vintage throwback (<= 2014)
    const vintagePool = usable.filter((e) => {
      const yr = parseReleaseYear(e.dto.releaseDate);
      return Boolean(yr && yr <= 2014);
    });
    tryPickFrom(vintagePool, 'vintage', (e) => {
      const yr = parseReleaseYear(e.dto.releaseDate);
      return yr ? String(yr) : undefined;
    });

    // Slot 3: Live/Acoustic gem or starred favorite
    const livePool = usable.filter(
      (e) => e.dto.versionType === 'LIVE' || e.dto.versionType === 'ACOUSTIC',
    );
    if (!tryPickFrom(livePool, 'live_gem')) {
      const starredPool = usable.filter((e) => e.dto.starred);
      tryPickFrom(starredPool, 'artist_favorite');
    }

    // Slot 4: Starred favorite or deep cut (fill up to 4 tracks to match left pulse card height)
    if (chosen.length < 4) {
      const starredPool = usable.filter((e) => e.dto.starred);
      tryPickFrom(starredPool, 'artist_favorite');
    }

    let guard = 0;
    while (chosen.length < 4 && guard < 16) {
      guard += 1;
      const ok = tryPickFrom(usable, 'deep_cut', (e) => {
        const yr = parseReleaseYear(e.dto.releaseDate);
        return yr ? String(yr) : undefined;
      });
      if (!ok) {
        // Fallback allowing same artist if user has fewer than 4 distinct artists
        const remaining = usable.filter((e) => !usedIds.has(e.dto.cacheKey));
        const picked = pickSeeded(remaining, rand);
        if (!picked) break;
        usedIds.add(picked.dto.cacheKey);
        const yr = parseReleaseYear(picked.dto.releaseDate);
        chosen.push({
          entry: picked,
          tagKind: 'deep_cut',
          tagMeta: yr ? String(yr) : undefined,
        });
      }
    }

    return chosen.map(({ entry, tagKind, tagMeta }) => {
      const rep = pickRepresentativeVariant(entry);
      const yr = parseReleaseYear(entry.dto.releaseDate);
      return {
        key: entry.dto.cacheKey,
        title: entry.dto.title,
        artists: entry.dto.artists,
        ...(entry.dto.album ? { album: entry.dto.album } : {}),
        ...(entry.dto.coverUrl ? { coverUrl: entry.dto.coverUrl } : {}),
        ...(entry.dto.previewUrl ? { previewUrl: entry.dto.previewUrl } : {}),
        ...(entry.dto.durationMs ? { durationMs: entry.dto.durationMs } : {}),
        ...(entry.dto.isrc ? { isrc: entry.dto.isrc } : {}),
        platform: rep.platform,
        trackId: rep.trackId,
        platforms: [...entry.platforms],
        ...(yr ? { releaseYear: yr } : {}),
        tagKind,
        ...(tagMeta ? { tagMeta } : {}),
      };
    });
  }

  private pickLinerNoteCandidate(
    userId: string,
    entries: EnrichedLibraryEntry[],
    dateKey: string,
    excludeKeys: Set<string>,
    salt: string,
  ): { entry: EnrichedLibraryEntry; artistTrackCount: number } | null {
    if (entries.length === 0) return null;
    const artistCounts = new Map<string, number>();
    for (const e of entries) {
      const a = (e.dto.artists[0] || '').trim().toLowerCase();
      if (a) artistCounts.set(a, (artistCounts.get(a) ?? 0) + 1);
    }

    const active = entries.filter((e) => !e.dto.archived && e.dto.title.trim() && e.dto.artists.length > 0);
    const basePool = active.length > 0 ? active : entries;

    // Prefer studio tracks with cover art & artists with multiple tracks in library (more recognizable)
    let richPool = basePool.filter(
      (e) =>
        !excludeKeys.has(e.dto.cacheKey) &&
        Boolean(e.dto.coverUrl) &&
        e.dto.versionType !== 'INSTRUMENTAL' &&
        e.dto.versionType !== 'REMIX',
    );
    if (richPool.length === 0) {
      richPool = basePool.filter((e) => !excludeKeys.has(e.dto.cacheKey));
    }
    if (richPool.length === 0) {
      richPool = basePool;
    }

    // Top weighted pool: top 120 tracks ranked by artist familiarity + multi-platform presence
    const ranked = [...richPool].sort((a, b) => {
      const aScore =
        Math.min(12, artistCounts.get((a.dto.artists[0] || '').trim().toLowerCase()) ?? 1) +
        a.platforms.size * 2 +
        (a.dto.album ? 2 : 0) +
        (a.dto.releaseDate ? 2 : 0);
      const bScore =
        Math.min(12, artistCounts.get((b.dto.artists[0] || '').trim().toLowerCase()) ?? 1) +
        b.platforms.size * 2 +
        (b.dto.album ? 2 : 0) +
        (b.dto.releaseDate ? 2 : 0);
      return bScore - aScore;
    });

    const topSlice = ranked.slice(0, Math.min(120, ranked.length));
    const rand = seededRandom(hashSeed(`liner:${userId}:${dateKey}:${salt}`));
    const picked = pickSeeded(topSlice, rand);
    if (!picked) return null;
    const artistTrackCount =
      artistCounts.get((picked.dto.artists[0] || '').trim().toLowerCase()) ?? 1;
    return { entry: picked, artistTrackCount };
  }

  private buildLocalLinerNote(
    entry: EnrichedLibraryEntry,
    artistTrackCount: number,
    dateKey: string,
    locale: 'zh' | 'en',
    aiAvailable: boolean,
    needsEnrich = true,
  ): DashboardLinerNoteDto {
    const rep = pickRepresentativeVariant(entry);
    const yr = parseReleaseYear(entry.dto.releaseDate);
    const primaryArtist = entry.dto.artists[0] || (locale === 'en' ? 'Unknown Artist' : '未知歌手');
    const platforms = [...entry.platforms];
    const platformLabels = platforms
      .map((p) => (locale === 'en' ? p : PLATFORM_NAMES_ZH[p] || p))
      .slice(0, 4)
      .join(' / ');

    const trackDto: DashboardLinerNoteTrackDto = {
      key: entry.dto.cacheKey,
      title: entry.dto.title,
      artists: entry.dto.artists,
      ...(entry.dto.album ? { album: entry.dto.album } : {}),
      ...(entry.dto.coverUrl ? { coverUrl: entry.dto.coverUrl } : {}),
      ...(entry.dto.previewUrl ? { previewUrl: entry.dto.previewUrl } : {}),
      ...(entry.dto.durationMs ? { durationMs: entry.dto.durationMs } : {}),
      ...(entry.dto.isrc ? { isrc: entry.dto.isrc } : {}),
      platform: rep.platform,
      trackId: rep.trackId,
      ...(yr ? { releaseYear: yr } : {}),
      platforms,
      artistTrackCount,
    };

    const tags: string[] = [];
    if (yr) tags.push(String(yr));
    if (entry.dto.album) tags.push(entry.dto.album);
    if (platforms.length >= 2) {
      tags.push(locale === 'en' ? `${platforms.length} platforms` : `跨 ${platforms.length} 平台收藏`);
    }

    if (locale === 'en') {
      const headline = yr
        ? `From your ${yr} shelf: ${entry.dto.title}`
        : `From your library: ${entry.dto.title}`;
      const parts: string[] = [];
      if (entry.dto.album && yr) {
        parts.push(`Featured on ${primaryArtist}'s "${entry.dto.album}" (${yr}).`);
      } else if (entry.dto.album) {
        parts.push(`Part of ${primaryArtist}'s album "${entry.dto.album}".`);
      } else {
        parts.push(`A track by ${primaryArtist} from your synced music collection.`);
      }
      if (artistTrackCount >= 3) {
        parts.push(`You have collected ${artistTrackCount} tracks by ${primaryArtist} across your library.`);
      }
      if (platforms.length >= 2) {
        parts.push(`Currently saved on ${platforms.length} platforms (${platformLabels}).`);
      }
      return {
        id: `local:${dateKey}:${entry.dto.cacheKey}`,
        dateKey,
        source: 'local',
        sourceName: null,
        sourceUrl: null,
        aiAvailable,
        needsAiEnrich: needsEnrich,
        category: 'library_memory',
        headline,
        story: parts.join(' '),
        funFact: null,
        tags: tags.slice(0, 3),
        track: trackDto,
        generatedAt: Date.now(),
      };
    }

    const headline = yr
      ? `${yr} 年唱片架上的一首老朋友`
      : `翻出你曲库里的《${entry.dto.title}》`;
    const parts: string[] = [];
    if (entry.dto.album && yr) {
      parts.push(`这首《${entry.dto.title}》收录在 ${primaryArtist} 于 ${yr} 年发行的专辑《${entry.dto.album}》中。`);
    } else if (entry.dto.album) {
      parts.push(`这首《${entry.dto.title}》收录在 ${primaryArtist} 的《${entry.dto.album}》中。`);
    } else {
      parts.push(`来自 ${primaryArtist} 的这首《${entry.dto.title}》，一直静静躺在你的曲库里。`);
    }
    if (artistTrackCount >= 3) {
      parts.push(`你的曲库一共收藏了 ${artistTrackCount} 首 ${primaryArtist} 的作品。`);
    }
    if (platforms.length >= 2) {
      parts.push(`它同时出现在你的 ${platforms.length} 个平台歌单中（${platformLabels}）。`);
    }

    return {
      id: `local:${dateKey}:${entry.dto.cacheKey}`,
      dateKey,
      source: 'local',
      sourceName: null,
      sourceUrl: null,
      aiAvailable,
      needsAiEnrich: needsEnrich,
      category: 'library_memory',
      headline,
      story: parts.join(''),
      funFact: null,
      tags: tags.slice(0, 3),
      track: trackDto,
      generatedAt: Date.now(),
    };
  }

  private mapLinerNoteRow(
    row: typeof dailyLinerNotes.$inferSelect,
    aiAvailable: boolean,
  ): DashboardLinerNoteDto {
    let tags: string[] = [];
    try {
      tags = JSON.parse(row.tagsJson) as string[];
    } catch {
      tags = [];
    }
    let track: DashboardLinerNoteTrackDto;
    try {
      track = JSON.parse(row.trackJson) as DashboardLinerNoteTrackDto;
    } catch {
      track = {
        key: row.trackKey,
        title: row.headline,
        artists: [],
        platform: 'netease',
        trackId: row.trackKey,
        platforms: [],
        artistTrackCount: 1,
      };
    }
    const category = VALID_LINER_CATEGORIES.has(row.category as DashboardLinerNoteCategory)
      ? (row.category as DashboardLinerNoteCategory)
      : 'album_story';
    const source: DashboardLinerNoteDto['source'] =
      row.source === 'ai' ? 'ai' : row.source === 'web' ? 'web' : 'local';

    return {
      id: row.id,
      dateKey: row.dateKey,
      source,
      sourceName: row.sourceName ?? null,
      sourceUrl: row.sourceUrl ?? null,
      aiAvailable,
      needsAiEnrich: source === 'local' && aiAvailable,
      category,
      headline: row.headline,
      story: row.story,
      funFact: row.funFact ?? null,
      tags,
      track,
      generatedAt: row.createdAt,
    };
  }

  private buildLightStatus(userId: string): DashboardLightStatusDto {
    const pendingItems = this.ctx.sqlite
      .prepare(
        `SELECT i.id, i.title FROM inbox_items i
         WHERE i.user_id = ?
           AND (
             i.parse_status = 'PARSING'
             OR EXISTS (
               SELECT 1 FROM inbox_tracks t
               WHERE t.item_id = i.id AND t.status IN ('PENDING', 'VERIFYING')
             )
           )
         ORDER BY i.created_at DESC`,
      )
      .all(userId) as Array<{ id: string; title: string }>;

    const openDeadRow = this.ctx.sqlite
      .prepare(
        `SELECT COUNT(*) AS cnt FROM dead_track_findings d
         WHERE d.status = 'OPEN'
           AND EXISTS (
             SELECT 1 FROM platform_accounts a
             WHERE a.id = d.account_id AND a.user_id = ?
           )`,
      )
      .get(userId) as { cnt: number } | undefined;

    const latestRadar = this.ctx.db
      .select()
      .from(releaseRadarRuns)
      .where(eq(releaseRadarRuns.userId, userId))
      .orderBy(desc(releaseRadarRuns.scannedAt))
      .limit(1)
      .get();

    const rules = this.ctx.db
      .select({ enabled: syncRules.enabled, pollIntervalMinutes: syncRules.pollIntervalMinutes })
      .from(syncRules)
      .where(eq(syncRules.userId, userId))
      .all();
    const scheduledRulesCount = rules.filter((r) => r.enabled && r.pollIntervalMinutes > 0).length;

    let dailyDiscoveryEnabled = false;
    let dailyDiscoveryTime: string | null = null;
    try {
      const dd = this.dailyDiscoveryService.getConfig();
      dailyDiscoveryEnabled = Boolean(dd.enabled);
      dailyDiscoveryTime = dd.enabled ? dd.scheduleTime || '07:30' : null;
    } catch {
      // ignore
    }

    let dailyMixEnabled = false;
    let dailyMixTime: string | null = null;
    try {
      const dm = this.dailyMixService.getConfig(userId);
      dailyMixEnabled = Boolean(dm.enabled);
      dailyMixTime = dm.enabled ? dm.scheduleTime || '08:00' : null;
    } catch {
      // ignore
    }

    let deadTrackEnabled = false;
    let deadTrackTime: string | null = null;
    try {
      const dt = this.deadTrackMonitor.getSettings();
      deadTrackEnabled = Boolean(dt.enabled);
      deadTrackTime = dt.enabled ? dt.timeOfDay || null : null;
    } catch {
      // ignore
    }

    return {
      pendingInboxItems: pendingItems.length,
      latestInboxTitle: pendingItems[0]?.title ?? null,
      openDeadTracks: openDeadRow?.cnt ?? 0,
      latestRadarTracks: latestRadar?.trackCount ?? 0,
      latestRadarDate: latestRadar?.scannedAt
        ? formatDateKeyInTimezone(new Date(latestRadar.scannedAt), resolveDefaultTimezone())
        : null,
      scheduledRulesCount,
      dailyDiscoveryEnabled,
      dailyDiscoveryTime,
      dailyMixEnabled,
      dailyMixTime,
      deadTrackEnabled,
      deadTrackTime,
    };
  }

  private getIntroQuizHistoryKey(userId: string): string {
    return `intro_quiz_history:${userId}`;
  }

  private loadIntroQuizHistory(userId: string): {
    recentKeys: string[];
    recentArtists: string[];
    dailyDateKey?: string;
    dailyQuiz?: DashboardIntroQuizDto;
  } {
    const row = this.ctx.db
      .select()
      .from(appSettings)
      .where(eq(appSettings.key, this.getIntroQuizHistoryKey(userId)))
      .get();
    if (!row?.valueEncrypted) {
      return { recentKeys: [], recentArtists: [] };
    }
    try {
      const parsed = decryptJson<{
        recentKeys?: unknown;
        recentArtists?: unknown;
        dailyDateKey?: unknown;
        dailyQuiz?: DashboardIntroQuizDto;
      }>(row.valueEncrypted, this.ctx.dataDir);
      return {
        recentKeys: Array.isArray(parsed.recentKeys)
          ? parsed.recentKeys.filter((k: unknown): k is string => typeof k === 'string' && k.length > 0).slice(0, 240)
          : [],
        recentArtists: Array.isArray(parsed.recentArtists)
          ? parsed.recentArtists.filter((a: unknown): a is string => typeof a === 'string' && a.length > 0).slice(0, 6)
          : [],
        ...(typeof parsed.dailyDateKey === 'string' ? { dailyDateKey: parsed.dailyDateKey } : {}),
        ...(parsed.dailyQuiz && typeof parsed.dailyQuiz === 'object' ? { dailyQuiz: parsed.dailyQuiz } : {}),
      };
    } catch {
      return { recentKeys: [], recentArtists: [] };
    }
  }

  private saveIntroQuizHistory(
    userId: string,
    history: {
      recentKeys: string[];
      recentArtists: string[];
      dailyDateKey?: string;
      dailyQuiz?: DashboardIntroQuizDto;
    },
  ): void {
    const key = this.getIntroQuizHistoryKey(userId);
    const now = Date.now();
    const valueEncrypted = encryptJson(
      {
        recentKeys: history.recentKeys.slice(0, 240),
        recentArtists: history.recentArtists.slice(0, 6),
        ...(history.dailyDateKey ? { dailyDateKey: history.dailyDateKey } : {}),
        ...(history.dailyQuiz ? { dailyQuiz: history.dailyQuiz } : {}),
      },
      this.ctx.dataDir,
    );
    this.ctx.db
      .insert(appSettings)
      .values({ key, valueEncrypted, updatedAt: now })
      .onConflictDoUpdate({
        target: appSettings.key,
        set: { valueEncrypted, updatedAt: now },
      })
      .run();
  }

  private recordIntroQuizServed(
    userId: string,
    history: {
      recentKeys: string[];
      recentArtists: string[];
      dailyDateKey?: string;
      dailyQuiz?: DashboardIntroQuizDto;
    },
    quiz: DashboardIntroQuizDto,
    pinAsDailyDateKey?: string,
  ): void {
    const answerKey = quiz.answerKey;
    const primaryArtist = (quiz.answer.artists[0] || '').trim().toLowerCase();
    const nextKeys = [answerKey, ...history.recentKeys.filter((k) => k !== answerKey)].slice(0, 240);
    const nextArtists = primaryArtist
      ? [primaryArtist, ...history.recentArtists.filter((a) => a !== primaryArtist)].slice(0, 6)
      : history.recentArtists;
    this.saveIntroQuizHistory(userId, {
      recentKeys: nextKeys,
      recentArtists: nextArtists,
      ...(pinAsDailyDateKey
        ? { dailyDateKey: pinAsDailyDateKey, dailyQuiz: quiz }
        : history.dailyDateKey
          ? { dailyDateKey: history.dailyDateKey, dailyQuiz: history.dailyQuiz }
          : {}),
    });
  }

  getHome(
    options: { shuffle?: number; lens?: number; excludeLens?: string; locale?: 'zh' | 'en' } = {},
  ): DashboardHomeDto {
    const userId = getCurrentUserId();
    const locale = options.locale === 'en' ? 'en' : 'zh';
    const shuffle = Number.isFinite(options.shuffle) ? Math.floor(options.shuffle!) : 0;
    const lens = Number.isFinite(options.lens) ? Math.floor(options.lens!) : 0;
    const dateKey = this.getTodayDateKey(userId);
    const lib = buildLibraryIndex(this.ctx);
    const entries = lib.entries;
    const aiAvailable = Boolean(this.resolveLlmConfig());

    const passport = this.buildPassport(userId, entries, dateKey, lens, options.excludeLens);
    const onThisDay = buildOnThisDay(entries, dateKey);
    const quizHistory = this.loadIntroQuizHistory(userId);
    let introQuiz: DashboardIntroQuizDto | null = null;
    if (
      quizHistory.dailyDateKey === dateKey &&
      quizHistory.dailyQuiz &&
      entries.some((e) => e.dto.cacheKey === quizHistory.dailyQuiz!.answerKey)
    ) {
      introQuiz = quizHistory.dailyQuiz;
    } else {
      introQuiz = buildIntroQuiz(userId, entries, dateKey, 0, undefined, 'mixed', {
        excludeKeys: quizHistory.recentKeys,
        recentArtists: quizHistory.recentArtists,
      });
      if (introQuiz) {
        this.recordIntroQuizServed(userId, quizHistory, introQuiz, dateKey);
      }
    }
    const todayPulse = this.buildTodayPulse(userId);
    const timeCapsule = this.buildTimeCapsule(userId, entries, dateKey, shuffle);
    const lightStatus = this.buildLightStatus(userId);

    // Instant cached liner note for today synced to the active track across locales
    const latestAnyRow = this.ctx.db
      .select()
      .from(dailyLinerNotes)
      .where(and(eq(dailyLinerNotes.userId, userId), eq(dailyLinerNotes.dateKey, dateKey)))
      .orderBy(desc(dailyLinerNotes.createdAt))
      .limit(1)
      .get();

    const findEntryForTrackKey = (
      trackKey: string,
    ): { entry: EnrichedLibraryEntry; artistTrackCount: number } | null => {
      const hit = entries.find((e) => e.dto.cacheKey === trackKey);
      if (!hit) return null;
      const primary = (hit.dto.artists[0] || '').trim().toLowerCase();
      let count = 1;
      if (primary) {
        count = entries.filter(
          (e) => (e.dto.artists[0] || '').trim().toLowerCase() === primary,
        ).length;
      }
      return { entry: hit, artistTrackCount: Math.max(1, count) };
    };

    let linerNote: DashboardLinerNoteDto | null = null;
    if (latestAnyRow) {
      const localeRow =
        latestAnyRow.locale === locale
          ? latestAnyRow
          : this.ctx.db
              .select()
              .from(dailyLinerNotes)
              .where(
                and(
                  eq(dailyLinerNotes.userId, userId),
                  eq(dailyLinerNotes.dateKey, dateKey),
                  eq(dailyLinerNotes.trackKey, latestAnyRow.trackKey),
                  eq(dailyLinerNotes.locale, locale),
                ),
              )
              .orderBy(desc(dailyLinerNotes.createdAt))
              .limit(1)
              .get();

      if (localeRow) {
        linerNote = this.mapLinerNoteRow(localeRow, aiAvailable);
      } else {
        const pinned =
          findEntryForTrackKey(latestAnyRow.trackKey) ??
          this.pickLinerNoteCandidate(userId, entries, dateKey, new Set(), 'today');
        if (pinned) {
          linerNote = this.buildLocalLinerNote(
            pinned.entry,
            pinned.artistTrackCount,
            dateKey,
            locale,
            aiAvailable,
            true,
          );
        }
      }
    } else if (entries.length > 0) {
      const candidate = this.pickLinerNoteCandidate(userId, entries, dateKey, new Set(), 'today');
      if (candidate) {
        linerNote = this.buildLocalLinerNote(
          candidate.entry,
          candidate.artistTrackCount,
          dateKey,
          locale,
          aiAvailable,
          true,
        );
      }
    }

    return {
      generatedAt: Date.now(),
      dateKey,
      passport,
      onThisDay,
      introQuiz,
      todayPulse,
      timeCapsule,
      linerNote,
      lightStatus,
    };
  }

  async getLyricQuote(options: {
    seed?: number;
    excludeKey?: string;
  } = {}): Promise<DashboardLyricQuoteDto | null> {
    const userId = getCurrentUserId();
    const dateKey = this.getTodayDateKey(userId);
    const lib = buildLibraryIndex(this.ctx);
    const seed = Number.isFinite(options.seed) ? Math.floor(options.seed!) : 0;
    return fetchDailyLyricQuote(
      this.ctx,
      userId,
      lib.entries,
      dateKey,
      seed,
      options.excludeKey,
    );
  }

  getIntroQuizRound(options: {
    round?: number;
    excludeKey?: string;
    excludeKeys?: string[];
    mode?: 'mixed' | 'title' | 'artist';
  } = {}): DashboardIntroQuizDto | null {
    const userId = getCurrentUserId();
    const dateKey = this.getTodayDateKey(userId);
    const lib = buildLibraryIndex(this.ctx);
    const round = Number.isFinite(options.round) ? Math.floor(options.round!) : 0;
    const mode =
      options.mode === 'title' || options.mode === 'artist' ? options.mode : 'mixed';
    const history = this.loadIntroQuizHistory(userId);
    const mergedExcludeKeys: string[] = [];
    const seen = new Set<string>();
    const addKey = (k?: string) => {
      const clean = k?.trim();
      if (!clean || seen.has(clean)) return;
      seen.add(clean);
      mergedExcludeKeys.push(clean);
    };
    addKey(options.excludeKey);
    if (options.excludeKeys) {
      for (const k of options.excludeKeys) addKey(k);
    }
    for (const k of history.recentKeys) addKey(k);

    const quiz = buildIntroQuiz(userId, lib.entries, dateKey, round, options.excludeKey, mode, {
      excludeKeys: mergedExcludeKeys,
      recentArtists: history.recentArtists,
    });
    if (quiz) {
      this.recordIntroQuizServed(userId, history, quiz);
    }
    return quiz;
  }

  async generateLinerNote(options: {
    forceNext?: boolean;
    locale?: 'zh' | 'en';
  } = {}): Promise<DashboardLinerNoteDto | null> {
    const userId = getCurrentUserId();
    const locale = options.locale === 'en' ? 'en' : 'zh';
    const dateKey = this.getTodayDateKey(userId);
    const aiCfg = this.resolveLlmConfig();
    const aiAvailable = Boolean(aiCfg);

    // If not forcing next song, stay locked to today's active track across locales
    let pinnedTrackKey: string | null = null;
    let pinnedCategory: EditorialLinerAngle | null = null;
    if (!options.forceNext) {
      const latestAnyToday = this.ctx.db
        .select()
        .from(dailyLinerNotes)
        .where(and(eq(dailyLinerNotes.userId, userId), eq(dailyLinerNotes.dateKey, dateKey)))
        .orderBy(desc(dailyLinerNotes.createdAt))
        .limit(1)
        .get();

      if (latestAnyToday) {
        pinnedTrackKey = latestAnyToday.trackKey;
        if (ROTATING_EDITORIAL_ANGLES.includes(latestAnyToday.category as EditorialLinerAngle)) {
          pinnedCategory = latestAnyToday.category as EditorialLinerAngle;
        }
        const existingSameTrackLocale =
          latestAnyToday.locale === locale
            ? latestAnyToday
            : this.ctx.db
                .select()
                .from(dailyLinerNotes)
                .where(
                  and(
                    eq(dailyLinerNotes.userId, userId),
                    eq(dailyLinerNotes.dateKey, dateKey),
                    eq(dailyLinerNotes.trackKey, latestAnyToday.trackKey),
                    eq(dailyLinerNotes.locale, locale),
                  ),
                )
                .orderBy(desc(dailyLinerNotes.createdAt))
                .limit(1)
                .get();

        if (
          existingSameTrackLocale &&
          (existingSameTrackLocale.source === 'ai' ||
            (existingSameTrackLocale.source === 'web' && !aiAvailable))
        ) {
          return this.mapLinerNoteRow(existingSameTrackLocale, aiAvailable);
        }
      }
    }

    const lib = buildLibraryIndex(this.ctx);
    if (lib.entries.length === 0) return null;

    const recentRows = this.ctx.db
      .select({
        trackKey: dailyLinerNotes.trackKey,
        category: dailyLinerNotes.category,
        dateKey: dailyLinerNotes.dateKey,
      })
      .from(dailyLinerNotes)
      .where(eq(dailyLinerNotes.userId, userId))
      .orderBy(desc(dailyLinerNotes.createdAt))
      .limit(30)
      .all();
    const excludeKeys = options.forceNext
      ? new Set(recentRows.map((r) => r.trackKey))
      : new Set<string>();

    let candidate: { entry: EnrichedLibraryEntry; artistTrackCount: number } | null = null;
    if (pinnedTrackKey) {
      const pinnedEntry = lib.entries.find((e) => e.dto.cacheKey === pinnedTrackKey);
      if (pinnedEntry) {
        const primary = (pinnedEntry.dto.artists[0] || '').trim().toLowerCase();
        const artistTrackCount = primary
          ? Math.max(
              1,
              lib.entries.filter(
                (e) => (e.dto.artists[0] || '').trim().toLowerCase() === primary,
              ).length,
            )
          : 1;
        candidate = { entry: pinnedEntry, artistTrackCount };
      }
    }
    if (!candidate) {
      const salt = options.forceNext ? String(Date.now()) : 'today';
      candidate = this.pickLinerNoteCandidate(
        userId,
        lib.entries,
        dateKey,
        excludeKeys,
        salt,
      );
    }
    if (!candidate) return null;

    const fallbackLocal = this.buildLocalLinerNote(
      candidate.entry,
      candidate.artistTrackCount,
      dateKey,
      locale,
      aiAvailable,
      false,
    );
    const tr = fallbackLocal.track;

    // Pick a rotating editorial angle (preserving active angle when translating across locales)
    const dayOfYear = computeDayOfYear(dateKey);
    const todayFlipCount = recentRows.filter((r) => r.dateKey === dateKey).length;
    const prevCategory = recentRows[0]?.category;
    let desiredAngle: EditorialLinerAngle =
      pinnedCategory ??
      ROTATING_EDITORIAL_ANGLES[(dayOfYear + todayFlipCount) % ROTATING_EDITORIAL_ANGLES.length]!;
    if (!pinnedCategory && prevCategory && prevCategory === desiredAngle) {
      const nextIdx =
        (ROTATING_EDITORIAL_ANGLES.indexOf(desiredAngle) + 1) % ROTATING_EDITORIAL_ANGLES.length;
      desiredAngle = ROTATING_EDITORIAL_ANGLES[nextIdx]!;
    }

    // Online encyclopedic lookup (Wikipedia public API, zero API key, 4.5s timeout, cached)
    // Only allow cross-language Wikipedia fallback when AI is available to translate cleanly into UI language
    const wikiHit = await fetchMusicEncyclopediaContext(tr, desiredAngle, locale, {
      allowCrossLanguageFallback: aiAvailable,
    });

    const persistNote = (note: {
      source: 'ai' | 'web' | 'local';
      sourceName: string | null;
      sourceUrl: string | null;
      category: DashboardLinerNoteCategory;
      headline: string;
      story: string;
      funFact: string | null;
      tags: string[];
    }): DashboardLinerNoteDto => {
      const id = crypto.randomUUID();
      const now = Date.now();
      this.ctx.db
        .insert(dailyLinerNotes)
        .values({
          id,
          userId,
          dateKey,
          locale,
          trackKey: tr.key,
          source: note.source,
          sourceName: note.sourceName,
          sourceUrl: note.sourceUrl,
          category: note.category,
          headline: note.headline,
          story: note.story,
          funFact: note.funFact,
          tagsJson: JSON.stringify(note.tags),
          trackJson: JSON.stringify(tr),
          createdAt: now,
        })
        .run();
      return {
        id,
        dateKey,
        source: note.source,
        sourceName: note.sourceName,
        sourceUrl: note.sourceUrl,
        aiAvailable,
        needsAiEnrich: false,
        category: note.category,
        headline: note.headline,
        story: note.story,
        funFact: note.funFact,
        tags: note.tags,
        track: tr,
        generatedAt: now,
      };
    };

    // If AI is configured, ground the LLM in the fetched Wikipedia context + rotating angle
    if (aiCfg) {
      try {
        const baseURL =
          aiCfg.mode === 'ollama'
            ? aiCfg.baseUrl?.trim() || 'http://127.0.0.1:11434/v1'
            : aiCfg.baseUrl?.trim() || 'https://api.openai.com/v1';
        const apiKey =
          aiCfg.mode === 'ollama'
            ? aiCfg.apiKey?.trim() || 'ollama'
            : aiCfg.apiKey?.trim() || '';

        const client = new OpenAI({
          baseURL,
          apiKey,
          timeout: 25_000,
          maxRetries: 1,
        });

        const angleGuideZh: Record<EditorialLinerAngle, string> = {
          album_story: '侧重「唱片档案」：介绍这张专辑的企划概念、制作背景、风格转折或乐坛定位。',
          inspiration: '侧重「创作源泉」：讲述这首歌的词曲灵感、编曲巧思、录音幕后或歌词含义。',
          awards: '侧重「荣誉与奖项」：介绍歌曲或专辑获得的真实奖项、榜单里程碑或行业评价（如无明确奖项，可自然转向唱片档案或创作源泉）。',
          artist_trivia: '侧重「歌手趣闻」：分享这位歌手/乐队有趣的音乐经历、创作习惯、冷门轶事或代表风格。',
        };
        const angleGuideEn: Record<EditorialLinerAngle, string> = {
          album_story: 'Focus on "album_story": album concept, production story, musical direction, or place in the discography.',
          inspiration: 'Focus on "inspiration": songwriting spark, lyric/arrangement craft, or recording backstory.',
          awards: 'Focus on "awards": verified awards, chart milestones, or critical reception (if none are verified, naturally pivot to album_story or artist_trivia).',
          artist_trivia: 'Focus on "artist_trivia": charming career anecdote, songwriting quirk, or artistic background of the artist.',
        };

        const targetAngle = wikiHit?.angle ?? desiredAngle;
        const systemPrompt =
          locale === 'en'
            ? [
                'You are a music magazine editor writing concise, charming vinyl liner notes.',
                angleGuideEn[targetAngle],
                'Rules:',
                '1. Prioritize facts from the provided webReference when present. Never invent award names, chart positions, or years.',
                '2. Keep it warm, vivid, and varied: headline under 10 words, story 50-85 words, funFact 1 punchy sentence, 2-3 short tags. Never use em-dashes.',
                '3. Return strict JSON only: {"category":"inspiration|awards|artist_trivia|album_story","headline":"...","story":"...","funFact":"...","tags":["..."]}',
              ].join('\n')
            : [
                '你是一位资深音乐杂志编辑，正在为乐迷写一段有趣耐读的黑胶唱片内页笔记（适合随手截屏分享给朋友）。',
                angleGuideZh[targetAngle],
                '要求：',
                '1. 如提供了联网百科参考资料（webReference），优先基于其中真实史实提炼改写，让文字生动自然。绝不编造奖项名称、榜单名次或年份。',
                '2. 避免千篇一律的曲库播报腔，像杂志专栏一样有质感：headline 不超过 18 字，story 90-160 字，funFact 一句精悍冷知识（20-50 字），tags 2-3 个短词。不要使用破折号。',
                '3. 仅输出严格 JSON：{"category":"inspiration|awards|artist_trivia|album_story","headline":"...","story":"...","funFact":"...","tags":["..."]}',
              ].join('\n');

        const userPrompt = JSON.stringify({
          desiredAngle: targetAngle,
          title: tr.title,
          artists: tr.artists,
          ...(tr.album ? { album: tr.album } : {}),
          ...(tr.releaseYear ? { releaseYear: tr.releaseYear } : {}),
          savedPlatformsCount: tr.platforms.length,
          artistTracksInUserLibrary: tr.artistTrackCount,
          ...(wikiHit
            ? {
                webReference: {
                  source: wikiHit.sourceName,
                  articleTitle: wikiHit.pageTitle,
                  excerpt: wikiHit.extract,
                },
              }
            : {}),
        });

        const completion = await client.chat.completions.create({
          model: aiCfg.model,
          temperature: 0.75,
          max_tokens: 480,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        });

        const content = completion.choices[0]?.message?.content ?? '';
        const parsed = extractJsonObject(content);
        const headline =
          typeof parsed?.headline === 'string' ? cleanEditorialText(parsed.headline) : '';
        const story = typeof parsed?.story === 'string' ? cleanEditorialText(parsed.story) : '';
        const funFact =
          typeof parsed?.funFact === 'string' && parsed.funFact.trim()
            ? cleanEditorialText(parsed.funFact)
            : wikiHit?.highlightFact ?? null;
        const rawCat = typeof parsed?.category === 'string' ? parsed.category.trim() : '';
        const category: DashboardLinerNoteCategory = VALID_LINER_CATEGORIES.has(
          rawCat as DashboardLinerNoteCategory,
        )
          ? (rawCat as DashboardLinerNoteCategory)
          : targetAngle;
        const tags = Array.isArray(parsed?.tags)
          ? parsed.tags
              .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
              .map((x) => cleanEditorialText(x))
              .slice(0, 3)
          : fallbackLocal.tags;

        if (headline && story) {
          return persistNote({
            source: 'ai',
            sourceName: wikiHit ? wikiHit.sourceName : null,
            sourceUrl: wikiHit ? wikiHit.sourceUrl : null,
            category,
            headline,
            story,
            funFact,
            tags,
          });
        }
      } catch {
        // Fall through to Wikipedia web note or local fallback
      }
    }

    // Without AI (or if LLM failed), synthesize a rich liner note only when Wikipedia matches the UI language!
    if (wikiHit && wikiHit.wikiLang === locale) {
      const webNote = synthesizeWebLinerNote(tr, wikiHit, locale);
      return persistNote({
        source: 'web',
        sourceName: webNote.sourceName,
        sourceUrl: webNote.sourceUrl,
        category: webNote.category,
        headline: webNote.headline,
        story: webNote.story,
        funFact: webNote.funFact,
        tags: webNote.tags,
      });
    }

    // Offline / no web match fallback
    return persistNote({
      source: 'local',
      sourceName: null,
      sourceUrl: null,
      category: fallbackLocal.category,
      headline: fallbackLocal.headline,
      story: fallbackLocal.story,
      funFact: fallbackLocal.funFact,
      tags: fallbackLocal.tags,
    });
  }
}
