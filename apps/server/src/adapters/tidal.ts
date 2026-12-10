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
  type SearchQuery,
  type TidalCredentials,
} from './base.js';
import { syncEventBus } from '../core/events.js';

const DEFAULT_TIDAL_API_BASE = 'https://openapi.tidal.com/v2';
const DEFAULT_TIDAL_AUTH_BASE = 'https://auth.tidal.com/v1/oauth2/token';
const DEFAULT_TIDAL_AUTHORIZE_URL = 'https://login.tidal.com/authorize';

const TIDAL_SCOPES = [
  'user.read',
  'playlists.read',
  'playlists.write',
].join(' ');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function getTidalApiBase(): string {
  return (process.env.TIDAL_API_BASE || DEFAULT_TIDAL_API_BASE).replace(/\/+$/, '');
}

function getTidalAuthBase(): string {
  return process.env.TIDAL_AUTH_BASE || DEFAULT_TIDAL_AUTH_BASE;
}

function getTidalAuthorizeUrl(): string {
  return process.env.TIDAL_AUTHORIZE_URL || DEFAULT_TIDAL_AUTHORIZE_URL;
}

export interface TidalPkceState {
  accountId: string;
  codeVerifier: string;
  redirectUri: string;
  createdAt: number;
}

const tidalPkceStore = new Map<string, TidalPkceState>();

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function createTidalPkceAuthUrl(
  accountId: string,
  clientId: string,
  redirectUri: string,
): { authUrl: string; state: string } {
  const codeVerifier = base64Url(crypto.randomBytes(64));
  const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());
  const state = base64Url(crypto.randomBytes(24));

  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [k, v] of tidalPkceStore.entries()) {
    if (v.createdAt < cutoff) tidalPkceStore.delete(k);
  }
  tidalPkceStore.set(state, { accountId, codeVerifier, redirectUri, createdAt: Date.now() });

  const url = new URL(getTidalAuthorizeUrl());
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', TIDAL_SCOPES);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('code_challenge', codeChallenge);

  return { authUrl: url.toString().replace(/\+/g, '%20'), state };
}

export function consumeTidalPkceState(state: string): TidalPkceState | null {
  const record = tidalPkceStore.get(state);
  if (!record) return null;
  tidalPkceStore.delete(state);
  return record;
}

