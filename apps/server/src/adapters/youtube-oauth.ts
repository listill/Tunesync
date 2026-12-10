import crypto from 'node:crypto';
import {
  sanitizePlatformCookie,
  type CanonicalTrack,
  type DeadTrackReason,
  type PlaylistSummary,
} from '@tunesync/shared';
import {
  fetchWithRetry,
  type AccountContext,
  type AuthHealth,
  type YouTubeCredentials,
  type YouTubeMusicCredentials,
} from './base.js';
import { isOfficialMusicChannel } from '../core/video-matcher.js';

export type YouTubeOAuthAccountCreds = YouTubeCredentials | YouTubeMusicCredentials;

const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const DEFAULT_GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const DEFAULT_YOUTUBE_DATA_API_BASE = 'https://www.googleapis.com/youtube/v3';
const GOOGLE_YOUTUBE_SCOPE = 'https://www.googleapis.com/auth/youtube';

function getGoogleTokenEndpoint(): string {
  return (process.env.GOOGLE_OAUTH_TOKEN_URL || DEFAULT_GOOGLE_TOKEN_ENDPOINT).replace(/\/+$/, '');
}

function getYouTubeDataApiBase(): string {
  return (process.env.YOUTUBE_DATA_API_BASE || DEFAULT_YOUTUBE_DATA_API_BASE).replace(/\/+$/, '');
}

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

interface GooglePkcePending {
  accountId: string;
  platform: 'youtube' | 'youtube_music';
  codeVerifier: string;
  redirectUri: string;
  createdAt: number;
}

const pendingGoogleOAuthStates = new Map<string, GooglePkcePending>();
const PKCE_STATE_TTL_MS = 15 * 60 * 1000;

export function createGoogleOAuthUrl(
  accountId: string,
  platform: 'youtube' | 'youtube_music',
  clientId: string,
  redirectUri: string,
): { authUrl: string; state: string } {
  const now = Date.now();
  for (const [k, v] of pendingGoogleOAuthStates.entries()) {
    if (now - v.createdAt > PKCE_STATE_TTL_MS) {
      pendingGoogleOAuthStates.delete(k);
    }
  }

  const state = base64UrlEncode(crypto.randomBytes(24));
  const codeVerifier = base64UrlEncode(crypto.randomBytes(32));
  const codeChallenge = base64UrlEncode(crypto.createHash('sha256').update(codeVerifier).digest());

  pendingGoogleOAuthStates.set(state, {
    accountId,
    platform,
    codeVerifier,
    redirectUri,
    createdAt: now,
  });

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_YOUTUBE_SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    state,
  });

  return {
    authUrl: `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`,
    state,
  };
}

export function consumeGoogleOAuthState(state: string): GooglePkcePending | null {
  const pending = pendingGoogleOAuthStates.get(state);
  if (!pending) return null;
  pendingGoogleOAuthStates.delete(state);
  if (Date.now() - pending.createdAt > PKCE_STATE_TTL_MS) return null;
  return pending;
}

export async function exchangeGoogleOAuthCode(params: {
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  code: string;
  codeVerifier: string;
}): Promise<{ accessToken: string; refreshToken?: string; expiresAt: number }> {
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: params.clientId,
    redirect_uri: params.redirectUri,
    code: params.code,
    code_verifier: params.codeVerifier,
  });
  if (params.clientSecret?.trim()) {
    body.set('client_secret', params.clientSecret.trim());
  }

  const res = await fetchWithRetry(getGoogleTokenEndpoint(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Google OAuth Token 交换失败 (HTTP ${res.status}): ${text.slice(0, 240)}`);
  }
  const parsed = JSON.parse(text) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    error?: string;
    error_description?: string;
  };
  if (!parsed.access_token) {
    throw new Error(
      `Google OAuth 未返回 access_token: ${parsed.error_description || parsed.error || text.slice(0, 200)}`,
    );
  }
  const expiresInSec = Number(parsed.expires_in ?? 3600);
  return {
    accessToken: parsed.access_token,
    refreshToken: parsed.refresh_token,
    expiresAt: Date.now() + Math.max(60, expiresInSec - 60) * 1000,
  };
}

export async function refreshGoogleAccessToken(params: {
  clientId: string;
  clientSecret?: string;
  refreshToken: string;
}): Promise<{ accessToken: string; refreshToken?: string; expiresAt: number }> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: params.clientId,
    refresh_token: params.refreshToken,
  });
  if (params.clientSecret?.trim()) {
    body.set('client_secret', params.clientSecret.trim());
  }

  const res = await fetchWithRetry(getGoogleTokenEndpoint(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Google OAuth Token 自动续期失败 (HTTP ${res.status}): ${text.slice(0, 240)}`);
  }
  const parsed = JSON.parse(text) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!parsed.access_token) {
    throw new Error(`Google OAuth 续期响应缺少 access_token: ${text.slice(0, 200)}`);
  }
  const expiresInSec = Number(parsed.expires_in ?? 3600);
  return {
    accessToken: parsed.access_token,
    refreshToken: parsed.refresh_token,
    expiresAt: Date.now() + Math.max(60, expiresInSec - 60) * 1000,
  };
}

