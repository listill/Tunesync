import crypto from 'node:crypto';
import type { CanonicalTrack, DeadTrackReason, PlaylistSummary } from '@tunesync/shared';
import {
  chunkArray,
  fetchWithRetry,
  MinIntervalLimiter,
  RateLimitError,
  type AccountContext,
  type AuthHealth,
  type MusicPlatformAdapter,
  type SearchQuery,
  type SpotifyCredentials,
  type SpotifyPathfinderConfig,
} from './base.js';
import { syncEventBus } from '../core/events.js';

const SPOTIFY_API_BASE = 'https://api.spotify.com/v1';
const SPOTIFY_AUTH_URL = 'https://accounts.spotify.com/authorize';
const SPOTIFY_TOKEN_URL = 'https://accounts.spotify.com/api/token';

const SPOTIFY_SCOPES = [
  'playlist-read-private',
  'playlist-read-collaborative',
  'playlist-modify-private',
  'playlist-modify-public',
  'user-read-private',
  'user-top-read',
  'user-read-recently-played',
].join(' ');

export interface PkceState {
  accountId: string;
  codeVerifier: string;
  createdAt: number;
}

const pkceStore = new Map<string, PkceState>();

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function createSpotifyPkceAuthUrl(
  accountId: string,
  clientId: string,
  redirectUri: string,
): { authUrl: string; state: string } {
  const codeVerifier = base64Url(crypto.randomBytes(64));
  const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());
  const state = base64Url(crypto.randomBytes(24));

  // Cleanup stale states older than 15 minutes
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [k, v] of pkceStore.entries()) {
    if (v.createdAt < cutoff) pkceStore.delete(k);
  }
  pkceStore.set(state, { accountId, codeVerifier, createdAt: Date.now() });

  const url = new URL(SPOTIFY_AUTH_URL);
  url.searchParams.set('client_id', clientId);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', SPOTIFY_SCOPES);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('code_challenge', codeChallenge);

  return { authUrl: url.toString(), state };
}

export function consumeSpotifyPkceState(state: string): PkceState | null {
  const record = pkceStore.get(state);
  if (!record) return null;
  pkceStore.delete(state);
  return record;
}

export async function exchangeSpotifyPkceCode(params: {
  clientId: string;
  redirectUri: string;
  code: string;
  codeVerifier: string;
}): Promise<{ accessToken: string; refreshToken: string; expiresAt: number }> {
  const body = new URLSearchParams({
    client_id: params.clientId,
    grant_type: 'authorization_code',
    code: params.code,
    redirect_uri: params.redirectUri,
    code_verifier: params.codeVerifier,
  });

  const res = await fetch(SPOTIFY_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Spotify OAuth 换取 Token 失败 HTTP ${res.status}: ${text}`);
  }
  const data = (await res.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: Date.now() + Math.max(60, data.expires_in - 60) * 1000,
  };
}

export interface SpotifyRawTrack {
  id?: string | null;
  uri?: string;
  name?: string;
  artists?: Array<{ name?: string }>;
  album?: {
    name?: string;
    release_date?: string;
    images?: Array<{ url?: string }>;
  };
  duration_ms?: number;
  external_ids?: { isrc?: string };
  preview_url?: string | null;
  external_urls?: { spotify?: string };
  explicit?: boolean;
  is_local?: boolean;
  is_playable?: boolean;
  restrictions?: {
    reason?: string;
  };
}

export function mapSpotifyTrack(raw: SpotifyRawTrack | null | undefined): CanonicalTrack | null {
  if (!raw || !raw.name) return null;
  const trackId = raw.id || (raw.is_local ? raw.uri : undefined);
  if (!trackId) return null;

  let availability: 'AVAILABLE' | 'UNAVAILABLE' = 'AVAILABLE';
  let unavailableReason: DeadTrackReason | undefined;
  let unavailableDetail: string | undefined;

  if (raw.is_local === true) {
    availability = 'UNAVAILABLE';
    unavailableReason = 'UNPLAYABLE';
    unavailableDetail = 'Spotify 本地文件无法在线播放 (is_local)';
  } else if (raw.is_playable === false || Boolean(raw.restrictions?.reason)) {
    availability = 'UNAVAILABLE';
    const restrictionReason = raw.restrictions?.reason?.toLowerCase();
    if (restrictionReason === 'market') {
      unavailableReason = 'REGION_RESTRICTED';
      unavailableDetail = 'Spotify 当前地区不可播放 (restrictions.reason=market)';
    } else if (restrictionReason === 'product' || restrictionReason === 'explicit') {
      unavailableReason = 'UNPLAYABLE';
      unavailableDetail = `Spotify 账号权限或内容受限 (restrictions.reason=${restrictionReason})`;
    } else {
      unavailableReason = 'COPYRIGHT_REMOVED';
      unavailableDetail = restrictionReason
        ? `Spotify 歌曲不可播放 (restrictions.reason=${restrictionReason})`
        : 'Spotify 歌曲不可播放 (is_playable=false)';
    }
  }

  return {
    platform: 'spotify',
    trackId,
    title: raw.name.trim(),
    artists:
      raw.artists?.map((a) => a.name?.trim()).filter((v): v is string => Boolean(v)) ?? [
        'Unknown Artist',
      ],
    album: raw.album?.name?.trim() || undefined,
    releaseDate: raw.album?.release_date || undefined,
    durationMs: raw.duration_ms,
    isrc: raw.external_ids?.isrc?.trim() || undefined,
    previewUrl: raw.preview_url || undefined,
    coverUrl: raw.album?.images?.[0]?.url || undefined,
    externalUrl:
      raw.external_urls?.spotify ||
      (raw.id ? `https://open.spotify.com/track/${raw.id}` : undefined),
    isExplicit: raw.explicit,
    availability,
    ...(unavailableReason ? { unavailableReason } : {}),
    ...(unavailableDetail ? { unavailableDetail } : {}),
  };
}

