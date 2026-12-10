import crypto from 'node:crypto';
import type { CanonicalTrack, PlaylistSummary } from '@tunesync/shared';
import {
  chunkArray,
  computeTrackListFingerprint,
  fetchWithRetry,
  MinIntervalLimiter,
  RateLimitError,
  type AccountContext,
  type AuthHealth,
  type MusicPlatformAdapter,
  type QobuzCredentials,
  type SearchQuery,
} from './base.js';
import { syncEventBus } from '../core/events.js';

const DEFAULT_QOBUZ_API_BASE = 'https://www.qobuz.com/api.json/0.2';

function getQobuzApiBase(): string {
  return (process.env.QOBUZ_API_BASE || DEFAULT_QOBUZ_API_BASE).replace(/\/+$/, '');
}

function normalizeIsrcKey(isrc: string): string {
  return isrc.replace(/[\s-]/g, '').trim().toUpperCase();
}

export interface QobuzRawTrack {
  id?: number | string;
  playlist_track_id?: number | string;
  title?: string;
  version?: string | null;
  duration?: number;
  isrc?: string;
  streamable?: boolean;
  parental_warning?: boolean;
  release_date_original?: string;
  performer?: {
    id?: number | string;
    name?: string;
  };
  album?: {
    id?: string;
    title?: string;
    release_date_original?: string;
    artist?: {
      id?: number | string;
      name?: string;
    };
    image?: {
      large?: string;
      small?: string;
      thumbnail?: string;
    };
  };
}

interface QobuzPlaylistItem {
  id?: number | string;
  name?: string;
  description?: string;
  tracks_count?: number;
  is_public?: boolean;
  images?: string[];
  images150?: string[];
  images300?: string[];
  owner?: {
    id?: number | string;
    name?: string;
  };
}

interface QobuzUserPlaylistsResponse {
  user?: {
    id?: number | string;
    login?: string;
  };
  playlists?: {
    limit?: number;
    offset?: number;
    total?: number;
    items?: QobuzPlaylistItem[];
  };
}

interface QobuzPlaylistGetResponse {
  id?: number | string;
  name?: string;
  tracks?: {
    limit?: number;
    offset?: number;
    total?: number;
    items?: QobuzRawTrack[];
  };
}

interface QobuzTrackSearchResponse {
  tracks?: {
    limit?: number;
    offset?: number;
    total?: number;
    items?: QobuzRawTrack[];
  };
}

export function extractQobuzPlaylistId(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  if (/^\d+$/.test(trimmed)) return trimmed;

  const qobuzMatch = trimmed.match(
    /(?:open|play|www)\.qobuz\.com\/(?:[a-z-]+\/)?playlist\/(\d+)/i,
  );
  if (qobuzMatch?.[1]) return qobuzMatch[1];

  const genericMatch = trimmed.match(/\/playlist\/(\d+)/i);
  if (genericMatch?.[1]) return genericMatch[1];

  return trimmed;
}