export async function ensureValidGoogleAccessToken<T extends YouTubeOAuthAccountCreds>(
  account: AccountContext<T>,
): Promise<string> {
  const creds = account.credentials;
  const now = Date.now();
  if (creds.accessToken && creds.expiresAt && creds.expiresAt > now + 30_000) {
    return creds.accessToken;
  }

  if (!creds.refreshToken || !creds.clientId) {
    if (creds.accessToken && !creds.expiresAt) {
      return creds.accessToken;
    }
    throw new Error('YouTube OAuth 2.0 尚未完成 Google 授权或缺少 refresh_token，请先点击「前往 Google 授权」');
  }

  const refreshed = await refreshGoogleAccessToken({
    clientId: creds.clientId,
    clientSecret: creds.clientSecret,
    refreshToken: creds.refreshToken,
  });

  const updated: T = {
    ...creds,
    accessToken: refreshed.accessToken,
    refreshToken: refreshed.refreshToken ?? creds.refreshToken,
    expiresAt: refreshed.expiresAt,
  };
  account.credentials = updated;
  await account.onCredentialsUpdated?.(updated);
  return refreshed.accessToken;
}

async function requestYouTubeDataApi<T>(
  account: AccountContext<YouTubeOAuthAccountCreds>,
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'DELETE';
    query?: Record<string, string | undefined>;
    body?: Record<string, unknown>;
  } = {},
): Promise<T> {
  const token = await ensureValidGoogleAccessToken(account);
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(options.query ?? {})) {
    if (v !== undefined && v !== '') qs.set(k, v);
  }
  const suffix = qs.toString() ? `?${qs.toString()}` : '';
  const url = `${getYouTubeDataApiBase()}/${path.replace(/^\/+/, '')}${suffix}`;

  const res = await fetchWithRetry(
    url,
    {
      method: options.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    },
    { timeoutMs: 25_000, retries: 3 },
  );

  if (res.status === 204) {
    return undefined as T;
  }

  const text = await res.text();
  if (!res.ok) {
    let reason = text.slice(0, 260);
    try {
      const errJson = JSON.parse(text) as { error?: { message?: string } };
      if (errJson.error?.message) reason = errJson.error.message;
    } catch {
      // keep raw text
    }
    throw new Error(`YouTube Data API HTTP ${res.status}: ${reason}`);
  }

  return (text ? JSON.parse(text) : undefined) as T;
}

export function parseIso8601DurationMs(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const match = iso.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/i);
  if (!match) return undefined;
  const days = Number(match[1] ?? 0);
  const hours = Number(match[2] ?? 0);
  const mins = Number(match[3] ?? 0);
  const secs = Number(match[4] ?? 0);
  const totalSec = days * 86400 + hours * 3600 + mins * 60 + secs;
  return totalSec > 0 ? totalSec * 1000 : undefined;
}

interface DataApiThumbnailSet {
  maxres?: { url?: string };
  standard?: { url?: string };
  high?: { url?: string };
  medium?: { url?: string };
  default?: { url?: string };
}