const DEFAULT_SEARCH_TRACKS_HASH =
  'b02683192a98dde7966b5e6655a79eeb62713eab703eda9902c932818dd52751';
const DEFAULT_SEARCH_DESKTOP_HASH =
  'dd4baf2c2759133c5422531bda654eadd8363589991778e0496abb8b9d9a40bc';

const DEFAULT_SEARCH_TRACKS_VARIABLES: Record<string, unknown> = {
  searchTerm: '',
  offset: 0,
  limit: 10,
  numberOfTopResults: 10,
  includeAudiobooks: true,
  includePreReleases: false,
  includeAlbumPreReleases: false,
  includeAuthors: false,
  includeEpisodeContentRatingsV2: false,
};

let cachedLiveSearchHashes: {
  searchTracks: string;
  searchDesktop: string;
  fetchedAt: number;
} | null = null;

async function fetchLiveSpotifySearchHashes(force = false): Promise<{
  searchTracks: string;
  searchDesktop: string;
}> {
  if (
    !force &&
    cachedLiveSearchHashes &&
    Date.now() - cachedLiveSearchHashes.fetchedAt < 6 * 60 * 60 * 1000
  ) {
    return cachedLiveSearchHashes;
  }

  try {
    const htmlRes = await fetch('https://open.spotify.com/', {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(8000),
    });
    if (!htmlRes.ok) throw new Error(`HTTP ${htmlRes.status}`);
    const html = await htmlRes.text();
    const playerJsMatch = html.match(
      /https:\/\/open\.spotifycdn\.com\/cdn\/build\/web-player\/web-player\.[0-9a-f]+\.js/,
    );
    if (!playerJsMatch) throw new Error('web-player.js not found');

    const playerJs = await (
      await fetch(playerJsMatch[0], { signal: AbortSignal.timeout(8000) })
    ).text();
    const idMatch = playerJs.match(/(\d+)\s*:\s*"xpui-routes-search"/);
    if (!idMatch?.[1]) throw new Error('search chunk id not found');
    const hashMatch = playerJs.match(new RegExp(`${idMatch[1]}\\s*:\\s*"([0-9a-f]+)"`));
    if (!hashMatch?.[1]) throw new Error('search chunk hash not found');

    const chunkUrl = `https://open.spotifycdn.com/cdn/build/web-player/xpui-routes-search.${hashMatch[1]}.js`;
    const searchJs = await (await fetch(chunkUrl, { signal: AbortSignal.timeout(8000) })).text();

    const tracksHash =
      searchJs.match(/"searchTracks"\s*,\s*"query"\s*,\s*"([0-9a-f]{64})"/)?.[1] ??
      DEFAULT_SEARCH_TRACKS_HASH;
    const desktopHash =
      searchJs.match(/"searchDesktop"\s*,\s*"query"\s*,\s*"([0-9a-f]{64})"/)?.[1] ??
      DEFAULT_SEARCH_DESKTOP_HASH;

    cachedLiveSearchHashes = {
      searchTracks: tracksHash,
      searchDesktop: desktopHash,
      fetchedAt: Date.now(),
    };
    return cachedLiveSearchHashes;
  } catch {
    return {
      searchTracks: DEFAULT_SEARCH_TRACKS_HASH,
      searchDesktop: DEFAULT_SEARCH_DESKTOP_HASH,
    };
  }
}