export function mapQobuzTrack(raw: QobuzRawTrack | null | undefined): CanonicalTrack | null {
  if (!raw || raw.id === undefined || raw.id === null) return null;
  const trackId = String(raw.id).trim();
  const baseTitle = typeof raw.title === 'string' ? raw.title.trim() : '';
  if (!trackId || !baseTitle) return null;

  const version = typeof raw.version === 'string' && raw.version.trim() ? raw.version.trim() : undefined;
  const title =
    version && !baseTitle.toLowerCase().includes(version.toLowerCase())
      ? `${baseTitle} (${version})`
      : baseTitle;

  const artists: string[] = [];
  const performerName = raw.performer?.name?.trim();
  const albumArtistName = raw.album?.artist?.name?.trim();
  if (performerName) {
    artists.push(performerName);
  } else if (albumArtistName) {
    artists.push(albumArtistName);
  }

  const album = raw.album?.title?.trim() || undefined;
  const releaseDate = raw.album?.release_date_original || raw.release_date_original || undefined;
  const durationMs =
    typeof raw.duration === 'number' && Number.isFinite(raw.duration) && raw.duration >= 0
      ? Math.round(raw.duration * 1000)
      : undefined;
  const isrc = raw.isrc?.trim() ? normalizeIsrcKey(raw.isrc) : undefined;
  const coverUrl =
    raw.album?.image?.large?.trim() ||
    raw.album?.image?.small?.trim() ||
    raw.album?.image?.thumbnail?.trim() ||
    undefined;
  const externalUrl = `https://open.qobuz.com/track/${trackId}`;
  const isExplicit = typeof raw.parental_warning === 'boolean' ? raw.parental_warning : undefined;

  const isUnavailable = raw.streamable === false;

  return {
    platform: 'qobuz',
    trackId,
    title,
    ...(version ? { subtitle: version } : {}),
    artists: artists.length > 0 ? artists : ['Unknown Artist'],
    ...(album ? { album } : {}),
    ...(releaseDate ? { releaseDate } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(isrc ? { isrc } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    externalUrl,
    ...(isExplicit !== undefined ? { isExplicit } : {}),
    availability: isUnavailable ? 'UNAVAILABLE' : 'AVAILABLE',
    ...(isUnavailable
      ? {
          unavailableReason: 'COPYRIGHT_REMOVED' as const,
          unavailableDetail: 'Qobuz 曲目当前不可流式播放 (streamable=false)',
        }
      : {}),
  };
}

export async function loginQobuzWithPassword(
  appId: string,
  email: string,
  password: string,
): Promise<{ userAuthToken: string; userId?: string; displayName?: string }> {
  const cleanAppId = appId.trim();
  const cleanEmail = email.trim();
  const passwordMd5 = crypto.createHash('md5').update(password).digest('hex');

  const url = `${getQobuzApiBase()}/user/login?email=${encodeURIComponent(cleanEmail)}&password=${encodeURIComponent(passwordMd5)}&app_id=${encodeURIComponent(cleanAppId)}`;
  const res = await fetchWithRetry(
    url,
    {
      method: 'GET',
      headers: {
        'X-App-Id': cleanAppId,
        Accept: 'application/json',
      },
    },
    { retries: 1, timeoutMs: 15_000 },
  );

  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Qobuz 登录失败 (HTTP ${res.status}): ${text || '请检查 App ID、邮箱与密码'}`);
  }

  const data = (await res.json()) as {
    user_auth_token?: string;
    user?: {
      id?: number | string;
      display_name?: string;
      login?: string;
      email?: string;
    };
  };

  if (!data.user_auth_token?.trim()) {
    throw new Error('Qobuz 登录响应缺少 user_auth_token');
  }

  return {
    userAuthToken: data.user_auth_token.trim(),
    userId: data.user?.id !== undefined ? String(data.user.id) : undefined,
    displayName:
      data.user?.display_name?.trim() ||
      data.user?.login?.trim() ||
      data.user?.email?.trim() ||
      cleanEmail,
  };
}

export class QobuzAdapter implements MusicPlatformAdapter<QobuzCredentials> {
  readonly platform = 'qobuz' as const;
  private readonly limiter = new MinIntervalLimiter(240, 80);
  private readonly playlistTrackIdCache = new Map<string, string[]>();
  private cooldownUntil = 0;

  private async throttle(): Promise<void> {
    if (this.cooldownUntil > Date.now()) {
      const remainingMs = this.cooldownUntil - Date.now();
      if (remainingMs > 45_000) {
        const waitSec = Math.ceil(remainingMs / 1000);
        throw new RateLimitError('qobuz', waitSec, `Qobuz 仍在限流冷却期，需等待约 ${waitSec} 秒`);
      }
      await new Promise((r) => setTimeout(r, process.env.VITEST ? Math.min(remainingMs, 25) : remainingMs));
    }
    if (!process.env.VITEST) {
      await this.limiter.wait();
    }
  }

  private async apiGet<T>(
    account: AccountContext<QobuzCredentials>,
    pathAndQuery: string,
    rateLimitAttempt = 0,
  ): Promise<T> {
    const appId = account.credentials.appId?.trim();
    const userAuthToken = account.credentials.userAuthToken?.trim();
    if (!appId || !userAuthToken) {
      const err = new Error('缺少 Qobuz App ID 或 User Auth Token') as Error & { status?: number };
      err.status = 401;
      throw err;
    }

    await this.throttle();
    const url = `${getQobuzApiBase()}${pathAndQuery}`;
    const res = await fetchWithRetry(
      url,
      {
        method: 'GET',
        headers: {
          'X-App-Id': appId,
          'X-User-Auth-Token': userAuthToken,
          Accept: 'application/json',
        },
      },
      { retries: 2, timeoutMs: 15_000 },
    );

    if (res.status === 429) {
      const retryAfter = Number(res.headers.get('retry-after') ?? '');
      const sec =
        Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter
          : Math.min(3 * Math.pow(2, rateLimitAttempt), 15);
      const waitSec = Math.max(2, Math.min(sec, 45));
      this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + waitSec * 1000);
      if (rateLimitAttempt < 3 && sec <= 45) {
        if (!process.env.VITEST) {
          syncEventBus.emit({
            type: 'track_processed',
            message: `Qobuz 触发限流 (HTTP 429)，等待 ${waitSec} 秒后自动重试...`,
            timestamp: Date.now(),
          });
        }
        await new Promise((r) => setTimeout(r, process.env.VITEST ? 25 : waitSec * 1000));
        return this.apiGet<T>(account, pathAndQuery, rateLimitAttempt + 1);
      }
      throw new RateLimitError('qobuz', sec, `Qobuz 触发限流 (HTTP 429)，需等待约 ${sec} 秒`);
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`Qobuz API HTTP ${res.status}: ${text}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }

    return (await res.json()) as T;
  }

  async checkAuthHealth(account: AccountContext<QobuzCredentials>): Promise<AuthHealth> {
    if (!account.credentials.appId?.trim() || !account.credentials.userAuthToken?.trim()) {
      return {
        status: 'EXPIRED',
        message: '缺少 Qobuz App ID 或 User Auth Token，请重新配置',
      };
    }

    try {
      const data = await this.apiGet<QobuzUserPlaylistsResponse>(
        account,
        '/playlist/getUserPlaylists?limit=1',
      );
      const userId = data.user?.id !== undefined ? String(data.user.id) : account.credentials.userId;
      const login = data.user?.login?.trim() || account.credentials.email || userId || 'Qobuz User';
      const total = data.playlists?.total;

      if (userId && userId !== account.credentials.userId) {
        const updated: QobuzCredentials = { ...account.credentials, userId };
        account.credentials = updated;
        await account.onCredentialsUpdated?.(updated);
      }

      return {
        status: 'ACTIVE',
        message:
          typeof total === 'number'
            ? `已连接 Qobuz 账号: ${login}（${total} 个歌单）`
            : `已连接 Qobuz 账号: ${login}`,
      };
    } catch (err) {
      if (err instanceof RateLimitError) {
        return { status: 'RATE_LIMITED', message: err.message };
      }
      const status = (err as Error & { status?: number })?.status;
      if (status === 400 || status === 401 || status === 403) {
        return {
          status: 'EXPIRED',
          message: 'Qobuz App ID 或 User Auth Token 无效或已过期，请重新填写或登录',
        };
      }
      return {
        status: 'EXPIRED',
        message: `Qobuz 校验失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async listUserPlaylists(account: AccountContext<QobuzCredentials>): Promise<PlaylistSummary[]> {
    const playlists: PlaylistSummary[] = [];
    const limit = 100;
    let offset = 0;
    let pages = 0;

    while (pages < 50) {
      pages++;
      const data = await this.apiGet<QobuzUserPlaylistsResponse>(
        account,
        `/playlist/getUserPlaylists?limit=${limit}&offset=${offset}`,
      );
      const items = data.playlists?.items ?? [];
      for (const pl of items) {
        if (pl.id === undefined || pl.id === null) continue;
        playlists.push({
          id: String(pl.id),
          name: pl.name?.trim() || String(pl.id),
          ...(pl.description?.trim() ? { description: pl.description.trim() } : {}),
          ...(typeof pl.tracks_count === 'number' ? { trackCount: pl.tracks_count } : {}),
          ...(pl.images300?.[0] || pl.images150?.[0] || pl.images?.[0]
            ? { coverUrl: pl.images300?.[0] || pl.images150?.[0] || pl.images?.[0] }
            : {}),
          isPublic: Boolean(pl.is_public),
          ...(pl.owner?.name?.trim() ? { ownerName: pl.owner.name.trim() } : {}),
          editable: true,
        });
      }

      offset += items.length;
      const total = data.playlists?.total ?? offset;
      if (items.length === 0 || offset >= total) {
        break;
      }
    }

    return playlists;
  }

  async getPlaylistTracks(
    account: AccountContext<QobuzCredentials>,
    playlistId: string,
  ): Promise<CanonicalTrack[]> {
    const id = extractQobuzPlaylistId(playlistId);

    // Clear stale cached playlist_track_id entries for this playlist
    const prefix = `${id}:`;
    for (const key of this.playlistTrackIdCache.keys()) {
      if (key.startsWith(prefix)) {
        this.playlistTrackIdCache.delete(key);
      }
    }

    const tracks: CanonicalTrack[] = [];
    const limit = 500;
    let offset = 0;
    let pages = 0;

    while (pages < 50) {
      pages++;
      const data = await this.apiGet<QobuzPlaylistGetResponse>(
        account,
        `/playlist/get?playlist_id=${encodeURIComponent(id)}&extra=tracks&limit=${limit}&offset=${offset}`,
      );
      const items = data.tracks?.items ?? [];
      for (const raw of items) {
        const mapped = mapQobuzTrack(raw);
        if (!mapped) continue;
        tracks.push(mapped);
        if (raw.playlist_track_id !== undefined && raw.playlist_track_id !== null) {
          const cacheKey = `${id}:${mapped.trackId}`;
          const existing = this.playlistTrackIdCache.get(cacheKey) ?? [];
          existing.push(String(raw.playlist_track_id));
          this.playlistTrackIdCache.set(cacheKey, existing);
        }
      }

      offset += items.length;
      const total = data.tracks?.total ?? offset;
      if (items.length === 0 || offset >= total) {
        break;
      }
    }

    return tracks;
  }

  async getPlaylistFingerprint(
    account: AccountContext<QobuzCredentials>,
    playlistId: string,
  ): Promise<string | null> {
    const tracks = await this.getPlaylistTracks(account, playlistId);
    return computeTrackListFingerprint(tracks.map((t) => t.trackId));
  }

  async searchByIsrc(
    account: AccountContext<QobuzCredentials>,
    isrcs: string[],
  ): Promise<Map<string, CanonicalTrack[]>> {
    const result = new Map<string, CanonicalTrack[]>();
    const unique = [...new Set(isrcs.map(normalizeIsrcKey).filter(Boolean))];
    if (unique.length === 0) return result;

    for (const isrc of unique) {
      const data = await this.apiGet<QobuzTrackSearchResponse>(
        account,
        `/track/search?query=${encodeURIComponent(isrc)}&limit=5`,
      );
      const matched: CanonicalTrack[] = [];
      for (const raw of data.tracks?.items ?? []) {
        const mapped = mapQobuzTrack(raw);
        if (!mapped?.isrc) continue;
        if (normalizeIsrcKey(mapped.isrc) === isrc) {
          matched.push(mapped);
        }
      }
      if (matched.length > 0) {
        result.set(isrc, matched);
      }
    }

    return result;
  }

  async searchTracks(
    account: AccountContext<QobuzCredentials>,
    query: SearchQuery,
  ): Promise<CanonicalTrack[]> {
    const q = (query.rawQuery?.trim() || [query.title, ...query.artists].filter(Boolean).join(' ')).trim();
    if (!q) return [];
    const limit = Math.min(Math.max(query.limit ?? 10, 1), 50);

    const data = await this.apiGet<QobuzTrackSearchResponse>(
      account,
      `/track/search?query=${encodeURIComponent(q)}&limit=${limit}`,
    );

    const tracks: CanonicalTrack[] = [];
    for (const raw of data.tracks?.items ?? []) {
      const mapped = mapQobuzTrack(raw);
      if (mapped) tracks.push(mapped);
    }
    return tracks;
  }

  async addTracks(
    account: AccountContext<QobuzCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const id = extractQobuzPlaylistId(playlistId);

    for (const batch of chunkArray(trackIds, 50)) {
      await this.apiGet(
        account,
        `/playlist/addTracks?playlist_id=${encodeURIComponent(id)}&track_ids=${encodeURIComponent(batch.join(','))}&no_duplicate=true`,
      );
    }
  }

  async removeTracks(
    account: AccountContext<QobuzCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const id = extractQobuzPlaylistId(playlistId);

    // Always fetch playlist tracks to resolve authoritative playlist_track_id values
    await this.getPlaylistTracks(account, id);

    const ptIds: string[] = [];
    for (const tid of trackIds) {
      const key = `${id}:${tid}`;
      const list = this.playlistTrackIdCache.get(key);
      if (list && list.length > 0) {
        const ptId = list.shift();
        if (ptId) ptIds.push(ptId);
      }
    }

    if (ptIds.length === 0) return;

    for (const batch of chunkArray(ptIds, 50)) {
      await this.apiGet(
        account,
        `/playlist/deleteTracks?playlist_id=${encodeURIComponent(id)}&playlist_track_ids=${encodeURIComponent(batch.join(','))}`,
      );
    }
  }

  async createPlaylist(
    account: AccountContext<QobuzCredentials>,
    params: { name: string; description?: string; isPublic?: boolean; initialTrackIds?: string[] },
  ): Promise<PlaylistSummary> {
    const query = new URLSearchParams({
      name: params.name,
      is_public: params.isPublic ? 'true' : 'false',
    });
    if (params.description?.trim()) {
      query.set('description', params.description.trim());
    }

    const data = await this.apiGet<QobuzPlaylistItem>(
      account,
      `/playlist/create?${query.toString()}`,
    );
    const id = data?.id !== undefined && data.id !== null ? String(data.id) : '';
    if (!id) {
      throw new Error('Qobuz 创建歌单失败：响应缺少歌单 ID');
    }

    if (params.initialTrackIds && params.initialTrackIds.length > 0) {
      await this.addTracks(account, id, params.initialTrackIds);
    }

    return {
      id,
      name: data.name?.trim() || params.name,
      description: data.description?.trim() || params.description,
      trackCount: params.initialTrackIds?.length ?? 0,
      isPublic: Boolean(params.isPublic),
      editable: true,
    };
  }
}