const YOUTUBE_CATEGORY_LABELS: Record<string, string> = {
  '1': 'Film & Animation',
  '2': 'Autos & Vehicles',
  '10': 'Music',
  '15': 'Pets & Animals',
  '17': 'Sports',
  '19': 'Travel & Events',
  '20': 'Gaming',
  '22': 'People & Blogs',
  '23': 'Comedy',
  '24': 'Entertainment',
  '25': 'News & Politics',
  '26': 'Howto & Style',
  '27': 'Education',
  '28': 'Science & Technology',
};

function parseYouTubeTopicCategories(urls?: string[]): string[] {
  if (!Array.isArray(urls) || urls.length === 0) return [];
  const out: string[] = [];
  for (const raw of urls) {
    if (typeof raw !== 'string') continue;
    const slug = raw.split('/wiki/')[1]?.trim();
    if (!slug) continue;
    const label = decodeURIComponent(slug).replace(/_/g, ' ').trim();
    if (label && !out.includes(label)) out.push(label);
  }
  return out;
}

function pickDataApiThumbnail(thumbs?: DataApiThumbnailSet): string | undefined {
  return (
    thumbs?.high?.url ??
    thumbs?.medium?.url ??
    thumbs?.standard?.url ??
    thumbs?.maxres?.url ??
    thumbs?.default?.url
  );
}

