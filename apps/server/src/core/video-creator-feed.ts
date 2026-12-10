import type {
  CanonicalTrack,
  Platform,
  SyncRunStatus,
  VersionPolicy,
  VideoCreatorInfoDto,
  VideoCreatorSubscriptionDto,
  VideoCreatorUploadsResponseDto,
} from '@tunesync/shared';
import type { AdapterRegistry } from '../adapters/index.js';
import type { BilibiliAdapter } from '../adapters/bilibili.js';
import type { YouTubeAdapter } from '../adapters/youtube.js';
import type { AccountContext, BilibiliCredentials, YouTubeCredentials } from '../adapters/base.js';
import { cleanVideoTrackForMusicSync } from './video-matcher.js';

export interface ParsedCreatorFeedPlaylist {
  platform: 'bilibili' | 'youtube';
  creatorId: string;
  musicOnly: boolean;
  limit: number;
}

export function formatCreatorFeedPlaylistId(
  platform: 'bilibili' | 'youtube',
  creatorId: string,
  options: { musicOnly?: boolean; limit?: number } = {},
): string {
  const cleanId = creatorId.trim();
  const limit = Math.max(5, Math.min(50, Math.round(options.limit ?? 20)));
  if (platform === 'bilibili') {
    const musicFlag = options.musicOnly === false ? '0' : '1';
    return `creator:${cleanId}?musicOnly=${musicFlag}&limit=${limit}`;
  }
  return `channel:${cleanId}?limit=${limit}`;
}

export function parseCreatorFeedPlaylistId(raw: string): ParsedCreatorFeedPlaylist | null {
  const trimmed = raw.trim();
  const biliMatch = /^creator:(\d+)(?:\?(.*))?$/i.exec(trimmed);
  if (biliMatch?.[1]) {
    const params = new URLSearchParams(biliMatch[2] ?? '');
    const musicOnly = params.get('musicOnly') !== '0';
    const rawLimit = Number.parseInt(params.get('limit') ?? '20', 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, rawLimit)) : 20;
    return {
      platform: 'bilibili',
      creatorId: biliMatch[1],
      musicOnly,
      limit,
    };
  }

  const ytMatch = /^channel:(UC[A-Za-z0-9_-]{10,40})(?:\?(.*))?$/i.exec(trimmed);
  if (ytMatch?.[1]) {
    const params = new URLSearchParams(ytMatch[2] ?? '');
    const rawLimit = Number.parseInt(params.get('limit') ?? '20', 10);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, rawLimit)) : 20;
    return {
      platform: 'youtube',
      creatorId: ytMatch[1],
      musicOnly: false,
      limit,
    };
  }

  return null;
}

export function isCreatorFeedPlaylistId(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return parseCreatorFeedPlaylistId(raw) !== null;
}