export function parseSpotifyPathfinderCurl(
  rawInput: string,
): { ok: true; config: SpotifyPathfinderConfig } | { ok: false; error: string } {
  const input = rawInput.trim();
  if (!input) {
    return { ok: false, error: '输入内容为空' };
  }

  // Normalize shell line continuations
  const normalized = input.replace(/\\\r?\n/g, ' ').trim();

  // Extract headers from -H / --header flags (supports single quotes, $'...', and double quotes)
  const headers = new Map<string, string>();
  const headerRegex = /(?:-H|--header)\s+(?:\$'((?:\\.|[^'\\])*)'|'([^']*)'|"((?:\\.|[^"\\])*)")/g;
  let m: RegExpExecArray | null;
  while ((m = headerRegex.exec(normalized)) !== null) {
    const rawHeader = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\"/g, '"').replace(/\\'/g, "'");
    const colonIdx = rawHeader.indexOf(':');
    if (colonIdx > 0) {
      const key = rawHeader.slice(0, colonIdx).trim().toLowerCase();
      const val = rawHeader.slice(colonIdx + 1).trim();
      headers.set(key, val);
    }
  }

  const authorization = headers.get('authorization');
  if (!authorization || !/^Bearer\s+/i.test(authorization)) {
    if (/^Bearer\s+/i.test(normalized) || /^[A-Za-z0-9\-_]{80,}$/.test(normalized)) {
      return {
        ok: false,
        error:
          '单贴 Bearer Token 缺少 client-token 请求头。请在 open.spotify.com 的 Network 面板筛选 pathfinder，右键任意一条 query 请求选择「Copy → Copy as cURL (bash)」整段粘贴。',
      };
    }
    return {
      ok: false,
      error:
        'cURL 中未找到 Authorization: Bearer 请求头。请确认已登录 open.spotify.com，右键任意 pathfinder query 请求选「Copy as cURL」粘贴。',
    };
  }

  const clientToken = headers.get('client-token');
  const appPlatform = headers.get('app-platform') ?? 'WebPlayer';
  const spotifyAppVersion = headers.get('spotify-app-version');

  const urlMatch = normalized.match(
    /https:\/\/api-partner\.spotify\.com\/pathfinder\/v[12]\/query[^\s'"]*/i,
  );
  const endpointUrl = urlMatch
    ? `${new URL(urlMatch[0]).origin}${new URL(urlMatch[0]).pathname}`
    : 'https://api-partner.spotify.com/pathfinder/v2/query';

  // If user happened to copy a searchTracks / searchDesktop request, reuse its exact hash & variables;
  // otherwise (e.g. accountAttributes or any other open.spotify.com query), automatically wire searchTracks!
  let operationName = 'searchTracks';
  let sha256Hash = cachedLiveSearchHashes?.searchTracks ?? DEFAULT_SEARCH_TRACKS_HASH;
  let variablesTemplate: Record<string, unknown> = { ...DEFAULT_SEARCH_TRACKS_VARIABLES };
  let method: 'POST' | 'GET' = 'POST';

  const dataMatch = normalized.match(
    /(?:--data-raw|--data-binary|--data|-d)\s+(?:\$'((?:\\.|[^'\\])*)'|'([^']*)'|"((?:\\.|[^"\\])*)")/,
  );

  if (dataMatch) {
    const rawBody = (dataMatch[1] ?? dataMatch[2] ?? dataMatch[3] ?? '')
      .replace(/\\"/g, '"')
      .replace(/\\'/g, "'")
      .replace(/\\n/g, '\n');
    try {
      const bodyJson = JSON.parse(rawBody) as {
        operationName?: string;
        variables?: Record<string, unknown>;
        extensions?: { persistedQuery?: { sha256Hash?: string } };
      };
      if (
        bodyJson.operationName &&
        /search/i.test(bodyJson.operationName) &&
        bodyJson.variables &&
        'searchTerm' in bodyJson.variables &&
        bodyJson.extensions?.persistedQuery?.sha256Hash
      ) {
        operationName = bodyJson.operationName;
        sha256Hash = bodyJson.extensions.persistedQuery.sha256Hash;
        variablesTemplate = bodyJson.variables;
        method = 'POST';
      }
    } catch {
      // Fall back to default searchTracks config using extracted Authorization + client-token
    }
  } else if (urlMatch) {
    const parsedUrl = new URL(urlMatch[0]);
    const op = parsedUrl.searchParams.get('operationName') ?? '';
    if (/search/i.test(op)) {
      try {
        const ext = JSON.parse(parsedUrl.searchParams.get('extensions') ?? '{}') as {
          persistedQuery?: { sha256Hash?: string };
        };
        const vars = JSON.parse(parsedUrl.searchParams.get('variables') ?? '{}') as Record<
          string,
          unknown
        >;
        if (ext.persistedQuery?.sha256Hash && 'searchTerm' in vars) {
          method = 'GET';
          operationName = op;
          sha256Hash = ext.persistedQuery.sha256Hash;
          variablesTemplate = vars;
        }
      } catch {
        // Fall back to POST searchTracks
      }
    }
  }

  return {
    ok: true,
    config: {
      endpointUrl,
      method,
      authorization,
      clientToken,
      appPlatform,
      spotifyAppVersion,
      operationName,
      sha256Hash,
      variablesTemplate,
    },
  };
}

interface PathfinderTrackNode {
  uri?: string;
  id?: string;
  name?: string;
  duration?: { totalMilliseconds?: number };
  trackDuration?: { totalMilliseconds?: number };
  contentRating?: { label?: string };
  artists?: { items?: Array<{ profile?: { name?: string }; name?: string }> };
  albumOfTrack?: {
    name?: string;
    date?: { year?: number; isoString?: string };
    coverArt?: { sources?: Array<{ url?: string }> };
  };
}

export function extractPathfinderTracks(json: unknown): CanonicalTrack[] {
  const root = json as {
    data?: {
      searchV2?: { tracksV2?: { items?: Array<{ item?: { data?: PathfinderTrackNode }; track?: PathfinderTrackNode }> } };
      searchDesktop?: { tracksV2?: { items?: Array<{ item?: { data?: PathfinderTrackNode }; track?: PathfinderTrackNode }> } };
    };
  };

  const items =
    root?.data?.searchV2?.tracksV2?.items ??
    root?.data?.searchDesktop?.tracksV2?.items ??
    [];

  const tracks: CanonicalTrack[] = [];
  for (const entry of items) {
    const node = entry.item?.data ?? entry.track;
    if (!node) continue;
    const id =
      node.id ??
      (node.uri?.startsWith('spotify:track:') ? node.uri.slice('spotify:track:'.length) : undefined);
    const title = node.name?.trim();
    if (!id || !title) continue;

    const artists = (node.artists?.items ?? [])
      .map((a) => (a.profile?.name ?? a.name)?.trim())
      .filter((v): v is string => Boolean(v));

    tracks.push({
      platform: 'spotify',
      trackId: id,
      title,
      artists: artists.length > 0 ? artists : ['Unknown Artist'],
      album: node.albumOfTrack?.name?.trim() || undefined,
      releaseDate:
        node.albumOfTrack?.date?.isoString ??
        (node.albumOfTrack?.date?.year ? String(node.albumOfTrack.date.year) : undefined),
      durationMs: node.duration?.totalMilliseconds ?? node.trackDuration?.totalMilliseconds,
      coverUrl: node.albumOfTrack?.coverArt?.sources?.[0]?.url || undefined,
      externalUrl: `https://open.spotify.com/track/${id}`,
      isExplicit: node.contentRating?.label === 'EXPLICIT',
    });
  }
  return tracks;
}

export class SpotifyAdapter implements MusicPlatformAdapter<SpotifyCredentials> {
  readonly platform = 'spotify' as const;
  // Normal Spotify Web API pacing (~1 req/sec) for playlist reads / writes & Pathfinder
  private readonly limiter = new MinIntervalLimiter(
    process.env.VITEST ? 0 : 900,
    process.env.VITEST ? 0 : 350,
  );
  // Gentler pacing (~2.4–3.1s/req) specifically for official Spotify 2026 Dev Mode `/search`
  // (标准省配额模式) to avoid tripping Spotify's tight rolling 30s & hourly search quota.
  private readonly devSearchLimiter = new MinIntervalLimiter(
    process.env.VITEST ? 0 : 2400,
    process.env.VITEST ? 0 : 700,
  );
  // Per-account HTTP 429 Retry-After cooldown gate: avoids poking Spotify while already rate-limited
  // (which otherwise resets/extends Dev Mode bans).
  private readonly rateLimitedUntil = new Map<string, number>();
  // Snapshot-keyed playlist track cache: cuts unchanged 1000-track playlist reads from ~10 calls to 1 call.
  private readonly playlistCache = new Map<
    string,
    { snapshotId: string; tracks: CanonicalTrack[]; cachedAt: number }
  >();
  // Short-lived search result cache (10 min TTL) so retries / dry-runs / duplicate queries burn 0 extra quota.
  private readonly searchCache = new Map<string, { tracks: CanonicalTrack[]; expiresAt: number }>();

  getRateLimitRemainingSec(accountId: string): number {
    const until = this.rateLimitedUntil.get(accountId);
    if (!until) return 0;
    const remainingMs = until - Date.now();
    if (remainingMs <= 0) {
      this.rateLimitedUntil.delete(accountId);
      return 0;
    }
    return Math.ceil(remainingMs / 1000);
  }

  private getCachedSearch(cacheKey: string): CanonicalTrack[] | null {
    const hit = this.searchCache.get(cacheKey);
    if (!hit) return null;
    if (Date.now() > hit.expiresAt) {
      this.searchCache.delete(cacheKey);
      return null;
    }
    return [...hit.tracks];
  }

  private setCachedSearch(cacheKey: string, tracks: CanonicalTrack[]): void {
    if (this.searchCache.size >= 500) {
      const oldestKey = this.searchCache.keys().next().value;
      if (oldestKey) this.searchCache.delete(oldestKey);
    }
    this.searchCache.set(cacheKey, {
      tracks: [...tracks],
      expiresAt: Date.now() + 10 * 60 * 1000,
    });
  }

  private async ensureAccessToken(account: AccountContext<SpotifyCredentials>): Promise<string> {
    const creds = account.credentials;
    if (!creds.accessToken || !creds.refreshToken) {
      throw new Error('Spotify 账号尚未完成 OAuth 授权，请在账号管理页点击授权');
    }
    if (creds.expiresAt && creds.expiresAt > Date.now() + 30_000) {
      return creds.accessToken;
    }

    const body = new URLSearchParams({
      client_id: creds.clientId,
      grant_type: 'refresh_token',
      refresh_token: creds.refreshToken,
    });
    const res = await fetchWithRetry(SPOTIFY_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body,
    });
    if (!res.ok) {
      const errText = await res.text();
      throw new Error(`Spotify Token 刷新失败 HTTP ${res.status}: ${errText}`);
    }
    const data = (await res.json()) as {
      access_token: string;
      refresh_token?: string;
      expires_in: number;
    };

    const updated: SpotifyCredentials = {
      ...creds,
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? creds.refreshToken,
      expiresAt: Date.now() + Math.max(60, data.expires_in - 60) * 1000,
    };
    account.credentials = updated;
    if (account.onCredentialsUpdated) {
      await account.onCredentialsUpdated(updated);
    }
    return updated.accessToken!;
  }

  private async request<T>(
    account: AccountContext<SpotifyCredentials>,
    pathOrUrl: string,
    init: RequestInit = {},
    retries = 2,
    isDevSearch = false,
  ): Promise<T> {
    const remainingCooldown = this.getRateLimitRemainingSec(account.id);
    if (remainingCooldown > 0) {
      const waitText =
        remainingCooldown >= 120
          ? `约 ${Math.ceil(remainingCooldown / 60)} 分钟`
          : `约 ${remainingCooldown} 秒`;
      throw new RateLimitError(
        'spotify',
        remainingCooldown,
        `Spotify 账号仍在官方限流冷却期（剩余${waitText}），已自动暂停请求以避免延长封禁`,
      );
    }

    if (isDevSearch) {
      await this.devSearchLimiter.wait();
    } else {
      await this.limiter.wait();
    }
    const token = await this.ensureAccessToken(account);
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${SPOTIFY_API_BASE}${pathOrUrl}`;

    const res = await fetchWithRetry(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${token}`,
        'Accept-Language': 'zh-CN,zh-TW;q=0.9,zh;q=0.8',
        'Content-Type': 'application/json',
        ...(init.headers ?? {}),
      },
    });

    if (res.status === 429) {
      const retryHeader = res.headers.get('Retry-After');
      const retryAfterSec = Math.max(2, Number(retryHeader ?? '5') || 5);
      // If Retry-After is short (<= 45s), sleep and retry automatically; if huge, record per-account cooldown & throw RateLimitError so SyncEngine flushes progress cleanly
      if (retries > 0 && retryAfterSec <= 45) {
        syncEventBus.emit({
          type: 'track_processed',
          message: `Spotify 触发限流 (429)，等待 ${retryAfterSec + 1} 秒后自动重试...`,
          timestamp: Date.now(),
        });
        await new Promise((r) => setTimeout(r, (retryAfterSec + 1) * 1000));
        return this.request<T>(account, pathOrUrl, init, retries - 1, isDevSearch);
      }
      this.rateLimitedUntil.set(account.id, Date.now() + (retryAfterSec + 5) * 1000);
      const waitText =
        retryAfterSec >= 120
          ? `约 ${Math.ceil(retryAfterSec / 60)} 分钟`
          : `约 ${retryAfterSec} 秒`;
      throw new RateLimitError(
        'spotify',
        retryAfterSec,
        `Spotify API 触发限流 (HTTP 429 QUOTA_EXCEEDED)，平台要求等待${waitText}后再试`,
      );
    }

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Spotify API HTTP ${res.status}: ${text.slice(0, 240)}`);
    }

    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  async checkAuthHealth(account: AccountContext<SpotifyCredentials>): Promise<AuthHealth> {
    if (!account.credentials.refreshToken) {
      return { status: 'EXPIRED', message: '尚未完成 Spotify PKCE 授权' };
    }
    try {
      const me = await this.request<{
        id: string;
        display_name?: string;
        country?: string;
        product?: string;
      }>(account, '/me');

      if (me.country && me.country !== account.credentials.market) {
        account.credentials = { ...account.credentials, market: me.country, userId: me.id };
        if (account.onCredentialsUpdated) {
          await account.onCredentialsUpdated(account.credentials);
        }
      }

      return {
        status: 'ACTIVE',
        storefront: me.country,
        message: `已授权：${me.display_name ?? me.id}（区域 ${me.country ?? '未知'} / ${me.product ?? 'account'}）`,
      };
    } catch (err) {
      return {
        status: 'EXPIRED',
        message: `Spotify 授权失效：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async listUserPlaylists(account: AccountContext<SpotifyCredentials>): Promise<PlaylistSummary[]> {
    const result: PlaylistSummary[] = [];
    let nextUrl: string | null = '/me/playlists?limit=50';

    while (nextUrl) {
      const page: {
        items?: Array<{
          id: string;
          name: string;
          description?: string;
          public?: boolean;
          collaborative?: boolean;
          owner?: { id?: string; display_name?: string };
          images?: Array<{ url?: string }>;
          tracks?: { total?: number };
          items?: { total?: number };
        }>;
        next?: string | null;
      } = await this.request(account, nextUrl);

      for (const pl of page.items ?? []) {
        const isMine =
          !account.credentials.userId ||
          pl.owner?.id === account.credentials.userId ||
          Boolean(pl.collaborative);
        result.push({
          id: pl.id,
          name: pl.name,
          description: pl.description || undefined,
          trackCount: pl.items?.total ?? pl.tracks?.total ?? 0,
          coverUrl: pl.images?.[0]?.url || undefined,
          isPublic: pl.public,
          ownerName: pl.owner?.display_name || pl.owner?.id,
          editable: isMine,
        });
      }
      nextUrl = page.next ?? null;
    }

    return result;
  }

  async getPlaylistFingerprint(
    account: AccountContext<SpotifyCredentials>,
    playlistId: string,
  ): Promise<string | null> {
    const data = await this.request<{ snapshot_id?: string }>(
      account,
      `/playlists/${encodeURIComponent(playlistId)}?fields=snapshot_id`,
    );
    return data.snapshot_id ?? null;
  }

  async getPlaylistTracks(
    account: AccountContext<SpotifyCredentials>,
    playlistId: string,
  ): Promise<CanonicalTrack[]> {
    const cacheKey = `${account.id}:${playlistId}`;
    const cached = this.playlistCache.get(cacheKey);
    let currentSnapshotId: string | null = null;
    try {
      currentSnapshotId = await this.getPlaylistFingerprint(account, playlistId);
      if (cached && currentSnapshotId && currentSnapshotId === cached.snapshotId) {
        return [...cached.tracks];
      }
    } catch (err) {
      if (err instanceof RateLimitError) throw err;
      // Non-fatal: continue fetching /items even if snapshot_id query is unavailable
    }

    const tracks: CanonicalTrack[] = [];
    // Support both 2026 /items and legacy /tracks seamlessly, with market for track relinking & is_playable
    const marketParam = encodeURIComponent(account.credentials.market || 'from_token');
    let nextUrl: string | null = `/playlists/${encodeURIComponent(playlistId)}/items?limit=100&market=${marketParam}`;
    let triedWithoutMarket = false;
    let triedFallback = false;

    while (nextUrl) {
      let page: {
        items?: Array<{ item?: SpotifyRawTrack | null; track?: SpotifyRawTrack | null }>;
        next?: string | null;
      };
      try {
        page = await this.request(account, nextUrl);
      } catch (err) {
        if (err instanceof RateLimitError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (!triedWithoutMarket && nextUrl.includes('market=') && msg.includes('HTTP 400')) {
          triedWithoutMarket = true;
          nextUrl = nextUrl.replace(/&market=[^&]+/, '').replace(/\?market=[^&]+&?/, '?');
          continue;
        }
        if (!triedFallback && nextUrl.includes('/items') && msg.includes('HTTP 404')) {
          triedFallback = true;
          nextUrl = triedWithoutMarket
            ? `/playlists/${encodeURIComponent(playlistId)}/tracks?limit=100`
            : `/playlists/${encodeURIComponent(playlistId)}/tracks?limit=100&market=${marketParam}`;
          continue;
        }
        throw err;
      }

      for (const entry of page.items ?? []) {
        const mapped = mapSpotifyTrack(entry.item ?? entry.track);
        if (mapped) tracks.push(mapped);
      }
      nextUrl = page.next ?? null;
    }

    if (currentSnapshotId) {
      this.playlistCache.set(cacheKey, {
        snapshotId: currentSnapshotId,
        tracks: [...tracks],
        cachedAt: Date.now(),
      });
    }

    return tracks;
  }

  private async searchWithPathfinder(
    account: AccountContext<SpotifyCredentials>,
    searchTerm: string,
    limit = 10,
    allowHashRefresh = true,
  ): Promise<{ ok: true; tracks: CanonicalTrack[] } | { ok: false; status?: number; message: string }> {
    const cfg = account.credentials.webSearchConfig;
    if (!cfg) {
      return { ok: false, message: '未配置网页搜索加速' };
    }

    await this.limiter.wait();

    const variables: Record<string, unknown> = {
      ...cfg.variablesTemplate,
      searchTerm,
      offset: 0,
      limit: Math.min(limit, 10),
    };
    const extensions = {
      persistedQuery: {
        version: 1,
        sha256Hash: cfg.sha256Hash,
      },
    };

    const headers: Record<string, string> = {
      Authorization: cfg.authorization,
      Accept: 'application/json',
      'Accept-Language': 'zh-CN,zh-TW;q=0.9,zh;q=0.8',
      Origin: 'https://open.spotify.com',
      Referer: 'https://open.spotify.com/',
      'User-Agent':
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
    };
    if (cfg.clientToken) headers['client-token'] = cfg.clientToken;
    if (cfg.appPlatform) headers['app-platform'] = cfg.appPlatform;
    if (cfg.spotifyAppVersion) headers['spotify-app-version'] = cfg.spotifyAppVersion;

    let res: Response;
    if (cfg.method === 'GET') {
      const url = new URL(cfg.endpointUrl);
      url.searchParams.set('operationName', cfg.operationName);
      url.searchParams.set('variables', JSON.stringify(variables));
      url.searchParams.set('extensions', JSON.stringify(extensions));
      res = await fetchWithRetry(url, { method: 'GET', headers });
    } else {
      headers['Content-Type'] = 'application/json;charset=UTF-8';
      res = await fetchWithRetry(cfg.endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          variables,
          operationName: cfg.operationName,
          extensions,
        }),
      });
    }

    if (res.status === 401 || res.status === 403) {
      // Clear expired web search config and let caller gracefully fall back to Plan 2
      const updated: SpotifyCredentials = {
        ...account.credentials,
        webSearchConfig: undefined,
        webSearchToken: undefined,
      };
      account.credentials = updated;
      await account.onCredentialsUpdated?.(updated);
      syncEventBus.emit({
        type: 'track_processed',
        message: 'Spotify 网页搜索加速凭证已过期，已自动回退至省配额官方模式',
        timestamp: Date.now(),
      });
      return { ok: false, status: res.status, message: `网页凭证已过期 (HTTP ${res.status})` };
    }

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return {
        ok: false,
        status: res.status,
        message: `Pathfinder 搜索返回 HTTP ${res.status}${body ? `: ${body.slice(0, 140)}` : ''}`,
      };
    }

    const json = (await res.json()) as { errors?: Array<{ message?: string }> };
    const tracks = extractPathfinderTracks(json);

    // If Spotify rotated persistedQuery hash, auto-discover the live hash from open.spotify.com and retry once!
    if (
      tracks.length === 0 &&
      allowHashRefresh &&
      json.errors?.some((e) => /PersistedQueryNotFound/i.test(e.message ?? ''))
    ) {
      const fresh = await fetchLiveSpotifySearchHashes(true);
      const refreshedCfg: SpotifyPathfinderConfig = {
        ...cfg,
        operationName: 'searchTracks',
        sha256Hash: fresh.searchTracks,
        variablesTemplate: { ...DEFAULT_SEARCH_TRACKS_VARIABLES },
      };
      account.credentials = { ...account.credentials, webSearchConfig: refreshedCfg };
      await account.onCredentialsUpdated?.(account.credentials);
      return this.searchWithPathfinder(account, searchTerm, limit, false);
    }

    if (json.errors && json.errors.length > 0 && tracks.length === 0) {
      return {
        ok: false,
        message: `Pathfinder GraphQL 错误: ${json.errors[0]?.message ?? '请重新复制最新的 cURL'}`,
      };
    }

    return { ok: true, tracks };
  }

  async checkWebSearchToken(account: AccountContext<SpotifyCredentials>): Promise<{
    valid: boolean;
    message: string;
  }> {
    if (!account.credentials.webSearchConfig) {
      return {
        valid: false,
        message: '未配置网页搜索加速（当前使用 Deezer/iTunes 免费预匹配 + 官方省配额模式）',
      };
    }
    try {
      const res = await this.searchWithPathfinder(account, 'Jay Chou', 3);
      if (res.ok && res.tracks.length > 0) {
        return {
          valid: true,
          message: `Pathfinder 网页搜索加速校验成功！实测搜到「${res.tracks[0]!.title}」等 ${res.tracks.length} 首（0 Dev Mode 搜歌配额消耗）。`,
        };
      }
      if (res.ok) {
        return {
          valid: false,
          message: 'Pathfinder 请求成功但未解析到曲目，请确认复制的是搜索歌曲触发的 searchDesktop / searchTracks 请求。',
        };
      }
      return { valid: false, message: res.message };
    } catch (err) {
      return {
        valid: false,
        message: `校验网页搜索加速失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async searchByIsrc(
    account: AccountContext<SpotifyCredentials>,
    isrcs: string[],
  ): Promise<Map<string, CanonicalTrack[]>> {
    const map = new Map<string, CanonicalTrack[]>();
    const unique = [...new Set(isrcs.map((s) => s.trim()).filter(Boolean))];
    for (const isrc of unique) {
      const upper = isrc.toUpperCase();
      const cacheKey = `isrc:${account.id}:${account.credentials.market ?? ''}:${upper}`;
      const cached = this.getCachedSearch(cacheKey);
      if (cached) {
        if (cached.length > 0) map.set(upper, cached);
        continue;
      }

      // Plan 1: Try Pathfinder web search with `isrc:xxxx` first (0 Dev Mode search quota!)
      if (account.credentials.webSearchConfig) {
        const pf = await this.searchWithPathfinder(account, `isrc:${isrc}`, 5);
        if (pf.ok && pf.tracks.length > 0) {
          this.setCachedSearch(cacheKey, pf.tracks);
          map.set(upper, pf.tracks);
          continue;
        }
      }

      const params = new URLSearchParams({
        q: `isrc:${isrc}`,
        type: 'track',
        limit: '10',
      });
      if (account.credentials.market) {
        params.set('market', account.credentials.market);
      }

      // Plan 2 fallback: official Dev Mode API with gentler search pacing (bubble RateLimitError cleanly!)
      try {
        const data = await this.request<{ tracks?: { items?: SpotifyRawTrack[] } }>(
          account,
          `/search?${params.toString()}`,
          {},
          2,
          true,
        );
        const mapped = (data.tracks?.items ?? [])
          .map(mapSpotifyTrack)
          .filter((t): t is CanonicalTrack => t !== null);
        this.setCachedSearch(cacheKey, mapped);
        if (mapped.length > 0) {
          map.set(upper, mapped);
        }
      } catch (err) {
        if (err instanceof RateLimitError) throw err;
        // Ignore single ISRC miss
      }
    }
    return map;
  }

  async searchTracks(
    account: AccountContext<SpotifyCredentials>,
    query: SearchQuery,
  ): Promise<CanonicalTrack[]> {
    const q =
      query.rawQuery?.trim() ||
      `${query.title} ${query.artists[0] ?? ''}`.trim();
    const pageSize = Math.min(query.limit ?? 10, 10);
    const cacheKey = `q:${account.id}:${account.credentials.market ?? ''}:${pageSize}:${q.toLowerCase()}`;
    const cached = this.getCachedSearch(cacheKey);
    if (cached) {
      return cached;
    }

    // Plan 1: Try Pathfinder web search first (0 Dev Mode search quota!)
    if (account.credentials.webSearchConfig) {
      const pf = await this.searchWithPathfinder(account, q, pageSize);
      if (pf.ok) {
        this.setCachedSearch(cacheKey, pf.tracks);
        return pf.tracks;
      }
    }

    // Plan 2 fallback: official Dev Mode API with gentler search pacing
    const params = new URLSearchParams({
      q,
      type: 'track',
      limit: String(pageSize),
    });
    if (account.credentials.market) {
      params.set('market', account.credentials.market);
    }
    const data = await this.request<{ tracks?: { items?: SpotifyRawTrack[] } }>(
      account,
      `/search?${params.toString()}`,
      {},
      2,
      true,
    );
    const mapped = (data.tracks?.items ?? [])
      .map(mapSpotifyTrack)
      .filter((t): t is CanonicalTrack => t !== null);
    this.setCachedSearch(cacheKey, mapped);
    return mapped;
  }

  async addTracks(
    account: AccountContext<SpotifyCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const uris = trackIds.map((id) => (id.startsWith('spotify:track:') ? id : `spotify:track:${id}`));

    for (const batch of chunkArray(uris, 100)) {
      try {
        await this.request(account, `/playlists/${encodeURIComponent(playlistId)}/items`, {
          method: 'POST',
          body: JSON.stringify({ uris: batch }),
        });
      } catch (err) {
        if (err instanceof RateLimitError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('HTTP 404')) throw err;
        // Fallback for older endpoint path only when /items returns 404
        await this.request(account, `/playlists/${encodeURIComponent(playlistId)}/tracks`, {
          method: 'POST',
          body: JSON.stringify({ uris: batch }),
        });
      }
    }
    this.playlistCache.delete(`${account.id}:${playlistId}`);
  }

  async removeTracks(
    account: AccountContext<SpotifyCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const uris = trackIds
      .map((id) => id.trim())
      .filter((id) => Boolean(id) && !id.startsWith('spotify:local:'))
      .map((id) => (id.startsWith('spotify:') ? id : `spotify:track:${id}`));
    if (uris.length === 0) return;

    for (const batch of chunkArray(uris, 100)) {
      const items = batch.map((uri) => ({ uri }));
      try {
        await this.request(account, `/playlists/${encodeURIComponent(playlistId)}/items`, {
          method: 'DELETE',
          body: JSON.stringify({ items }),
        });
      } catch (err) {
        if (err instanceof RateLimitError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (!msg.includes('HTTP 404')) throw err;
        await this.request(account, `/playlists/${encodeURIComponent(playlistId)}/tracks`, {
          method: 'DELETE',
          body: JSON.stringify({ tracks: items }),
        });
      }
    }
    this.playlistCache.delete(`${account.id}:${playlistId}`);
  }

  async createPlaylist(
    account: AccountContext<SpotifyCredentials>,
    params: { name: string; description?: string; isPublic?: boolean },
  ): Promise<PlaylistSummary> {
    const payload = {
      name: params.name.trim(),
      description: params.description?.trim() || 'Synced by Tunesync',
      public: Boolean(params.isPublic),
    };

    let created: { id: string; name: string; description?: string; public?: boolean };
    try {
      created = await this.request(account, '/me/playlists', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    } catch (err) {
      if (err instanceof RateLimitError) throw err;
      const msg = err instanceof Error ? err.message : String(err);
      if (!msg.includes('HTTP 404')) throw err;
      let userId = account.credentials.userId;
      if (!userId) {
        const me = await this.request<{ id: string }>(account, '/me');
        userId = me.id;
      }
      if (!userId) throw err;
      created = await this.request(account, `/users/${encodeURIComponent(userId)}/playlists`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
    }

    return {
      id: created.id,
      name: created.name,
      description: created.description,
      trackCount: 0,
      isPublic: created.public,
      editable: true,
    };
  }
}