export async function checkYouTubeOAuthHealth(
  account: AccountContext<YouTubeOAuthAccountCreds>,
): Promise<AuthHealth> {
  const creds = account.credentials;
  if (!creds.clientId?.trim()) {
    return { status: 'EXPIRED', message: '缺少 Google OAuth Client ID，请先编辑账号补全配置' };
  }
  if (!creds.refreshToken && !creds.accessToken) {
    return {
      status: 'UNVERIFIED',
      message: '尚未完成 Google OAuth 2.0 授权，请点击「前往 Google 授权」',
    };
  }
  try {
    const data = await requestYouTubeDataApi<{
      items?: Array<{ snippet?: { title?: string; customUrl?: string } }>;
    }>(account, 'channels', {
      query: { part: 'snippet', mine: 'true' },
    });
    const channel = data?.items?.[0]?.snippet;
    const title = channel?.title?.trim() || 'YouTube Account';
    const handle = channel?.customUrl?.trim();
    const label = handle ? `${title} (${handle})` : title;

    if (title !== creds.channelTitle) {
      const updated = { ...account.credentials, channelTitle: title };
      account.credentials = updated;
      await account.onCredentialsUpdated?.(updated);
    }

    return {
      status: 'ACTIVE',
      storefront: (creds.region || account.storefront || 'US').toUpperCase(),
      message: `OAuth 2.0 已连接：${label}（自动续期免 Cookie，搜索走免登 0 配额）`,
    };
  } catch (err) {
    return {
      status: 'EXPIRED',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function listYouTubeOAuthPlaylists(
  account: AccountContext<YouTubeOAuthAccountCreds>,
): Promise<PlaylistSummary[]> {
  const result: PlaylistSummary[] = [];
  let pageToken: string | undefined;

  for (let page = 0; page < 25; page++) {
    const data = await requestYouTubeDataApi<{
      nextPageToken?: string;
      items?: Array<{
        id?: string;
        snippet?: { title?: string; thumbnails?: DataApiThumbnailSet };
        contentDetails?: { itemCount?: number };
      }>;
    }>(account, 'playlists', {
      query: {
        part: 'snippet,contentDetails',
        mine: 'true',
        maxResults: '50',
        pageToken,
      },
    });

    for (const item of data?.items ?? []) {
      if (!item.id) continue;
      result.push({
        id: item.id,
        name: item.snippet?.title?.trim() || item.id,
        trackCount: typeof item.contentDetails?.itemCount === 'number'
          ? item.contentDetails.itemCount
          : undefined,
        coverUrl: pickDataApiThumbnail(item.snippet?.thumbnails),
      });
    }

    pageToken = data?.nextPageToken;
    if (!pageToken) break;
  }

  // Also include Liked Videos (LL) strictly as a read-only source option (never as a writable target)
  const likedLabel =
    account.platform === 'youtube_music' ? '喜欢的音乐 (Liked / LL)' : '赞过的视频 (Liked / LL)';
  if (!result.some((p) => p.id === 'LL')) {
    result.push({ id: 'LL', name: likedLabel, editable: false });
  }

  return result;
}

export async function getYouTubeOAuthPlaylistTracks(
  account: AccountContext<YouTubeOAuthAccountCreds>,
  playlistId: string,
  platform: 'youtube' | 'youtube_music',
  options: { maxItems?: number } = {},
): Promise<Array<{ track: CanonicalTrack; playlistItemId: string }>> {
  const normalizedPlId = playlistId.trim();
  if (/^(wl|vlwl|watch_later)$/i.test(normalizedPlId)) {
    throw new Error(
      'YouTube 官方 OAuth API 限制访问系统列表「稍后观看 (WL)」，请选择自建播放列表（如「我喜欢的歌」）或切换为 Cookie 模式',
    );
  }
  const effectivePlId = /^(ll|vlll|liked|lm|vllm)$/i.test(normalizedPlId)
    ? 'LL'
    : normalizedPlId.replace(/^VL/i, '');

  interface RawPlaylistItem {
    id: string;
    videoId: string;
    title: string;
    channelName: string;
    channelId?: string;
    coverUrl?: string;
    privacyStatus?: string;
  }

  const rawItems: RawPlaylistItem[] = [];
  let pageToken: string | undefined;

  // Pipelined video detail enrichment: fire /videos batch lookups (up to 5 concurrent)
  // WHILE playlistItems pagination is still running, plus use Google partial-response
  // `fields` projection (~80% smaller payloads) so 500-2,000 video playlists load ~2-3x faster.
  const videoMetaMap = new Map<
    string,
    {
      durationMs?: number;
      videoHasHd?: boolean;
      videoViewCount?: number;
      videoTags?: string[];
      videoZone?: string;
      channelTitle?: string;
      channelId?: string;
      coverUrl?: string;
      liveBroadcastContent?: string;
    }
  >();

  const ENRICH_CONCURRENCY = 5;
  const enrichQueue: string[][] = [];
  const enrichedSeenIds = new Set<string>();
  let activeEnrichWorkers = 0;
  let resolveAllEnrich: (() => void) | null = null;

  const pumpEnrichQueue = () => {
    while (activeEnrichWorkers < ENRICH_CONCURRENCY && enrichQueue.length > 0) {
      const chunkIds = enrichQueue.shift()!;
      activeEnrichWorkers += 1;
      void requestYouTubeDataApi<{
        items?: Array<{
          id?: string;
          snippet?: {
            channelTitle?: string;
            channelId?: string;
            categoryId?: string;
            tags?: string[];
            thumbnails?: DataApiThumbnailSet;
            liveBroadcastContent?: string;
          };
          contentDetails?: { duration?: string; definition?: string };
          statistics?: { viewCount?: string };
          topicDetails?: { topicCategories?: string[] };
        }>;
      }>(account, 'videos', {
        query: {
          part: 'contentDetails,statistics,snippet,topicDetails',
          id: chunkIds.join(','),
          maxResults: '50',
          fields:
            'items(id,snippet(channelTitle,channelId,categoryId,tags,thumbnails(high/url,medium/url,default/url),liveBroadcastContent),contentDetails(duration,definition),statistics/viewCount,topicDetails/topicCategories)',
        },
      })
        .then((vData) => {
          for (const v of vData?.items ?? []) {
            if (!v.id) continue;
            const views = v.statistics?.viewCount
              ? Number.parseInt(v.statistics.viewCount, 10)
              : undefined;
            const topicLabels = parseYouTubeTopicCategories(v.topicDetails?.topicCategories);
            const rawTags = Array.isArray(v.snippet?.tags) ? v.snippet.tags.slice(0, 12) : [];
            const mergedTags = Array.from(new Set([...topicLabels, ...rawTags])).slice(0, 16);
            const catId = v.snippet?.categoryId?.trim();
            const videoZone = catId ? (YOUTUBE_CATEGORY_LABELS[catId] ?? `category:${catId}`) : undefined;
            videoMetaMap.set(v.id, {
              durationMs: parseIso8601DurationMs(v.contentDetails?.duration),
              videoHasHd: v.contentDetails?.definition
                ? v.contentDetails.definition.toLowerCase() === 'hd'
                : undefined,
              videoViewCount: Number.isFinite(views) ? views : undefined,
              videoTags: mergedTags.length > 0 ? mergedTags : undefined,
              videoZone,
              channelTitle: v.snippet?.channelTitle?.trim() || undefined,
              channelId: v.snippet?.channelId?.trim() || undefined,
              coverUrl: pickDataApiThumbnail(v.snippet?.thumbnails),
              liveBroadcastContent: v.snippet?.liveBroadcastContent,
            });
          }
        })
        .catch(() => {
          // Non-fatal: still return playlist items even if video detail batch fails
        })
        .finally(() => {
          activeEnrichWorkers -= 1;
          if (enrichQueue.length > 0) {
            pumpEnrichQueue();
          } else if (activeEnrichWorkers === 0 && resolveAllEnrich) {
            const done = resolveAllEnrich;
            resolveAllEnrich = null;
            done();
          }
        });
    }
  };

  for (let page = 0; page < 100; page++) {
    const data = await requestYouTubeDataApi<{
      nextPageToken?: string;
      items?: Array<{
        id?: string;
        snippet?: {
          title?: string;
          videoOwnerChannelTitle?: string;
          videoOwnerChannelId?: string;
          channelTitle?: string;
          thumbnails?: DataApiThumbnailSet;
          resourceId?: { videoId?: string };
        };
        contentDetails?: { videoId?: string };
        status?: { privacyStatus?: string };
      }>;
    }>(account, 'playlistItems', {
      query: {
        part: 'snippet,contentDetails,status',
        playlistId: effectivePlId,
        maxResults: '50',
        pageToken,
        fields:
          'nextPageToken,items(id,snippet(title,videoOwnerChannelTitle,videoOwnerChannelId,channelTitle,thumbnails(high/url,medium/url,default/url),resourceId/videoId),contentDetails/videoId,status/privacyStatus)',
      },
    });

    const pageVideoIds: string[] = [];
    for (const item of data?.items ?? []) {
      const videoId = item.contentDetails?.videoId || item.snippet?.resourceId?.videoId || '';
      if (!videoId || !item.id) continue;
      rawItems.push({
        id: item.id,
        videoId,
        title: item.snippet?.title?.trim() || '[Unavailable video]',
        channelName:
          item.snippet?.videoOwnerChannelTitle?.trim() ||
          item.snippet?.channelTitle?.trim() ||
          '',
        channelId: item.snippet?.videoOwnerChannelId?.trim() || undefined,
        coverUrl: pickDataApiThumbnail(item.snippet?.thumbnails),
        privacyStatus: item.status?.privacyStatus,
      });
      if (!enrichedSeenIds.has(videoId)) {
        enrichedSeenIds.add(videoId);
        pageVideoIds.push(videoId);
      }
      if (options.maxItems && rawItems.length >= options.maxItems) {
        break;
      }
    }

    if (pageVideoIds.length > 0) {
      enrichQueue.push(pageVideoIds);
      pumpEnrichQueue();
    }

    if (options.maxItems && rawItems.length >= options.maxItems) break;
    pageToken = data?.nextPageToken;
    if (!pageToken) break;
  }

  // Wait for any remaining in-flight /videos enrichment chunks (most already finished during pagination!)
  if (activeEnrichWorkers > 0 || enrichQueue.length > 0) {
    await new Promise<void>((resolve) => {
      resolveAllEnrich = resolve;
      pumpEnrichQueue();
    });
  }

  return rawItems.map((item) => {
    const meta = videoMetaMap.get(item.videoId);
    const channelName = meta?.channelTitle || item.channelName;
    const channelId = meta?.channelId || item.channelId;
    const lowerTitle = item.title.toLowerCase();
    const isDeletedOrPrivate =
      lowerTitle === 'deleted video' ||
      lowerTitle === 'private video' ||
      /^\[(deleted|private)\s+video\]$/i.test(item.title) ||
      item.privacyStatus === 'privacyStatusUnspecified' ||
      (!meta && (item.privacyStatus === 'private' || !channelName));

    let availability: 'AVAILABLE' | 'UNAVAILABLE' = 'AVAILABLE';
    let unavailableReason: DeadTrackReason | undefined;
    let unavailableDetail: string | undefined;
    if (isDeletedOrPrivate) {
      availability = 'UNAVAILABLE';
      unavailableReason = 'DELETED_OR_PRIVATE';
      unavailableDetail = 'YouTube 视频已删除、设为私享或不可播放';
    }

    const cleanArtist = channelName.replace(/\s*-\s*Topic$/i, '').trim();
    const track: CanonicalTrack = {
      platform,
      trackId: item.videoId,
      title: item.title,
      artists: cleanArtist ? [cleanArtist] : [],
      durationMs: meta?.durationMs,
      coverUrl: meta?.coverUrl || item.coverUrl,
      externalUrl:
        platform === 'youtube_music'
          ? `https://music.youtube.com/watch?v=${item.videoId}`
          : `https://www.youtube.com/watch?v=${item.videoId}`,
      availability,
      unavailableReason,
      unavailableDetail,
      channelName: channelName || undefined,
      channelId,
      isOfficialChannel: channelName ? isOfficialMusicChannel(channelName, channelId) : false,
      videoHasHd: meta?.videoHasHd,
      videoViewCount: meta?.videoViewCount,
      videoTags: meta?.videoTags,
      videoZone: meta?.videoZone,
    };

    return { track, playlistItemId: item.id };
  });
}

export async function addYouTubeOAuthTracks(
  account: AccountContext<YouTubeOAuthAccountCreds>,
  playlistId: string,
  videoIds: string[],
): Promise<void> {
  const normalizedPlId = playlistId.trim();
  if (/^(wl|vlwl|watch_later|ll|vlll|liked|lm|vllm)$/i.test(normalizedPlId)) {
    throw new Error(
      'YouTube 官方 OAuth API 不支持写入系统列表（稍后观看 WL / 赞过的视频 LL），请选择自建播放列表（如「我喜欢的歌」）或使用 Cookie 模式',
    );
  }
  const effectivePlId = normalizedPlId.replace(/^VL/i, '');
  for (const videoId of videoIds) {
    await requestYouTubeDataApi(account, 'playlistItems', {
      method: 'POST',
      query: { part: 'snippet' },
      body: {
        snippet: {
          playlistId: effectivePlId,
          resourceId: {
            kind: 'youtube#video',
            videoId,
          },
        },
      },
    });
  }
}

export async function removeYouTubeOAuthTracks(
  account: AccountContext<YouTubeOAuthAccountCreds>,
  playlistId: string,
  videoIds: string[],
  platform: 'youtube' | 'youtube_music',
): Promise<void> {
  if (videoIds.length === 0) return;
  const items = await getYouTubeOAuthPlaylistTracks(account, playlistId, platform);
  const toRemoveSet = new Set(videoIds);
  for (const item of items) {
    if (toRemoveSet.has(item.track.trackId)) {
      await requestYouTubeDataApi(account, 'playlistItems', {
        method: 'DELETE',
        query: { id: item.playlistItemId },
      });
    }
  }
}

export async function createYouTubeOAuthPlaylist(
  account: AccountContext<YouTubeOAuthAccountCreds>,
  input: { name: string; description?: string; isPublic?: boolean },
): Promise<PlaylistSummary> {
  const data = await requestYouTubeDataApi<{
    id?: string;
    snippet?: { title?: string; thumbnails?: DataApiThumbnailSet };
  }>(account, 'playlists', {
    method: 'POST',
    query: { part: 'snippet,status' },
    body: {
      snippet: {
        title: input.name,
        description: input.description ?? 'Created by Tunesync',
      },
      status: {
        privacyStatus: input.isPublic ? 'public' : 'private',
      },
    },
  });
  if (!data?.id) {
    throw new Error('YouTube Data API 未返回新建播放列表 ID');
  }
  return {
    id: data.id,
    name: data.snippet?.title?.trim() || input.name,
    trackCount: 0,
    coverUrl: pickDataApiThumbnail(data.snippet?.thumbnails),
  };
}

// =============================================================================
// Part B: Automatic Set-Cookie Rotation Persistence for Cookie Mode
// =============================================================================

function extractSetCookieHeaders(res: Response): string[] {
  const headersObj = res.headers as Headers & { getSetCookie?: () => string[] };
  if (typeof headersObj.getSetCookie === 'function') {
    const list = headersObj.getSetCookie();
    if (Array.isArray(list) && list.length > 0) return list;
  }
  const single = res.headers.get('set-cookie');
  if (!single) return [];
  // Split combined Set-Cookie header safely (ignore commas inside Expires=Wed, 01 Jan ...)
  return single.split(/,(?=\s*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=)/g);
}

/**
 * Merges rotated Google session cookies (e.g. __Secure-1PSIDTS, __Secure-3PSIDTS, SIDCC,
 * __Secure-1PSIDCC, __Secure-3PSIDCC) returned in Set-Cookie headers back into the stored cookie.
 * Respects the YouTube allowlist so tracking/ads cookies are never injected.
 */
export function mergeRotatedYouTubeSetCookies(
  currentCookie: string,
  res: Response,
  platform: 'youtube' | 'youtube_music' = 'youtube',
): { nextCookie: string; changed: boolean; rotatedKeys: string[] } {
  const setCookies = extractSetCookieHeaders(res);
  if (setCookies.length === 0 || !currentCookie.trim()) {
    return { nextCookie: currentCookie, changed: false, rotatedKeys: [] };
  }

  const orderedKeys: string[] = [];
  const kvMap = new Map<string, { rawKey: string; val: string }>();

  for (const part of currentCookie.split(';')) {
    const seg = part.trim();
    const eq = seg.indexOf('=');
    if (eq <= 0) continue;
    const rawKey = seg.slice(0, eq).trim();
    const val = seg.slice(eq + 1).trim();
    const lower = rawKey.toLowerCase();
    if (!kvMap.has(lower)) orderedKeys.push(lower);
    kvMap.set(lower, { rawKey, val });
  }

  const rotatedKeys: string[] = [];
  let changed = false;

  for (const headerLine of setCookies) {
    const segments = headerLine.split(';').map((s) => s.trim());
    const first = segments[0] ?? '';
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const rawKey = first.slice(0, eq).trim();
    const val = first.slice(eq + 1).trim();
    if (!val || /^expired$/i.test(val)) continue;
    // Skip explicit deletion cookies (Max-Age=0)
    if (segments.some((s) => /^max-age\s*=\s*0$/i.test(s))) continue;

    // Only accept allowlisted session cookies for YouTube/YouTube Music
    const testSanitize = sanitizePlatformCookie(platform, `${rawKey}=${val}`);
    if (testSanitize.bypassed || testSanitize.keptCount === 0) continue;

    const lower = rawKey.toLowerCase();
    const prev = kvMap.get(lower);
    if (!prev || prev.val !== val) {
      if (!prev) orderedKeys.push(lower);
      kvMap.set(lower, { rawKey, val });
      rotatedKeys.push(rawKey);
      changed = true;
    }
  }

  if (!changed) {
    return { nextCookie: currentCookie, changed: false, rotatedKeys: [] };
  }

  const nextCookie = orderedKeys
    .map((k) => {
      const entry = kvMap.get(k)!;
      return `${entry.rawKey}=${entry.val}`;
    })
    .join('; ');

  return { nextCookie, changed: true, rotatedKeys };
}

export async function persistRotatedYouTubeCookies<T extends YouTubeOAuthAccountCreds>(
  account: AccountContext<T>,
  res: Response,
  platform: 'youtube' | 'youtube_music',
): Promise<void> {
  if (account.credentials.mode !== 'cookie' || !account.credentials.cookie) return;
  const merged = mergeRotatedYouTubeSetCookies(account.credentials.cookie, res, platform);
  if (!merged.changed) return;
  const updated: T = {
    ...account.credentials,
    cookie: merged.nextCookie,
  };
  account.credentials = updated;
  try {
    await account.onCredentialsUpdated?.(updated);
  } catch {
    // Non-fatal: keep in-memory rotated cookie even if DB write fails
  }
}