export function extractBilibiliMidFromInput(input: string): string | null {
  const trimmed = input.trim();
  if (/^\d{1,16}$/.test(trimmed)) return trimmed;
  const spaceMatch = /space\.bilibili\.com\/(\d{1,16})/i.exec(trimmed);
  if (spaceMatch?.[1]) return spaceMatch[1];
  const uidMatch = /(?:^|[\s?&#])(?:uid|mid)[:=](\d{1,16})/i.exec(trimmed);
  if (uidMatch?.[1]) return uidMatch[1];
  return null;
}

export function extractYouTubeChannelFromInput(input: string): {
  channelId?: string;
  handle?: string;
  url?: string;
} {
  const trimmed = input.trim();
  if (/^UC[A-Za-z0-9_-]{10,40}$/.test(trimmed)) {
    return { channelId: trimmed, url: `https://www.youtube.com/channel/${trimmed}` };
  }
  const channelUrlMatch = /youtube\.com\/channel\/(UC[A-Za-z0-9_-]{10,40})/i.exec(trimmed);
  if (channelUrlMatch?.[1]) {
    return {
      channelId: channelUrlMatch[1],
      url: `https://www.youtube.com/channel/${channelUrlMatch[1]}`,
    };
  }
  const handleUrlMatch = /youtube\.com\/(@[A-Za-z0-9._-]{2,80})/i.exec(trimmed);
  if (handleUrlMatch?.[1]) {
    return {
      handle: handleUrlMatch[1],
      url: `https://www.youtube.com/${handleUrlMatch[1]}`,
    };
  }
  if (/^@[A-Za-z0-9._-]{2,80}$/.test(trimmed)) {
    return {
      handle: trimmed,
      url: `https://www.youtube.com/${trimmed}`,
    };
  }
  return {};
}

export async function resolveVideoCreator(
  platform: 'bilibili' | 'youtube',
  input: string,
  account: AccountContext<BilibiliCredentials | YouTubeCredentials>,
  adapters: AdapterRegistry,
): Promise<VideoCreatorInfoDto> {
  if (platform === 'bilibili') {
    const biliAdapter = adapters.get('bilibili') as BilibiliAdapter;
    const biliAcc = account as AccountContext<BilibiliCredentials>;
    const mid = extractBilibiliMidFromInput(input);
    if (mid) {
      const card = await biliAdapter.getCreatorCard(biliAcc, mid);
      return {
        platform: 'bilibili',
        creatorId: mid,
        name: card?.name || `UID ${mid}`,
        avatarUrl: card?.avatarUrl,
        followers: card?.fans,
        isOfficial: card?.isOfficial ?? false,
        sourcePlaylistId: formatCreatorFeedPlaylistId('bilibili', mid, {
          musicOnly: true,
          limit: 20,
        }),
      };
    }

    const results = await biliAdapter.searchCreators(biliAcc, input.trim(), 5);
    const best = results[0];
    if (!best) {
      throw new Error(`未找到名为「${input.trim()}」的 Bilibili UP 主，请尝试直接输入 UID 或主页链接`);
    }
    return {
      platform: 'bilibili',
      creatorId: best.mid,
      name: best.name,
      avatarUrl: best.avatarUrl,
      followers: best.fans,
      isOfficial: best.isOfficial,
      sourcePlaylistId: formatCreatorFeedPlaylistId('bilibili', best.mid, {
        musicOnly: true,
        limit: 20,
      }),
    };
  }

  const ytAdapter = adapters.get('youtube') as YouTubeAdapter;
  const ytAcc = account as AccountContext<YouTubeCredentials>;
  const resolved = await ytAdapter.resolveChannelInfo(ytAcc, input);
  return {
    platform: 'youtube',
    creatorId: resolved.channelId,
    name: resolved.name,
    handle: resolved.handle,
    avatarUrl: resolved.avatarUrl,
    isOfficial: resolved.isOfficial,
    sourcePlaylistId: formatCreatorFeedPlaylistId('youtube', resolved.channelId, {
      limit: 20,
    }),
  };
}

export function mapUploadsToPreviewDto(
  platform: 'bilibili' | 'youtube',
  creatorId: string,
  sourcePlaylistId: string,
  videos: CanonicalTrack[],
  creatorName?: string,
): VideoCreatorUploadsResponseDto {
  return {
    platform,
    creatorId,
    creatorName: creatorName || videos[0]?.channelName || videos[0]?.artists[0],
    sourcePlaylistId,
    total: videos.length,
    items: videos.map((video) => {
      const cleaned = cleanVideoTrackForMusicSync(video);
      return {
        video,
        cleanedTitle: cleaned.title,
        cleanedArtists: cleaned.artists,
        cleanedAlbum: cleaned.album,
      };
    }),
  };
}

export function scheduleCronToPollMinutes(scheduleCron: string | null | undefined): number {
  const s = (scheduleCron || '').trim();
  if (!s) return 0;
  if (s === '0 */6 * * *') return 360;
  if (s === '0 9 * * *') return 1440;
  if (s === '0 9 * * 1') return 10080;
  const parsed = Number.parseInt(s, 10);
  if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  return 360;
}

export function pollMinutesToScheduleLabel(minutes: number): string | null {
  if (!minutes || minutes <= 0) return null;
  if (minutes === 360) return '0 */6 * * *';
  if (minutes === 1440) return '0 9 * * *';
  if (minutes === 10080) return '0 9 * * 1';
  return `${minutes}m`;
}

export function ruleToCreatorSubscriptionDto(rule: {
  id: string;
  name: string;
  enabled: boolean;
  isRunning?: boolean;
  sourcePlatform: Platform;
  sourceAccountId: string;
  sourceAccountName: string;
  sourcePlaylistId: string;
  sourcePlaylistName?: string | null;
  targetPlatform: Platform;
  targetAccountId: string;
  targetAccountName: string;
  targetPlaylistId: string;
  targetPlaylistName?: string | null;
  versionPolicy: VersionPolicy;
  pollIntervalMinutes: number;
  lastRunAt?: number | null;
  lastRunStatus?: SyncRunStatus | null;
  lastRunSummary?: string | null;
  createdAt: number;
}): VideoCreatorSubscriptionDto | null {
  if (rule.sourcePlatform !== 'bilibili' && rule.sourcePlatform !== 'youtube') {
    return null;
  }
  const parsed = parseCreatorFeedPlaylistId(rule.sourcePlaylistId);
  if (!parsed || parsed.platform !== rule.sourcePlatform) {
    return null;
  }
  const rawName = (rule.sourcePlaylistName || '').replace(/^(?:追更|订阅|Feed)\s*[:：]\s*/i, '').trim();
  return {
    ruleId: rule.id,
    name: rule.name,
    enabled: rule.enabled,
    isRunning: rule.isRunning,
    sourcePlatform: parsed.platform,
    sourceAccountId: rule.sourceAccountId,
    sourceAccountName: rule.sourceAccountName,
    sourcePlaylistId: rule.sourcePlaylistId,
    creatorId: parsed.creatorId,
    creatorName: rawName || parsed.creatorId,
    musicOnly: parsed.musicOnly,
    limit: parsed.limit,
    targetPlatform: rule.targetPlatform,
    targetAccountId: rule.targetAccountId,
    targetAccountName: rule.targetAccountName,
    targetPlaylistId: rule.targetPlaylistId,
    targetPlaylistName: rule.targetPlaylistName ?? undefined,
    versionPolicy: rule.versionPolicy,
    scheduleCron: pollMinutesToScheduleLabel(rule.pollIntervalMinutes),
    lastRunAt: rule.lastRunAt ?? null,
    lastRunStatus: rule.lastRunStatus ?? null,
    lastRunSummary: rule.lastRunSummary ?? null,
    createdAt: rule.createdAt,
  };
}
