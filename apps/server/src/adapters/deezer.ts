import type { CanonicalTrack, PlaylistSummary } from '@tunesync/shared';
import {
  chunkArray,
  computeTrackListFingerprint,
  fetchWithRetry,
  MinIntervalLimiter,
  RateLimitError,
  type AccountContext,
  type AuthHealth,
  type DeezerCredentials,
  type MusicPlatformAdapter,
  type SearchQuery,
} from './base.js';
import { syncEventBus } from '../core/events.js';

const DEFAULT_DEEZER_API_BASE = 'https://api.deezer.com';
const DEFAULT_DEEZER_GW_BASE = 'https://www.deezer.com/ajax/gw-light.php';
const DEEZER_WEB_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function getDeezerApiBase(): string {
  return (process.env.DEEZER_API_BASE || DEFAULT_DEEZER_API_BASE).replace(/\/+$/, '');
}

function getDeezerGwBase(): string {
  return process.env.DEEZER_GW_BASE || DEFAULT_DEEZER_GW_BASE;
}

export function extractDeezerArl(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  const match = trimmed.match(/(?:^|[;\s])arl=([^;\s"']+)/i);
  if (match?.[1]) {
    return match[1].trim();
  }
  return trimmed.replace(/^arl=/i, '').replace(/^['"]|['"]$/g, '').trim();
}

function normalizeIsrcKey(isrc: string): string {
  return isrc.replace(/[\s-]/g, '').trim().toUpperCase();
}

export class DeezerApiError extends Error {
  constructor(
    message: string,
    public readonly code?: number,
    public readonly type?: string,
  ) {
    super(message);
    this.name = 'DeezerApiError';
  }
}

export interface DeezerRawTrack {
  id?: number | string;
  readable?: boolean;
  title?: string;
  title_short?: string;
  link?: string;
  duration?: number;
  isrc?: string;
  preview?: string;
  explicit_lyrics?: boolean;
  release_date?: string;
  artist?: {
    id?: number | string;
    name?: string;
  };
  contributors?: Array<{
    id?: number | string;
    name?: string;
  }>;
  album?: {
    id?: number | string;
    title?: string;
    cover?: string;
    cover_medium?: string;
    cover_big?: string;
    release_date?: string;
  };
}

interface DeezerErrorPayload {
  error?: {
    type?: string;
    message?: string;
    code?: number;
  };
}

interface DeezerPagedResponse<T> extends DeezerErrorPayload {
  data?: T[];
  total?: number;
  next?: string;
}

interface DeezerUserResponse extends DeezerErrorPayload {
  id?: number | string;
  name?: string;
  country?: string;
}

interface DeezerPlaylistItem {
  id?: number | string;
  title?: string;
  description?: string;
  nb_tracks?: number;
  public?: boolean;
  is_loved_track?: boolean;
  picture?: string;
  picture_medium?: string;
  creator?: {
    id?: number | string;
    name?: string;
  };
}

export const DEEZER_FLOW_PLAYLIST_ID = 'ephemeral:flow';

export function extractDeezerPlaylistId(input: string): string {
  const trimmed = input.trim();
  if (trimmed === DEEZER_FLOW_PLAYLIST_ID) return trimmed;
  if (!trimmed) return '';
  if (/^\d+$/.test(trimmed)) return trimmed;

  const deezerMatch = trimmed.match(
    /deezer\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?playlist\/(\d+)/i,
  );
  if (deezerMatch?.[1]) return deezerMatch[1];

  const genericMatch = trimmed.match(/\/playlist\/(\d+)/i);
  if (genericMatch?.[1]) return genericMatch[1];

  return trimmed;
}

export function mapDeezerTrack(raw: DeezerRawTrack | null | undefined): CanonicalTrack | null {
  if (!raw || raw.id === undefined || raw.id === null) return null;
  const trackId = String(raw.id).trim();
  const title = (raw.title || raw.title_short || '').trim();
  if (!trackId || !title) return null;

  const artists: string[] = [];
  const seenArtists = new Set<string>();
  const addArtist = (name?: string) => {
    const trimmed = name?.trim();
    if (!trimmed) return;
    const lower = trimmed.toLowerCase();
    if (!seenArtists.has(lower)) {
      seenArtists.add(lower);
      artists.push(trimmed);
    }
  };

  addArtist(raw.artist?.name);
  if (Array.isArray(raw.contributors)) {
    for (const c of raw.contributors) {
      addArtist(c?.name);
    }
  }

  const album = raw.album?.title?.trim() || undefined;
  const releaseDate = raw.release_date || raw.album?.release_date || undefined;
  const durationMs =
    typeof raw.duration === 'number' && Number.isFinite(raw.duration) && raw.duration >= 0
      ? Math.round(raw.duration * 1000)
      : undefined;
  const isrc = raw.isrc?.trim() ? normalizeIsrcKey(raw.isrc) : undefined;
  const previewUrl = raw.preview?.trim() || undefined;
  const coverUrl =
    raw.album?.cover_medium?.trim() ||
    raw.album?.cover_big?.trim() ||
    raw.album?.cover?.trim() ||
    undefined;
  const externalUrl = raw.link?.trim() || `https://www.deezer.com/track/${trackId}`;
  const isExplicit = typeof raw.explicit_lyrics === 'boolean' ? raw.explicit_lyrics : undefined;

  const isUnavailable = raw.readable === false;

  return {
    platform: 'deezer',
    trackId,
    title,
    artists: artists.length > 0 ? artists : ['Unknown Artist'],
    ...(album ? { album } : {}),
    ...(releaseDate ? { releaseDate } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(isrc ? { isrc } : {}),
    ...(previewUrl ? { previewUrl } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    externalUrl,
    ...(isExplicit !== undefined ? { isExplicit } : {}),
    availability: isUnavailable ? 'UNAVAILABLE' : 'AVAILABLE',
    ...(isUnavailable
      ? {
          unavailableReason: 'REGION_RESTRICTED' as const,
          unavailableDetail: 'Deezer 当前地区不可播放 (readable=false)',
        }
      : {}),
  };
}

function appendAccessToken(urlStr: string, token?: string): string {
  if (!token?.trim()) return urlStr;
  const u = new URL(urlStr);
  if (!u.searchParams.has('access_token')) {
    u.searchParams.set('access_token', token.trim());
  }
  return u.toString();
}

interface DeezerGwSession {
  apiToken: string;
  cookieHeader: string;
  userId: string;
  username: string;
  country?: string;
  lovedTracksPlaylistId?: string;
  fetchedAt: number;
}

interface DeezerGwSong {
  SNG_ID?: string | number;
  SNG_TITLE?: string;
  VERSION?: string;
  ART_NAME?: string;
  ARTISTS?: Array<{ ART_NAME?: string }>;
  ALB_TITLE?: string;
  ALB_PICTURE?: string;
  DURATION?: string | number;
  ISRC?: string;
  MEDIA?: Array<{ TYPE?: string; HREF?: string }>;
  EXPLICIT_LYRICS?: string | number | boolean;
  DIGITAL_RELEASE_DATE?: string;
  PHYSICAL_RELEASE_DATE?: string;
  READABLE?: boolean;
  FILESIZE?: string | number;
  FILESIZE_MP3_128?: string | number;
  FILESIZE_FLAC?: string | number;
}

interface DeezerGwPlaylist {
  PLAYLIST_ID?: string | number;
  PARENT_USER_ID?: string | number;
  TITLE?: string;
  DESCRIPTION?: string;
  NB_SONG?: number | string;
  PLAYLIST_PICTURE?: string;
  PICTURE_TYPE?: string;
  STATUS?: number | string;
  TYPE?: string | number;
  PARENT_USERNAME?: string;
  IS_LOVED_TRACK?: boolean;
}

function mapDeezerGwSong(raw: DeezerGwSong | null | undefined): CanonicalTrack | null {
  if (!raw || raw.SNG_ID === undefined || raw.SNG_ID === null) return null;
  const trackId = String(raw.SNG_ID).trim();
  const baseTitle = (raw.SNG_TITLE || '').trim();
  const version = (raw.VERSION || '').trim();
  const title =
    version && !baseTitle.toLowerCase().includes(version.toLowerCase())
      ? `${baseTitle} ${version}`.trim()
      : baseTitle;
  if (!trackId || !title) return null;

  const artists: string[] = [];
  const seen = new Set<string>();
  const pushArtist = (name?: string) => {
    const t = name?.trim();
    if (!t) return;
    const low = t.toLowerCase();
    if (!seen.has(low)) {
      seen.add(low);
      artists.push(t);
    }
  };
  if (Array.isArray(raw.ARTISTS)) {
    for (const a of raw.ARTISTS) pushArtist(a?.ART_NAME);
  }
  pushArtist(raw.ART_NAME);

  const album = raw.ALB_TITLE?.trim() || undefined;
  const releaseDate = raw.DIGITAL_RELEASE_DATE || raw.PHYSICAL_RELEASE_DATE || undefined;
  const durSec = Number(raw.DURATION);
  const durationMs =
    Number.isFinite(durSec) && durSec >= 0 ? Math.round(durSec * 1000) : undefined;
  const isrc = raw.ISRC?.trim() ? normalizeIsrcKey(raw.ISRC) : undefined;
  const previewUrl =
    raw.MEDIA?.find((m) => m?.TYPE === 'preview' && m.HREF)?.HREF?.trim() ||
    raw.MEDIA?.find((m) => m?.HREF)?.HREF?.trim() ||
    undefined;
  const coverUrl = raw.ALB_PICTURE?.trim()
    ? `https://e-cdns-images.dzcdn.net/images/cover/${raw.ALB_PICTURE.trim()}/250x250-000000-80-0-0.jpg`
    : undefined;
  const isExplicit =
    raw.EXPLICIT_LYRICS === true ||
    raw.EXPLICIT_LYRICS === 1 ||
    raw.EXPLICIT_LYRICS === '1'
      ? true
      : raw.EXPLICIT_LYRICS === false ||
          raw.EXPLICIT_LYRICS === 0 ||
          raw.EXPLICIT_LYRICS === '0'
        ? false
        : undefined;

  const zeroFilesizes =
    raw.FILESIZE !== undefined &&
    Number(raw.FILESIZE) === 0 &&
    (raw.FILESIZE_MP3_128 === undefined || Number(raw.FILESIZE_MP3_128) === 0) &&
    (raw.FILESIZE_FLAC === undefined || Number(raw.FILESIZE_FLAC) === 0);
  const isUnavailable = raw.READABLE === false || zeroFilesizes;

  return {
    platform: 'deezer',
    trackId,
    title,
    artists: artists.length > 0 ? artists : ['Unknown Artist'],
    ...(album ? { album } : {}),
    ...(releaseDate ? { releaseDate } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(isrc ? { isrc } : {}),
    ...(previewUrl ? { previewUrl } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    externalUrl: `https://www.deezer.com/track/${trackId}`,
    ...(isExplicit !== undefined ? { isExplicit } : {}),
    availability: isUnavailable ? 'UNAVAILABLE' : 'AVAILABLE',
    ...(isUnavailable
      ? {
          unavailableReason: 'REGION_RESTRICTED' as const,
          unavailableDetail: 'Deezer 当前地区不可播放',
        }
      : {}),
  };
}

function extractSetCookiePairs(headers: Headers): string[] {
  const getSetCookie = (headers as unknown as { getSetCookie?: () => string[] }).getSetCookie;
  const rawList =
    typeof getSetCookie === 'function'
      ? getSetCookie.call(headers)
      : headers.get('set-cookie')
        ? [headers.get('set-cookie')!]
        : [];
  const pairs: string[] = [];
  for (const raw of rawList) {
    const first = raw.split(';')[0]?.trim();
    if (first && first.includes('=')) {
      pairs.push(first);
    }
  }
  return pairs;
}

function hasGwError(errorField: unknown): boolean {
  if (!errorField) return false;
  if (Array.isArray(errorField)) return errorField.length > 0;
  if (typeof errorField === 'object') return Object.keys(errorField as Record<string, unknown>).length > 0;
  return Boolean(errorField);
}

export class DeezerAdapter implements MusicPlatformAdapter<DeezerCredentials> {
  readonly platform = 'deezer' as const;
  private readonly limiter = new MinIntervalLimiter(240, 80);
  private readonly gwSessionCache = new Map<string, DeezerGwSession>();
  private cooldownUntil = 0;

  private async throttle(): Promise<void> {
    if (this.cooldownUntil > Date.now()) {
      const remainingMs = this.cooldownUntil - Date.now();
      if (remainingMs > 45_000) {
        const waitSec = Math.ceil(remainingMs / 1000);
        throw new RateLimitError('deezer', waitSec, `Deezer 仍在限流冷却期，需等待约 ${waitSec} 秒`);
      }
      await new Promise((r) => setTimeout(r, process.env.VITEST ? Math.min(remainingMs, 25) : remainingMs));
    }
    if (!process.env.VITEST) {
      await this.limiter.wait();
    }
  }

  private async handleRateLimitRetry(params: {
    attempt: number;
    maxRetries: number;
    retryAfterSec: number;
    reasonTag: string;
  }): Promise<boolean> {
    const { attempt, maxRetries, retryAfterSec, reasonTag } = params;
    const waitSec = Math.max(2, Math.min(retryAfterSec, 45));
    this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + waitSec * 1000);
    if (attempt >= maxRetries || retryAfterSec > 45) {
      return false;
    }
    if (!process.env.VITEST) {
      syncEventBus.emit({
        type: 'track_processed',
        message: `Deezer 触发限流 (${reasonTag})，等待 ${waitSec} 秒后自动重试...`,
        timestamp: Date.now(),
      });
    }
    await new Promise((r) => setTimeout(r, process.env.VITEST ? 25 : waitSec * 1000));
    return true;
  }

  private async getGwSession(
    rawArl: string,
    forceRefresh = false,
    rateLimitAttempt = 0,
  ): Promise<DeezerGwSession> {
    const arl = extractDeezerArl(rawArl);
    if (!arl) {
      throw new DeezerApiError('缺少 Deezer arl Cookie', 300, 'ArlAuthException');
    }

    const cached = this.gwSessionCache.get(arl);
    if (!forceRefresh && cached && Date.now() - cached.fetchedAt < 10 * 60 * 1000) {
      return cached;
    }

    await this.throttle();
    const url = `${getDeezerGwBase()}?method=deezer.getUserData&input=3&api_version=1.0&api_token=`;
    const res = await fetchWithRetry(
      url,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Cookie: `arl=${arl}`,
          'User-Agent': DEEZER_WEB_UA,
          Origin: 'https://www.deezer.com',
          Referer: 'https://www.deezer.com/',
        },
        body: '{}',
      },
      { retries: 2, timeoutMs: 15_000 },
    );

    if (res.status === 429) {
      const retryHeader = Number(res.headers.get('retry-after') ?? '');
      const sec =
        Number.isFinite(retryHeader) && retryHeader > 0
          ? retryHeader
          : Math.min(3 * Math.pow(2, rateLimitAttempt), 15);
      if (
        await this.handleRateLimitRetry({
          attempt: rateLimitAttempt,
          maxRetries: 3,
          retryAfterSec: sec,
          reasonTag: 'HTTP 429',
        })
      ) {
        return this.getGwSession(rawArl, forceRefresh, rateLimitAttempt + 1);
      }
      throw new RateLimitError('deezer', sec, `Deezer 触发限流 (HTTP 429)，需等待约 ${sec} 秒`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Deezer Gateway HTTP ${res.status}: ${text}`);
    }

    const payload = (await res.json()) as {
      error?: unknown;
      results?: {
        USER?: {
          USER_ID?: number | string;
          BLOG_NAME?: string;
          LOVEDTRACKS_ID?: string | number;
        };
        COUNTRY?: string;
        checkForm?: string;
      };
    };

    const userIdNum = Number(payload?.results?.USER?.USER_ID ?? 0);
    const apiToken = payload?.results?.checkForm?.trim() || '';
    if (!Number.isFinite(userIdNum) || userIdNum <= 0 || !apiToken) {
      this.gwSessionCache.delete(arl);
      throw new DeezerApiError(
        'Deezer arl Cookie 无效或已过期，请重新登录 deezer.com 并复制最新的 arl Cookie',
        300,
        'ArlAuthException',
      );
    }

    const cookieMap = new Map<string, string>([['arl', arl]]);
    for (const pair of extractSetCookiePairs(res.headers)) {
      const eqIdx = pair.indexOf('=');
      if (eqIdx > 0) {
        const k = pair.slice(0, eqIdx).trim();
        const v = pair.slice(eqIdx + 1).trim();
        if (k && v && k.toLowerCase() !== 'arl') {
          cookieMap.set(k, v);
        }
      }
    }
    const cookieHeader = [...cookieMap.entries()].map(([k, v]) => `${k}=${v}`).join('; ');

    const session: DeezerGwSession = {
      apiToken,
      cookieHeader,
      userId: String(userIdNum),
      username: payload.results?.USER?.BLOG_NAME?.trim() || `Deezer #${userIdNum}`,
      country: payload.results?.COUNTRY?.trim().toUpperCase() || undefined,
      lovedTracksPlaylistId: payload.results?.USER?.LOVEDTRACKS_ID
        ? String(payload.results.USER.LOVEDTRACKS_ID)
        : undefined,
      fetchedAt: Date.now(),
    };
    this.gwSessionCache.set(arl, session);
    return session;
  }

  private async gwRequest<T>(
    rawArl: string,
    method: string,
    body: Record<string, unknown> = {},
    allowRetry = true,
    rateLimitAttempt = 0,
  ): Promise<T> {
    const session = await this.getGwSession(rawArl);
    await this.throttle();
    const url = `${getDeezerGwBase()}?method=${encodeURIComponent(method)}&input=3&api_version=1.0&api_token=${encodeURIComponent(session.apiToken)}`;
    const res = await fetchWithRetry(
      url,
      {
        method: 'POST',
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Cookie: session.cookieHeader,
          'User-Agent': DEEZER_WEB_UA,
          Origin: 'https://www.deezer.com',
          Referer: 'https://www.deezer.com/',
        },
        body: JSON.stringify(body),
      },
      { retries: 2, timeoutMs: 15_000 },
    );

    if (res.status === 429) {
      const retryHeader = Number(res.headers.get('retry-after') ?? '');
      const sec =
        Number.isFinite(retryHeader) && retryHeader > 0
          ? retryHeader
          : Math.min(3 * Math.pow(2, rateLimitAttempt), 15);
      if (
        await this.handleRateLimitRetry({
          attempt: rateLimitAttempt,
          maxRetries: 3,
          retryAfterSec: sec,
          reasonTag: 'HTTP 429',
        })
      ) {
        return this.gwRequest<T>(rawArl, method, body, allowRetry, rateLimitAttempt + 1);
      }
      throw new RateLimitError('deezer', sec, `Deezer 触发限流 (HTTP 429)，需等待约 ${sec} 秒`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Deezer Gateway HTTP ${res.status}: ${text}`);
    }

    const payload = (await res.json()) as { error?: unknown; results?: T };
    if (hasGwError(payload.error)) {
      const errText =
        typeof payload.error === 'string' ? payload.error : JSON.stringify(payload.error);
      if (/VALID_TOKEN_REQUIRED/i.test(errText) && allowRetry) {
        await this.getGwSession(rawArl, true);
        return this.gwRequest<T>(rawArl, method, body, false);
      }
      if (/USER_NOT_LOGGED_IN|AUTH/i.test(errText)) {
        this.gwSessionCache.delete(extractDeezerArl(rawArl));
        throw new DeezerApiError(`Deezer ARL 会话已失效: ${errText}`, 300, 'ArlAuthException');
      }
      throw new DeezerApiError(`Deezer Gateway 调用 ${method} 失败: ${errText}`);
    }

    return payload.results as T;
  }

  private async requestJson<T>(
    url: string,
    init: RequestInit = {},
    rateLimitAttempt = 0,
  ): Promise<T> {
    await this.throttle();
    const res = await fetchWithRetry(
      url,
      {
        ...init,
        headers: {
          Accept: 'application/json',
          ...(init.headers as Record<string, string> | undefined),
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
      if (
        await this.handleRateLimitRetry({
          attempt: rateLimitAttempt,
          maxRetries: 3,
          retryAfterSec: sec,
          reasonTag: 'HTTP 429',
        })
      ) {
        return this.requestJson<T>(url, init, rateLimitAttempt + 1);
      }
      throw new RateLimitError('deezer', sec, `Deezer 触发限流 (HTTP 429)，需等待约 ${sec} 秒`);
    }

    if (res.status === 401 || res.status === 403) {
      throw new DeezerApiError(`Deezer 访问凭证无效 (HTTP ${res.status})`, 300, 'OAuthException');
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Deezer API HTTP ${res.status}: ${text}`);
    }

    const parsed = (await res.json()) as T & DeezerErrorPayload;
    if (parsed && typeof parsed === 'object' && 'error' in parsed && parsed.error) {
      const code = parsed.error.code;
      const type = parsed.error.type;
      const msg = parsed.error.message || 'Deezer API 返回错误';
      if (code === 4) {
        const sec = Math.min(3 * Math.pow(2, rateLimitAttempt), 15);
        if (
          await this.handleRateLimitRetry({
            attempt: rateLimitAttempt,
            maxRetries: 3,
            retryAfterSec: sec,
            reasonTag: 'code 4',
          })
        ) {
          return this.requestJson<T>(url, init, rateLimitAttempt + 1);
        }
        throw new RateLimitError('deezer', sec, `Deezer 触发限流 (code 4): ${msg}`);
      }
      if (code === 200 || code === 300) {
        throw new DeezerApiError(`Deezer Access Token 无效或已过期 (code ${code}): ${msg}`, code, type);
      }
      throw new DeezerApiError(`Deezer API 错误 (code ${code ?? 'unknown'}): ${msg}`, code, type);
    }

    return parsed;
  }

  private isArlMode(account: AccountContext<DeezerCredentials>): boolean {
    return account.credentials.mode === 'arl' && Boolean(account.credentials.arl?.trim());
  }

  private requireAccessToken(account: AccountContext<DeezerCredentials>): string {
    if (account.credentials.mode === 'public_only' || !account.credentials.accessToken?.trim()) {
      throw new Error(
        'Deezer 公开歌单模式为只读，无法执行写入操作；请切换为 ARL Cookie 模式或 Token 模式',
      );
    }
    return account.credentials.accessToken.trim();
  }

  async checkAuthHealth(account: AccountContext<DeezerCredentials>): Promise<AuthHealth> {
    if (account.credentials.mode === 'public_only') {
      return {
        status: 'ACTIVE',
        message: '公开歌单模式（仅读取 + 免费 ISRC 查询）',
      };
    }

    if (account.credentials.mode === 'arl') {
      const arl = account.credentials.arl?.trim();
      if (!arl) {
        return {
          status: 'EXPIRED',
          message: '缺少 Deezer arl Cookie，请重新登录 deezer.com 复制 arl',
        };
      }
      try {
        const session = await this.getGwSession(arl, true);
        if (session.userId !== account.credentials.userId) {
          const updated: DeezerCredentials = {
            ...account.credentials,
            arl: extractDeezerArl(arl),
            userId: session.userId,
          };
          account.credentials = updated;
          await account.onCredentialsUpdated?.(updated);
        }
        return {
          status: 'ACTIVE',
          message: session.country
            ? `已连接 Deezer（ARL 会话）: ${session.username} (${session.country})`
            : `已连接 Deezer（ARL 会话）: ${session.username}`,
          ...(session.country ? { storefront: session.country } : {}),
        };
      } catch (err) {
        if (err instanceof RateLimitError) {
          return { status: 'RATE_LIMITED', message: err.message };
        }
        return {
          status: 'EXPIRED',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const token = account.credentials.accessToken?.trim();
    if (!token) {
      return {
        status: 'EXPIRED',
        message: '缺少 Deezer Access Token，请填写 Token 或切换为 ARL Cookie / 公开歌单模式',
      };
    }

    try {
      const url = `${getDeezerApiBase()}/user/me?access_token=${encodeURIComponent(token)}`;
      const data = await this.requestJson<DeezerUserResponse>(url);
      const userId = data.id !== undefined ? String(data.id) : undefined;
      const name = data.name?.trim() || userId || 'Deezer User';
      const country = data.country?.trim().toUpperCase() || undefined;

      if (userId && userId !== account.credentials.userId) {
        const updated: DeezerCredentials = { ...account.credentials, userId };
        account.credentials = updated;
        await account.onCredentialsUpdated?.(updated);
      }

      return {
        status: 'ACTIVE',
        message: country ? `已连接 Deezer 账号: ${name} (${country})` : `已连接 Deezer 账号: ${name}`,
        ...(country ? { storefront: country } : {}),
      };
    } catch (err) {
      if (err instanceof RateLimitError) {
        return { status: 'RATE_LIMITED', message: err.message };
      }
      if (err instanceof DeezerApiError && (err.code === 200 || err.code === 300)) {
        return { status: 'EXPIRED', message: err.message };
      }
      return {
        status: 'EXPIRED',
        message: `Deezer 校验失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async listUserPlaylists(account: AccountContext<DeezerCredentials>): Promise<PlaylistSummary[]> {
    if (account.credentials.mode === 'public_only') {
      return [];
    }

    if (this.isArlMode(account)) {
      const arl = account.credentials.arl!;
      const session = await this.getGwSession(arl);
      const rawPlaylists: DeezerGwPlaylist[] = [];

      // Primary: deezer.userMenu includes Favorite tracks (TYPE=4) and all created/private playlists immediately
      try {
        const menu = await this.gwRequest<{
          PLAYLISTS?: { data?: DeezerGwPlaylist[] };
          FAVORITES_PLAYLISTS?: { data?: DeezerGwPlaylist[] };
        }>(arl, 'deezer.userMenu', {});
        if (Array.isArray(menu?.PLAYLISTS?.data)) {
          rawPlaylists.push(...menu.PLAYLISTS.data);
        }
        if (Array.isArray(menu?.FAVORITES_PLAYLISTS?.data)) {
          rawPlaylists.push(...menu.FAVORITES_PLAYLISTS.data);
        }
      } catch {
        // Fallback to deezer.pageProfile below
      }

      // Secondary: deezer.pageProfile covers additional profile playlists if userMenu was unavailable or partial
      try {
        const profile = await this.gwRequest<{
          TAB?: {
            playlists?: {
              data?: DeezerGwPlaylist[];
            };
          };
        }>(arl, 'deezer.pageProfile', {
          user_id: Number(session.userId) || session.userId,
          tab: 'playlists',
          nb: 200,
        });
        if (Array.isArray(profile?.TAB?.playlists?.data)) {
          rawPlaylists.push(...profile.TAB.playlists.data);
        }
      } catch (err) {
        if (rawPlaylists.length === 0) {
          throw err;
        }
      }

      const playlists: PlaylistSummary[] = [];
      const seen = new Set<string>();
      for (const pl of rawPlaylists) {
        const pid = pl.PLAYLIST_ID !== undefined ? String(pl.PLAYLIST_ID).trim() : '';
        if (!pid || seen.has(pid)) continue;
        seen.add(pid);
        const nb = Number(pl.NB_SONG);
        const pic = pl.PLAYLIST_PICTURE?.trim();
        const picType = pl.PICTURE_TYPE?.trim() || 'playlist';
        const isLoved =
          Boolean(pl.IS_LOVED_TRACK) ||
          String(pl.TYPE ?? '') === '4' ||
          (Boolean(session.lovedTracksPlaylistId) && pid === session.lovedTracksPlaylistId);
        const parentUserId =
          pl.PARENT_USER_ID !== undefined ? String(pl.PARENT_USER_ID).trim() : '';
        const isOwnedOrCollab =
          !parentUserId || parentUserId === session.userId || Number(pl.STATUS ?? 0) === 2;
        playlists.push({
          id: pid,
          name: pl.TITLE?.trim() || (isLoved ? 'Favorite tracks' : pid),
          ...(pl.DESCRIPTION?.trim() ? { description: pl.DESCRIPTION.trim() } : {}),
          ...(Number.isFinite(nb) ? { trackCount: nb } : {}),
          ...(pic
            ? {
                coverUrl: `https://e-cdns-images.dzcdn.net/images/${picType}/${pic}/250x250-000000-80-0-0.jpg`,
              }
            : {}),
          isPublic: Number(pl.STATUS ?? 0) === 0,
          ...(pl.PARENT_USERNAME?.trim() ? { ownerName: pl.PARENT_USERNAME.trim() } : {}),
          editable: isLoved || isOwnedOrCollab,
        });
      }
      return playlists;
    }

    if (!account.credentials.accessToken?.trim()) {
      return [];
    }

    const token = account.credentials.accessToken.trim();
    const playlists: PlaylistSummary[] = [];
    let nextUrl: string | null =
      `${getDeezerApiBase()}/user/me/playlists?access_token=${encodeURIComponent(token)}&limit=100`;
    let pages = 0;

    const seenUrls = new Set<string>();
    while (nextUrl && pages < 50 && !seenUrls.has(nextUrl)) {
      seenUrls.add(nextUrl);
      pages++;
      const data: DeezerPagedResponse<DeezerPlaylistItem> =
        await this.requestJson<DeezerPagedResponse<DeezerPlaylistItem>>(nextUrl);
      for (const pl of data.data ?? []) {
        if (pl.id === undefined || pl.id === null) continue;
        playlists.push({
          id: String(pl.id),
          name: pl.title?.trim() || String(pl.id),
          ...(pl.description?.trim() ? { description: pl.description.trim() } : {}),
          ...(typeof pl.nb_tracks === 'number' ? { trackCount: pl.nb_tracks } : {}),
          ...(pl.picture_medium || pl.picture
            ? { coverUrl: pl.picture_medium || pl.picture }
            : {}),
          isPublic: Boolean(pl.public),
          ...(pl.creator?.name?.trim() ? { ownerName: pl.creator.name.trim() } : {}),
          editable: !pl.is_loved_track,
        });
      }
      nextUrl = data.next ? appendAccessToken(data.next, token) : null;
    }

    return playlists;
  }

  async listEphemeralPlaylists(
    account: AccountContext<DeezerCredentials>,
  ): Promise<PlaylistSummary[]> {
    if (account.credentials.mode === 'public_only') {
      return [];
    }
    return [
      {
        id: DEEZER_FLOW_PLAYLIST_ID,
        name: 'Deezer Flow',
        description: 'Deezer 个性化智能电台流（每次拉取最新一批个性化推荐曲目，支持定期去重归档）',
        ownerName: 'Deezer',
        editable: false,
      },
    ];
  }

  async getPlaylistTracks(
    account: AccountContext<DeezerCredentials>,
    playlistId: string,
  ): Promise<CanonicalTrack[]> {
    const id = extractDeezerPlaylistId(playlistId);

    if (id === DEEZER_FLOW_PLAYLIST_ID) {
      if (this.isArlMode(account)) {
        const arl = account.credentials.arl!;
        const session = await this.getGwSession(arl);
        const res = await this.gwRequest<{ data?: DeezerGwSong[] }>(arl, 'radio.getUserRadio', {
          user_id: Number(session.userId) || session.userId,
          config_id: 'default',
        });
        const tracks: CanonicalTrack[] = [];
        for (const raw of res?.data ?? []) {
          const mapped = mapDeezerGwSong(raw);
          if (mapped) tracks.push(mapped);
        }
        return tracks;
      }
      if (account.credentials.mode === 'token' && account.credentials.accessToken?.trim()) {
        const token = account.credentials.accessToken.trim();
        const url = `${getDeezerApiBase()}/user/me/flow?access_token=${encodeURIComponent(token)}&limit=40`;
        const data = await this.requestJson<DeezerPagedResponse<DeezerRawTrack>>(url);
        const tracks: CanonicalTrack[] = [];
        for (const raw of data.data ?? []) {
          const mapped = mapDeezerTrack(raw);
          if (mapped) tracks.push(mapped);
        }
        return tracks;
      }
      throw new Error('读取 Deezer Flow 需要 ARL Cookie 或 Access Token');
    }

    if (this.isArlMode(account)) {
      const arl = account.credentials.arl!;
      const page = await this.gwRequest<{
        SONGS?: {
          data?: DeezerGwSong[];
          total?: number;
        };
      }>(arl, 'deezer.pagePlaylist', {
        playlist_id: id,
        lang: 'en',
        nb: 2000,
        start: 0,
        tab: 0,
        tags: true,
        header: true,
      });

      const tracks: CanonicalTrack[] = [];
      for (const raw of page?.SONGS?.data ?? []) {
        const mapped = mapDeezerGwSong(raw);
        if (mapped) tracks.push(mapped);
      }

      const total = Number(page?.SONGS?.total ?? tracks.length);
      let start = page?.SONGS?.data?.length ?? 0;
      let pages = 0;
      while (start > 0 && start < total && pages < 20) {
        pages++;
        const more = await this.gwRequest<{ data?: DeezerGwSong[] }>(arl, 'playlist.getSongs', {
          playlist_id: id,
          start,
          nb: 500,
        });
        const items = more?.data ?? [];
        if (items.length === 0) break;
        for (const raw of items) {
          const mapped = mapDeezerGwSong(raw);
          if (mapped) tracks.push(mapped);
        }
        start += items.length;
      }

      return tracks;
    }

    const token =
      account.credentials.mode === 'token' ? account.credentials.accessToken?.trim() : undefined;
    const tracks: CanonicalTrack[] = [];
    let nextUrl: string | null = appendAccessToken(
      `${getDeezerApiBase()}/playlist/${encodeURIComponent(id)}/tracks?limit=100`,
      token,
    );
    let pages = 0;

    const seenTrackUrls = new Set<string>();
    while (nextUrl && pages < 50 && !seenTrackUrls.has(nextUrl)) {
      seenTrackUrls.add(nextUrl);
      pages++;
      const data: DeezerPagedResponse<DeezerRawTrack> =
        await this.requestJson<DeezerPagedResponse<DeezerRawTrack>>(nextUrl);
      for (const item of data.data ?? []) {
        const mapped = mapDeezerTrack(item);
        if (mapped) {
          tracks.push(mapped);
        }
      }
      nextUrl = data.next ? appendAccessToken(data.next, token) : null;
    }

    return tracks;
  }

  async getPlaylistFingerprint(
    account: AccountContext<DeezerCredentials>,
    playlistId: string,
  ): Promise<string | null> {
    const tracks = await this.getPlaylistTracks(account, playlistId);
    return computeTrackListFingerprint(tracks.map((t) => t.trackId));
  }

  async searchByIsrc(
    _account: AccountContext<DeezerCredentials>,
    isrcs: string[],
  ): Promise<Map<string, CanonicalTrack[]>> {
    const result = new Map<string, CanonicalTrack[]>();
    const unique = [...new Set(isrcs.map(normalizeIsrcKey).filter(Boolean))];
    if (unique.length === 0) return result;

    const base = getDeezerApiBase();
    for (const isrc of unique) {
      try {
        const raw = await this.requestJson<DeezerRawTrack>(
          `${base}/track/isrc:${encodeURIComponent(isrc)}`,
        );
        const mapped = mapDeezerTrack(raw);
        if (mapped) {
          if (!mapped.isrc) {
            mapped.isrc = isrc;
          }
          result.set(isrc, [mapped]);
        }
      } catch (err) {
        if (err instanceof RateLimitError) {
          throw err;
        }
        // Code 800 ("no data") or 404 simply means this ISRC is not in Deezer catalog
        if (err instanceof DeezerApiError && err.code === 800) {
          continue;
        }
      }
    }

    return result;
  }

  async searchTracks(
    _account: AccountContext<DeezerCredentials>,
    query: SearchQuery,
  ): Promise<CanonicalTrack[]> {
    const limit = Math.min(Math.max(query.limit ?? 10, 1), 50);
    const base = getDeezerApiBase();

    const runSearch = async (q: string): Promise<CanonicalTrack[]> => {
      const trimmed = q.trim();
      if (!trimmed) return [];
      const data = await this.requestJson<DeezerPagedResponse<DeezerRawTrack>>(
        `${base}/search?q=${encodeURIComponent(trimmed)}&limit=${limit}`,
      );
      const tracks: CanonicalTrack[] = [];
      for (const raw of data.data ?? []) {
        const mapped = mapDeezerTrack(raw);
        if (mapped) tracks.push(mapped);
      }
      return tracks;
    };

    const primaryArtist = query.artists[0]?.trim();
    const title = query.title?.trim();

    if (title && primaryArtist) {
      const escapedArtist = primaryArtist.replace(/"/g, '');
      const escapedTitle = title.replace(/"/g, '');
      const structured = await runSearch(`artist:"${escapedArtist}" track:"${escapedTitle}"`);
      if (structured.length > 0) {
        return structured;
      }
    }

    const plainQuery =
      query.rawQuery?.trim() || [title, ...query.artists].filter(Boolean).join(' ').trim();
    return runSearch(plainQuery);
  }

  async addTracks(
    account: AccountContext<DeezerCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const id = extractDeezerPlaylistId(playlistId);

    if (this.isArlMode(account)) {
      const arl = account.credentials.arl!;
      const session = await this.getGwSession(arl);
      if (session.lovedTracksPlaylistId && id === session.lovedTracksPlaylistId) {
        for (const tid of trackIds) {
          await this.gwRequest<unknown>(arl, 'favorite_song.add', { SNG_ID: String(tid) });
        }
        return;
      }
      for (const batch of chunkArray(trackIds, 50)) {
        await this.gwRequest<unknown>(arl, 'playlist.addSongs', {
          playlist_id: id,
          songs: batch.map((tid) => [String(tid), 0]),
          offset: -1,
        });
      }
      return;
    }

    const token = this.requireAccessToken(account);
    const base = getDeezerApiBase();

    for (const batch of chunkArray(trackIds, 50)) {
      const url = `${base}/playlist/${encodeURIComponent(id)}/tracks?access_token=${encodeURIComponent(token)}&songs=${encodeURIComponent(batch.join(','))}`;
      await this.requestJson<boolean | Record<string, unknown>>(url, { method: 'POST' });
    }
  }

  async removeTracks(
    account: AccountContext<DeezerCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const id = extractDeezerPlaylistId(playlistId);

    if (this.isArlMode(account)) {
      const arl = account.credentials.arl!;
      const session = await this.getGwSession(arl);
      if (session.lovedTracksPlaylistId && id === session.lovedTracksPlaylistId) {
        for (const tid of trackIds) {
          await this.gwRequest<unknown>(arl, 'favorite_song.remove', { SNG_ID: String(tid) });
        }
        return;
      }
      for (const batch of chunkArray(trackIds, 50)) {
        await this.gwRequest<unknown>(arl, 'playlist.deleteSongs', {
          playlist_id: id,
          songs: batch.map((tid) => [String(tid), 0]),
        });
      }
      return;
    }

    const token = this.requireAccessToken(account);
    const base = getDeezerApiBase();

    for (const batch of chunkArray(trackIds, 50)) {
      const url = `${base}/playlist/${encodeURIComponent(id)}/tracks?access_token=${encodeURIComponent(token)}&songs=${encodeURIComponent(batch.join(','))}`;
      await this.requestJson<boolean | Record<string, unknown>>(url, { method: 'DELETE' });
    }
  }

  async createPlaylist(
    account: AccountContext<DeezerCredentials>,
    params: { name: string; description?: string; isPublic?: boolean; initialTrackIds?: string[] },
  ): Promise<PlaylistSummary> {
    if (this.isArlMode(account)) {
      const arl = account.credentials.arl!;
      const createdId = await this.gwRequest<string | number>(arl, 'playlist.create', {
        title: params.name,
        description: params.description ?? '',
        status: params.isPublic ? 0 : 1,
        songs: [],
      });
      const id = createdId !== undefined && createdId !== null ? String(createdId).trim() : '';
      if (!id) {
        throw new Error('Deezer 创建歌单失败：响应缺少歌单 ID');
      }
      if (params.initialTrackIds && params.initialTrackIds.length > 0) {
        await this.addTracks(account, id, params.initialTrackIds);
      }
      return {
        id,
        name: params.name,
        description: params.description,
        trackCount: params.initialTrackIds?.length ?? 0,
        isPublic: Boolean(params.isPublic),
        editable: true,
      };
    }

    const token = this.requireAccessToken(account);
    const base = getDeezerApiBase();
    const url = `${base}/user/me/playlists?access_token=${encodeURIComponent(token)}&title=${encodeURIComponent(params.name)}`;
    const data = await this.requestJson<{ id?: number | string }>(url, { method: 'POST' });
    const id = data?.id !== undefined && data.id !== null ? String(data.id) : '';
    if (!id) {
      throw new Error('Deezer 创建歌单失败：响应缺少歌单 ID');
    }

    if (params.initialTrackIds && params.initialTrackIds.length > 0) {
      await this.addTracks(account, id, params.initialTrackIds);
    }

    return {
      id,
      name: params.name,
      description: params.description,
      trackCount: params.initialTrackIds?.length ?? 0,
      isPublic: Boolean(params.isPublic),
      editable: true,
    };
  }
}