export async function exchangeTidalPkceCode(params: {
  clientId: string;
  redirectUri: string;
  code: string;
  codeVerifier: string;
}): Promise<{ accessToken: string; refreshToken?: string; expiresAt: number }> {
  const body = new URLSearchParams({
    client_id: params.clientId,
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
  });

  const res = await fetchWithRetry(
    getTidalAuthBase(),
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    },
    { retries: 1, timeoutMs: 15_000 },
  );
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Tidal OAuth 换取 Token 失败 HTTP ${res.status}: ${text}`);
  }
  const data = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
  };
  if (!data.access_token) {
    throw new Error('Tidal OAuth 响应缺少 access_token');
  }
  const expiresIn = typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600;
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
  };
}

export function extractTidalPlaylistId(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return '';
  if (UUID_REGEX.test(trimmed)) return trimmed;

  const uuidUrlMatch = trimmed.match(
    /(?:listen\.|www\.)?tidal\.com\/(?:browse\/)?playlist\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
  );
  if (uuidUrlMatch?.[1]) return uuidUrlMatch[1];

  const genericMatch = trimmed.match(/\/playlist\/([0-9a-fA-F-]{8,64})/);
  if (genericMatch?.[1]) return genericMatch[1];

  return trimmed;
}

export function parseIsoDurationToMs(iso: string | number | null | undefined): number | undefined {
  if (iso === null || iso === undefined) return undefined;
  if (typeof iso === 'number') {
    if (!Number.isFinite(iso) || iso < 0) return undefined;
    return Math.round(iso > 10_000 ? iso : iso * 1000);
  }
  const trimmed = iso.trim();
  if (!trimmed) return undefined;
  const match = trimmed.match(/^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
  if (!match) return undefined;
  const [, d, h, m, s] = match;
  if (d === undefined && h === undefined && m === undefined && s === undefined) {
    return undefined;
  }
  const days = d ? Number(d) : 0;
  const hours = h ? Number(h) : 0;
  const minutes = m ? Number(m) : 0;
  const seconds = s ? Number(s) : 0;
  const totalMs = Math.round((days * 86400 + hours * 3600 + minutes * 60 + seconds) * 1000);
  return Number.isFinite(totalMs) && totalMs >= 0 ? totalMs : undefined;
}

interface JsonApiResourceIdentifier {
  id: string;
  type: string;
  meta?: {
    itemId?: string;
    [key: string]: unknown;
  };
}

interface JsonApiResource {
  id: string;
  type: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<
    string,
    {
      data?: JsonApiResourceIdentifier | JsonApiResourceIdentifier[] | null;
      links?: { next?: string | null };
    }
  >;
  meta?: {
    itemId?: string;
    [key: string]: unknown;
  };
}

interface JsonApiDocument<T = JsonApiResource | JsonApiResource[]> {
  data?: T;
  included?: JsonApiResource[];
  links?: {
    next?: string | null;
    self?: string;
  };
  errors?: Array<{ detail?: string; code?: string; status?: string }>;
}

function buildIncludedMap(included?: JsonApiResource[]): Map<string, JsonApiResource> {
  const map = new Map<string, JsonApiResource>();
  for (const res of included ?? []) {
    if (res?.id && res?.type) {
      map.set(`${res.type}:${res.id}`, res);
      if (!map.has(res.id)) {
        map.set(res.id, res);
      }
    }
  }
  return map;
}

function getRelArray(
  res: JsonApiResource,
  relName: string,
): JsonApiResourceIdentifier[] {
  const rel = res.relationships?.[relName]?.data;
  if (!rel) return [];
  return Array.isArray(rel) ? rel : [rel];
}

function resolveCoverUrl(
  albumRes: JsonApiResource | undefined,
  includedMap: Map<string, JsonApiResource>,
): string | undefined {
  if (!albumRes) return undefined;
  const attrs = albumRes.attributes ?? {};
  const imageLinks = attrs.imageLinks as Array<{ href?: string }> | undefined;
  if (Array.isArray(imageLinks) && imageLinks[0]?.href) {
    return imageLinks[0].href;
  }
  if (typeof attrs.coverUrl === 'string' && attrs.coverUrl.trim()) {
    return attrs.coverUrl.trim();
  }
  if (typeof attrs.cover === 'string' && attrs.cover.trim()) {
    const rawCover = attrs.cover.trim();
    if (/^https?:\/\//i.test(rawCover)) return rawCover;
    return `https://resources.tidal.com/images/${rawCover.replace(/-/g, '/')}/640x640.jpg`;
  }
  const coverRefs = getRelArray(albumRes, 'coverArt');
  for (const ref of coverRefs) {
    const art = includedMap.get(`${ref.type}:${ref.id}`) ?? includedMap.get(ref.id);
    const files = art?.attributes?.files as Array<{ href?: string }> | undefined;
    if (Array.isArray(files) && files[0]?.href) {
      return files[0].href;
    }
  }
  return undefined;
}

function mapTidalTrackResource(
  trackRes: JsonApiResource | undefined,
  includedMap: Map<string, JsonApiResource>,
): CanonicalTrack | null {
  if (!trackRes?.id) return null;
  const attrs = trackRes.attributes ?? {};
  const title = typeof attrs.title === 'string' ? attrs.title.trim() : '';
  if (!title) return null;

  const artistRefs = getRelArray(trackRes, 'artists');
  const artists: string[] = [];
  for (const ref of artistRefs) {
    const artistRes =
      includedMap.get(`${ref.type}:${ref.id}`) ?? includedMap.get(`artists:${ref.id}`);
    const name = typeof artistRes?.attributes?.name === 'string' ? artistRes.attributes.name.trim() : '';
    if (name && !artists.includes(name)) {
      artists.push(name);
    }
  }

  const albumRefs = getRelArray(trackRes, 'albums');
  const firstAlbumRef = albumRefs[0];
  const albumRes = firstAlbumRef
    ? includedMap.get(`${firstAlbumRef.type}:${firstAlbumRef.id}`) ??
      includedMap.get(`albums:${firstAlbumRef.id}`)
    : undefined;
  const albumTitle =
    typeof albumRes?.attributes?.title === 'string' ? albumRes.attributes.title.trim() : undefined;
  const releaseDate =
    (typeof albumRes?.attributes?.releaseDate === 'string' && albumRes.attributes.releaseDate) ||
    (typeof attrs.releaseDate === 'string' && attrs.releaseDate) ||
    undefined;

  const isrc =
    typeof attrs.isrc === 'string' && attrs.isrc.trim()
      ? attrs.isrc.replace(/[\s-]/g, '').trim().toUpperCase()
      : undefined;
  const durationMs = parseIsoDurationToMs(attrs.duration as string | number | undefined);
  const subtitle = typeof attrs.version === 'string' && attrs.version.trim() ? attrs.version.trim() : undefined;
  const externalLinks = attrs.externalLinks as Array<{ href?: string }> | undefined;
  const externalUrl =
    (Array.isArray(externalLinks) && externalLinks[0]?.href) ||
    `https://tidal.com/browse/track/${trackRes.id}`;
  const coverUrl = resolveCoverUrl(albumRes, includedMap);
  const isExplicit = typeof attrs.explicit === 'boolean' ? attrs.explicit : undefined;

  const rawAvailability = attrs.availability;
  const isUnavailable = Array.isArray(rawAvailability) && rawAvailability.length === 0;

  return {
    platform: 'tidal',
    trackId: String(trackRes.id),
    title,
    ...(subtitle ? { subtitle } : {}),
    artists: artists.length > 0 ? artists : ['Unknown Artist'],
    ...(albumTitle ? { album: albumTitle } : {}),
    ...(releaseDate ? { releaseDate } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(isrc ? { isrc } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    externalUrl,
    ...(isExplicit !== undefined ? { isExplicit } : {}),
    availability: isUnavailable ? 'UNAVAILABLE' : 'AVAILABLE',
    ...(isUnavailable
      ? {
          unavailableReason: 'REGION_RESTRICTED' as const,
          unavailableDetail: 'Tidal 当前地区不可播放 (availability=[])',
        }
      : {}),
  };
}

function normalizeIsrcKey(isrc: string): string {
  return isrc.replace(/[\s-]/g, '').trim().toUpperCase();
}

function resolveNextUrl(base: string, nextLink: string): string {
  if (/^https?:\/\//i.test(nextLink)) return nextLink;
  if (nextLink.startsWith('/v2/')) {
    const parsedBase = new URL(base);
    return `${parsedBase.origin}${nextLink}`;
  }
  if (nextLink.startsWith('/')) {
    return `${base}${nextLink}`;
  }
  return `${base}/${nextLink}`;
}

function parseRetryAfterSec(header: string | null, fallback = 5): number {
  if (!header) return fallback;
  const trimmed = header.trim();
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.ceil(numeric);
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const deltaSec = Math.ceil((dateMs - Date.now()) / 1000);
    if (deltaSec > 0) return deltaSec;
  }
  return fallback;
}

export class TidalAdapter implements MusicPlatformAdapter<TidalCredentials> {
  readonly platform = 'tidal' as const;
  private readonly limiter = new MinIntervalLimiter(550, 150);
  private readonly itemIdCache = new Map<string, string[]>();
  private cooldownUntil = 0;

  private async throttle(): Promise<void> {
    if (process.env.VITEST) return;
    const waitCooldown = this.cooldownUntil - Date.now();
    if (waitCooldown > 0) {
      await new Promise((r) => setTimeout(r, waitCooldown));
    }
    await this.limiter.wait();
  }

  private getCountryCode(account: AccountContext<TidalCredentials>): string {
    return (account.credentials.countryCode || account.storefront || 'US').trim().toUpperCase();
  }

  private async refreshAccessToken(account: AccountContext<TidalCredentials>): Promise<string> {
    const creds = account.credentials;
    if (!creds.refreshToken?.trim() || !creds.clientId?.trim()) {
      throw new Error('Tidal Access Token 已过期且缺少 Refresh Token / Client ID，请重新授权');
    }

    const body = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: creds.refreshToken.trim(),
      client_id: creds.clientId.trim(),
    });

    const res = await fetchWithRetry(
      getTidalAuthBase(),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
      },
      { retries: 1, timeoutMs: 15_000 },
    );

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Tidal 刷新 Token 失败 HTTP ${res.status}: ${text}`);
    }

    const data = (await res.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new Error('Tidal 刷新 Token 响应缺少 access_token');
    }

    const expiresIn =
      typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600;
    const updated: TidalCredentials = {
      ...creds,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || creds.refreshToken,
      expiresAt: Date.now() + Math.max(60, expiresIn - 60) * 1000,
    };
    account.credentials = updated;
    await account.onCredentialsUpdated?.(updated);
    return data.access_token;
  }

  private async ensureAccessToken(account: AccountContext<TidalCredentials>): Promise<string> {
    const creds = account.credentials;
    const nearExpiry =
      typeof creds.expiresAt === 'number' && creds.expiresAt > 0 && Date.now() >= creds.expiresAt - 60_000;

    if ((!creds.accessToken?.trim() || nearExpiry) && creds.refreshToken?.trim() && creds.clientId?.trim()) {
      return this.refreshAccessToken(account);
    }

    if (creds.accessToken?.trim()) {
      return creds.accessToken.trim();
    }

    throw new Error('Tidal 账号缺少有效的 Access Token，请先完成授权或填写凭证');
  }

  private async apiRequest<T>(
    account: AccountContext<TidalCredentials>,
    pathOrUrl: string,
    init: RequestInit = {},
    allowRefreshRetry = true,
    rateLimitRetries = 3,
  ): Promise<{ status: number; data: T | null }> {
    await this.throttle();
    const token = await this.ensureAccessToken(account);
    const base = getTidalApiBase();
    const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${base}${pathOrUrl}`;

    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.api+json',
      ...(init.headers as Record<string, string> | undefined),
    };

    const res = await fetchWithRetry(url, { ...init, headers }, { retries: 2, timeoutMs: 15_000 });

    if (res.status === 429) {
      await res.arrayBuffer().catch(() => {});
      const sec = parseRetryAfterSec(res.headers.get('retry-after'), 5);
      // Automatically wait and retry short Tidal OpenAPI v2 rate limits (<= 45s) just like SpotifyAdapter
      if (rateLimitRetries > 0 && sec <= 45) {
        const waitSec = Math.max(2, sec + 1);
        if (!process.env.VITEST) {
          this.cooldownUntil = Math.max(this.cooldownUntil, Date.now() + waitSec * 1000);
          syncEventBus.emit({
            type: 'track_processed',
            message: `Tidal 触发限流 (HTTP 429)，等待 ${waitSec} 秒后自动重试...`,
            timestamp: Date.now(),
          });
          await new Promise((r) => setTimeout(r, waitSec * 1000));
        } else {
          await new Promise((r) => setTimeout(r, 5));
        }
        return this.apiRequest<T>(
          account,
          pathOrUrl,
          init,
          allowRefreshRetry,
          rateLimitRetries - 1,
        );
      }
      throw new RateLimitError('tidal', sec, `Tidal 触发限流 (HTTP 429)，需等待约 ${sec} 秒`);
    }

    if (
      res.status === 401 &&
      allowRefreshRetry &&
      account.credentials.refreshToken?.trim() &&
      account.credentials.clientId?.trim()
    ) {
      await res.arrayBuffer().catch(() => {});
      await this.refreshAccessToken(account);
      return this.apiRequest<T>(account, pathOrUrl, init, false, rateLimitRetries);
    }

    if (res.status === 204) {
      return { status: 204, data: null };
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const err = new Error(`Tidal API HTTP ${res.status}: ${text}`) as Error & { status?: number };
      err.status = res.status;
      throw err;
    }

    const text = await res.text();
    if (!text.trim()) {
      return { status: res.status, data: null };
    }
    return { status: res.status, data: JSON.parse(text) as T };
  }

  private async resolveUserInfo(
    account: AccountContext<TidalCredentials>,
  ): Promise<{ userId: string; countryCode: string; label: string }> {
    const { data } = await this.apiRequest<JsonApiDocument<JsonApiResource>>(account, '/users/me');
    const userRes = data?.data;
    const userId = userRes?.id ? String(userRes.id) : account.credentials.userId || '';
    const rawCountry =
      typeof userRes?.attributes?.country === 'string'
        ? userRes.attributes.country
        : typeof userRes?.attributes?.countryCode === 'string'
          ? userRes.attributes.countryCode
          : account.credentials.countryCode || 'US';
    const countryCode = rawCountry.trim().toUpperCase() || 'US';
    const username =
      (typeof userRes?.attributes?.username === 'string' && userRes.attributes.username.trim()) ||
      (typeof userRes?.attributes?.email === 'string' && userRes.attributes.email.trim()) ||
      userId;

    if (
      (userId && userId !== account.credentials.userId) ||
      countryCode !== account.credentials.countryCode
    ) {
      const updated: TidalCredentials = {
        ...account.credentials,
        ...(userId ? { userId } : {}),
        countryCode,
      };
      account.credentials = updated;
      await account.onCredentialsUpdated?.(updated);
    }

    return { userId, countryCode, label: username };
  }

  async checkAuthHealth(account: AccountContext<TidalCredentials>): Promise<AuthHealth> {
    if (!account.credentials.accessToken?.trim() && !account.credentials.refreshToken?.trim()) {
      return {
        status: 'EXPIRED',
        message: '尚未完成 Tidal 授权，请填写 Access Token 或完成 OAuth 授权',
      };
    }

    try {
      const { countryCode, label } = await this.resolveUserInfo(account);
      return {
        status: 'ACTIVE',
        message: `已连接 Tidal 账号: ${label} (${countryCode})`,
        storefront: countryCode,
      };
    } catch (err) {
      if (err instanceof RateLimitError) {
        return { status: 'RATE_LIMITED', message: err.message };
      }
      const status = (err as Error & { status?: number })?.status;
      if (status === 401 || status === 403) {
        return {
          status: 'EXPIRED',
          message: 'Tidal 访问凭证无效或已过期，请重新填写或重新授权',
        };
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (/401|expired|invalid.*token|刷新 Token 失败/i.test(msg)) {
        return { status: 'EXPIRED', message: msg };
      }
      return { status: 'EXPIRED', message: `Tidal 校验失败: ${msg}` };
    }
  }

  async listUserPlaylists(account: AccountContext<TidalCredentials>): Promise<PlaylistSummary[]> {
    let userId = account.credentials.userId?.trim();
    if (!userId) {
      const info = await this.resolveUserInfo(account);
      userId = info.userId;
    }
    if (!userId) {
      throw new Error('无法获取 Tidal 用户 ID，请先校验账号连接');
    }

    const cc = this.getCountryCode(account);
    const base = getTidalApiBase();
    const playlists: PlaylistSummary[] = [];
    let nextUrl: string | null =
      `/playlists?filter[owners.id]=${encodeURIComponent(userId)}&countryCode=${encodeURIComponent(cc)}`;
    let pages = 0;

    while (nextUrl && pages < 500) {
      pages++;
      const res: { status: number; data: JsonApiDocument<JsonApiResource[]> | null } =
        await this.apiRequest<JsonApiDocument<JsonApiResource[]>>(account, nextUrl);
      const data = res.data;
      const includedMap = buildIncludedMap(data?.included);
      const items = Array.isArray(data?.data) ? data.data : [];

      for (const pl of items) {
        if (!pl?.id) continue;
        const attrs = pl.attributes ?? {};
        const name = typeof attrs.name === 'string' && attrs.name.trim() ? attrs.name.trim() : pl.id;
        const description =
          typeof attrs.description === 'string' && attrs.description.trim()
            ? attrs.description.trim()
            : undefined;
        const trackCount =
          typeof attrs.numberOfItems === 'number' ? attrs.numberOfItems : undefined;
        const coverUrl = resolveCoverUrl(pl, includedMap);
        const accessType = typeof attrs.accessType === 'string' ? attrs.accessType.toUpperCase() : '';

        playlists.push({
          id: String(pl.id),
          name,
          ...(description ? { description } : {}),
          ...(trackCount !== undefined ? { trackCount } : {}),
          ...(coverUrl ? { coverUrl } : {}),
          isPublic: accessType === 'PUBLIC',
          editable: true,
        });
      }

      nextUrl = data?.links?.next ? resolveNextUrl(base, data.links.next) : null;
    }

    return playlists;
  }

  async getPlaylistTracks(
    account: AccountContext<TidalCredentials>,
    playlistId: string,
  ): Promise<CanonicalTrack[]> {
    const id = extractTidalPlaylistId(playlistId);
    const cc = this.getCountryCode(account);
    const base = getTidalApiBase();

    // Clear stale cached itemIds for this playlist before repopulating
    const prefix = `${id}:`;
    for (const key of this.itemIdCache.keys()) {
      if (key.startsWith(prefix)) {
        this.itemIdCache.delete(key);
      }
    }

    const tracks: CanonicalTrack[] = [];
    let nextUrl: string | null =
      `/playlists/${encodeURIComponent(id)}/relationships/items?countryCode=${encodeURIComponent(cc)}&include=items,items.artists,items.albums`;
    let pages = 0;

    while (nextUrl && pages < 500) {
      pages++;
      const res: { status: number; data: JsonApiDocument<JsonApiResource[]> | null } =
        await this.apiRequest<JsonApiDocument<JsonApiResource[]>>(account, nextUrl);
      const data = res.data;
      const includedMap = buildIncludedMap(data?.included);
      const relItems = Array.isArray(data?.data) ? data.data : [];

      for (const item of relItems) {
        if (!item?.id) continue;
        const itemId = typeof item.meta?.itemId === 'string' ? item.meta.itemId : undefined;
        if (itemId) {
          const cacheKey = `${id}:${item.id}`;
          const existing = this.itemIdCache.get(cacheKey) ?? [];
          existing.push(itemId);
          this.itemIdCache.set(cacheKey, existing);
        }

        const resolved = item.attributes
          ? item
          : includedMap.get(`${item.type}:${item.id}`) ??
            includedMap.get(`tracks:${item.id}`) ??
            includedMap.get(item.id);
        const mapped = mapTidalTrackResource(resolved, includedMap);
        if (mapped) {
          tracks.push(mapped);
        }
      }

      nextUrl = data?.links?.next ? resolveNextUrl(base, data.links.next) : null;
    }

    return tracks;
  }

  async getPlaylistFingerprint(
    account: AccountContext<TidalCredentials>,
    playlistId: string,
  ): Promise<string | null> {
    const tracks = await this.getPlaylistTracks(account, playlistId);
    return computeTrackListFingerprint(tracks.map((t) => t.trackId));
  }

  async searchByIsrc(
    account: AccountContext<TidalCredentials>,
    isrcs: string[],
  ): Promise<Map<string, CanonicalTrack[]>> {
    const result = new Map<string, CanonicalTrack[]>();
    const unique = [...new Set(isrcs.map(normalizeIsrcKey).filter(Boolean))];
    if (unique.length === 0) return result;

    const cc = this.getCountryCode(account);
    const batches = chunkArray(unique, 20);

    for (const batch of batches) {
      const path = `/tracks?filter[isrc]=${batch.map(encodeURIComponent).join(',')}&countryCode=${encodeURIComponent(cc)}&include=artists,albums`;
      const { data } = await this.apiRequest<JsonApiDocument<JsonApiResource[]>>(account, path);
      const includedMap = buildIncludedMap(data?.included);
      const items = Array.isArray(data?.data) ? data.data : [];

      for (const res of items) {
        const mapped = mapTidalTrackResource(res, includedMap);
        if (!mapped?.isrc) continue;
        const key = normalizeIsrcKey(mapped.isrc);
        const list = result.get(key) ?? [];
        if (!list.some((t) => t.trackId === mapped.trackId)) {
          list.push(mapped);
        }
        result.set(key, list);
      }
    }

    return result;
  }

  async searchTracks(
    account: AccountContext<TidalCredentials>,
    query: SearchQuery,
  ): Promise<CanonicalTrack[]> {
    const rawQ = (
      query.rawQuery?.trim() || [query.title, ...query.artists].filter(Boolean).join(' ')
    ).trim();
    const q = rawQ.slice(0, 256).trim();
    if (!q) return [];

    const cc = this.getCountryCode(account);
    const limit = Math.min(Math.max(query.limit ?? 10, 1), 50);
    const path = `/searchResults?filter[query]=${encodeURIComponent(q)}&countryCode=${encodeURIComponent(cc)}&explicitFilter=INCLUDE&include=tracks,tracks.artists,tracks.albums`;

    const { data } = await this.apiRequest<JsonApiDocument<JsonApiResource[]>>(account, path);
    const includedMap = buildIncludedMap(data?.included);

    const trackRefs: Array<{ id: string; type?: string }> = [];
    const primaryItems = Array.isArray(data?.data)
      ? data.data
      : data?.data
        ? [data.data as unknown as JsonApiResource]
        : [];

    for (const item of primaryItems) {
      if (!item) continue;
      if (item.type === 'tracks' && item.id) {
        trackRefs.push({ id: item.id, type: 'tracks' });
        continue;
      }
      const relTracks = item.relationships?.tracks?.data;
      if (Array.isArray(relTracks)) {
        for (const ref of relTracks) {
          if (ref?.id) {
            trackRefs.push({ id: ref.id, type: ref.type || 'tracks' });
          }
        }
      }
    }

    const tracks: CanonicalTrack[] = [];
    const seenIds = new Set<string>();
    const appendTrack = (res: JsonApiResource | undefined) => {
      const mapped = mapTidalTrackResource(res, includedMap);
      if (mapped && !seenIds.has(mapped.trackId)) {
        seenIds.add(mapped.trackId);
        tracks.push(mapped);
      }
    };

    for (const ref of trackRefs) {
      const resolved =
        includedMap.get(`${ref.type || 'tracks'}:${ref.id}`) ??
        includedMap.get(`tracks:${ref.id}`) ??
        includedMap.get(ref.id);
      appendTrack(resolved);
      if (tracks.length >= limit) return tracks;
    }

    if (tracks.length === 0 && Array.isArray(data?.included)) {
      for (const res of data.included) {
        if (res?.type === 'tracks') {
          appendTrack(res);
          if (tracks.length >= limit) break;
        }
      }
    }

    return tracks;
  }

  async addTracks(
    account: AccountContext<TidalCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const id = extractTidalPlaylistId(playlistId);
    const cc = this.getCountryCode(account);
    const batches = chunkArray(trackIds, 20);

    for (const batch of batches) {
      await this.apiRequest(
        account,
        `/playlists/${encodeURIComponent(id)}/relationships/items?countryCode=${encodeURIComponent(cc)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/vnd.api+json' },
          body: JSON.stringify({
            data: batch.map((tid) => ({ id: String(tid), type: 'tracks' })),
          }),
        },
      );
    }
  }

  async removeTracks(
    account: AccountContext<TidalCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const id = extractTidalPlaylistId(playlistId);
    const cc = this.getCountryCode(account);

    // Ensure itemId cache is populated for this playlist
    const needsRefresh = trackIds.some((tid) => !this.itemIdCache.get(`${id}:${tid}`)?.length);
    if (needsRefresh) {
      await this.getPlaylistTracks(account, id);
    }

    const payloadItems = trackIds.map((tid) => {
      const key = `${id}:${tid}`;
      const list = this.itemIdCache.get(key);
      const itemId = list && list.length > 0 ? list.shift() : undefined;
      return {
        id: String(tid),
        type: 'tracks' as const,
        ...(itemId ? { meta: { itemId } } : {}),
      };
    });

    const batches = chunkArray(payloadItems, 20);
    for (const batch of batches) {
      await this.apiRequest(
        account,
        `/playlists/${encodeURIComponent(id)}/relationships/items?countryCode=${encodeURIComponent(cc)}`,
        {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/vnd.api+json' },
          body: JSON.stringify({ data: batch }),
        },
      );
    }
  }

  async createPlaylist(
    account: AccountContext<TidalCredentials>,
    params: { name: string; description?: string; isPublic?: boolean; initialTrackIds?: string[] },
  ): Promise<PlaylistSummary> {
    const cc = this.getCountryCode(account);
    const { data } = await this.apiRequest<JsonApiDocument<JsonApiResource>>(
      account,
      `/playlists?countryCode=${encodeURIComponent(cc)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/vnd.api+json' },
        body: JSON.stringify({
          data: {
            type: 'playlists',
            attributes: {
              name: params.name,
              description: params.description ?? '',
              accessType: params.isPublic ? 'PUBLIC' : 'UNLISTED',
            },
          },
        }),
      },
    );

    const created = data?.data;
    const id = created?.id ? String(created.id) : '';
    if (!id) {
      throw new Error('Tidal 创建歌单失败：响应缺少歌单 ID');
    }

    if (params.initialTrackIds && params.initialTrackIds.length > 0) {
      await this.addTracks(account, id, params.initialTrackIds);
    }

    return {
      id,
      name:
        (typeof created?.attributes?.name === 'string' && created.attributes.name.trim()) ||
        params.name,
      description: params.description,
      trackCount: params.initialTrackIds?.length ?? 0,
      isPublic: Boolean(params.isPublic),
      editable: true,
    };
  }
}
