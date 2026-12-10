import crypto from 'node:crypto';
import type { CanonicalTrack, DeadTrackReason, PlaylistSummary } from '@tunesync/shared';
import { toSimplifiedChinese } from '../core/classifier/rules.js';
import {
  chunkArray,
  computeTrackListFingerprint,
  fetchWithRetry,
  MinIntervalLimiter,
  RateLimitError,
  type AccountContext,
  type AuthHealth,
  type MusicPlatformAdapter,
  type NetEaseCredentials,
  type SearchQuery,
} from './base.js';
import { syncEventBus } from '../core/events.js';

const NETEASE_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const WEAPI_PRESET_KEY = Buffer.from('0CoJUm6Qyw8W8jud', 'utf8');
const WEAPI_IV = Buffer.from('0102030405060708', 'utf8');
const WEAPI_BASE62 = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const WEAPI_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQDgtQn2JZ34ZC28NWYpAUd98iZ3
7BUrX/aKzmFbt7clFSs6sXqHauqKWqdtLkF2KexO40H1YTX8z2lSgBBOAxLsvakl
V8k4cBFK9snQXE9/DDaFt6Rr7iVZMldczhC0JNgTz+SHXT6CBHuX3e9SdB1Ua44o
ncaTWz7OBGLbCiK45wIDAQAB
-----END PUBLIC KEY-----`;

function aes128CbcBase64(data: Buffer, key: Buffer, iv: Buffer): string {
  const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(data), cipher.final()]);
  return encrypted.toString('base64');
}

export function weapiEncrypt(payload: Record<string, unknown>): {
  params: string;
  encSecKey: string;
} {
  const text = JSON.stringify(payload);
  const randomBytes = crypto.randomBytes(16);
  const secretKey = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) {
    secretKey[i] = WEAPI_BASE62.charCodeAt(randomBytes[i]! % WEAPI_BASE62.length);
  }

  const firstPass = aes128CbcBase64(Buffer.from(text, 'utf8'), WEAPI_PRESET_KEY, WEAPI_IV);
  const params = aes128CbcBase64(Buffer.from(firstPass, 'utf8'), secretKey, WEAPI_IV);

  const reversedKey = Buffer.from(secretKey).reverse();
  const paddedKey = Buffer.concat([Buffer.alloc(128 - reversedKey.length), reversedKey]);
  const encSecKey = crypto
    .publicEncrypt(
      {
        key: WEAPI_PUBLIC_KEY,
        padding: crypto.constants.RSA_NO_PADDING,
      },
      paddedKey,
    )
    .toString('hex');

  return { params, encSecKey };
}

export const NETEASE_DAILY_RECOMMEND_PLAYLIST_ID = 'ephemeral:daily_recommend';

export function extractNetEasePlaylistId(input: string): string {
  const trimmed = input.trim();
  if (trimmed === NETEASE_DAILY_RECOMMEND_PLAYLIST_ID) return trimmed;
  if (/^\d+$/.test(trimmed)) return trimmed;
  const match =
    trimmed.match(/[?&]id=(\d+)/i) ??
    trimmed.match(/playlist\/(\d+)/i) ??
    trimmed.match(/(\d{5,})/);
  return match?.[1] ?? trimmed;
}

function parseCookieField(cookie: string | undefined, key: string): string | undefined {
  if (!cookie) return undefined;
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`(?:^|;\\s*)${escaped}=([^;]+)`);
  const match = cookie.match(regex);
  return match?.[1]?.trim();
}

function normalizeImageUrl(url: string | undefined): string | undefined {
  const trimmed = url?.trim();
  if (!trimmed) return undefined;
  return trimmed.replace(/^http:\/\//i, 'https://');
}

interface NetEaseRawArtist {
  id?: number;
  name?: string;
}

interface NetEaseRawAlbum {
  id?: number;
  name?: string;
  picUrl?: string;
}

export interface NetEaseRawPrivilege {
  id?: number | string;
  st?: number;
  fee?: number;
  pl?: number;
  cs?: boolean;
  flag?: number;
  subp?: number;
}

export interface NetEaseRawSong {
  id?: number | string;
  name?: string;
  alia?: string[];
  tns?: string[];
  ar?: NetEaseRawArtist[];
  artists?: NetEaseRawArtist[];
  al?: NetEaseRawAlbum;
  album?: NetEaseRawAlbum;
  dt?: number;
  duration?: number;
  publishTime?: number;
  noCopyrightRcmd?: unknown;
  fee?: number;
  privilege?: NetEaseRawPrivilege;
}

export function mapNetEaseSong(
  raw: NetEaseRawSong,
  privilege?: NetEaseRawPrivilege,
): CanonicalTrack | null {
  const trackId = String(raw.id ?? '').trim();
  const title = (raw.name ?? '').trim();
  if (!trackId || !title) return null;

  const artists = (raw.ar ?? raw.artists ?? [])
    .map((a) => a.name?.trim())
    .filter((v): v is string => Boolean(v));

  const aliaText = (raw.alia ?? [])
    .map((s) => s.trim())
    .filter(Boolean)
    .join(' / ');
  const tnsList = (raw.tns ?? []).map((s) => s.trim()).filter(Boolean);
  const subtitle = aliaText || tnsList.join(' / ') || undefined;
  const localizedTitles = tnsList.length > 0 ? { zh: tnsList[0]! } : undefined;

  const albumObj = raw.al ?? raw.album;
  const durationVal = typeof raw.dt === 'number' ? raw.dt : raw.duration;
  const durationMs =
    typeof durationVal === 'number' && durationVal > 0 ? Math.round(durationVal) : undefined;
  const releaseDate =
    typeof raw.publishTime === 'number' && raw.publishTime > 0
      ? new Date(raw.publishTime).toISOString().slice(0, 10)
      : undefined;

  const priv = privilege ?? raw.privilege;
  let availability: 'AVAILABLE' | 'UNAVAILABLE' = 'AVAILABLE';
  let unavailableReason: DeadTrackReason | undefined;
  let unavailableDetail: string | undefined;

  // Personal cloud drive songs (cs === true) remain playable even if public catalog has no copyright
  if (priv?.cs !== true) {
    if (raw.noCopyrightRcmd != null) {
      availability = 'UNAVAILABLE';
      unavailableReason = 'COPYRIGHT_REMOVED';
      unavailableDetail = '网易云音乐无版权 (noCopyrightRcmd)';
    } else if (typeof priv?.st === 'number' && priv.st < 0) {
      availability = 'UNAVAILABLE';
      unavailableReason = 'COPYRIGHT_REMOVED';
      unavailableDetail = `网易云音乐歌曲下架或变灰 (st=${priv.st})`;
    } else if (priv?.pl === 0 && (priv.fee ?? raw.fee ?? 0) === 0) {
      availability = 'UNAVAILABLE';
      unavailableReason = 'UNPLAYABLE';
      unavailableDetail = '网易云音乐当前不可播放 (pl=0, fee=0)';
    }
  }

  return {
    platform: 'netease',
    trackId,
    title,
    localizedTitles,
    subtitle,
    artists: artists.length > 0 ? artists : ['Unknown Artist'],
    album: albumObj?.name?.trim() || undefined,
    releaseDate,
    durationMs,
    coverUrl: normalizeImageUrl(albumObj?.picUrl),
    externalUrl: `https://music.163.com/#/song?id=${trackId}`,
    availability,
    ...(unavailableReason ? { unavailableReason } : {}),
    ...(unavailableDetail ? { unavailableDetail } : {}),
  };
}

export class NetEaseAdapter implements MusicPlatformAdapter<NetEaseCredentials> {
  readonly platform = 'netease' as const;
  private readonly limiter = new MinIntervalLimiter(
    process.env.VITEST ? 0 : 600,
    process.env.VITEST ? 0 : 250,
  );
  private readonly searchLimiter = new MinIntervalLimiter(
    process.env.VITEST ? 0 : 1300,
    process.env.VITEST ? 0 : 500,
  );
  private readonly writeLimiter = new MinIntervalLimiter(
    process.env.VITEST ? 0 : 1200,
    process.env.VITEST ? 0 : 400,
  );
  private useWeapiSearchUntil = 0;

  private buildCookieHeader(creds: NetEaseCredentials, forPlainSearch = false): string {
    const userCookie = creds.mode === 'cookie' ? creds.cookie?.trim() : '';
    if (userCookie) {
      if (forPlainSearch && !/(?:^|;\s*)os=/i.test(userCookie)) {
        return `os=pc; appver=2.9.7; ${userCookie}`;
      }
      // Keep the user's raw browser Cookie intact on weapi calls (injecting os=pc onto a Chrome web session triggers code=524 risk control!)
      return userCookie;
    }
    return 'os=pc; appver=2.9.7';
  }

  private buildHeaders(creds: NetEaseCredentials, forPlainSearch = false): Record<string, string> {
    return {
      'User-Agent': NETEASE_USER_AGENT,
      Referer: 'https://music.163.com/',
      Origin: 'https://music.163.com',
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/x-www-form-urlencoded',
      Cookie: this.buildCookieHeader(creds, forPlainSearch),
    };
  }

  private async postWeapi<T>(
    creds: NetEaseCredentials,
    path: string,
    payload: Record<string, unknown>,
    rateLimitAttempt = 0,
  ): Promise<T> {
    await this.limiter.wait();
    const csrf =
      creds.mode === 'cookie' ? (parseCookieField(creds.cookie, '__csrf') ?? '') : '';
    const { params, encSecKey } = weapiEncrypt({
      ...payload,
      csrf_token: csrf,
    });
    const sep = path.includes('?') ? '&' : '?';
    const url = `https://music.163.com${path}${sep}csrf_token=${encodeURIComponent(csrf)}`;
    const body = new URLSearchParams({ params, encSecKey }).toString();

    const res = await fetchWithRetry(url, {
      method: 'POST',
      headers: this.buildHeaders(creds),
      body,
    });

    if (res.status === 429) {
      const retryHeader = Number(res.headers.get('retry-after') ?? '');
      const retryAfter =
        Number.isFinite(retryHeader) && retryHeader > 0
          ? retryHeader
          : Math.min(4 * Math.pow(2, rateLimitAttempt), 20);
      if (rateLimitAttempt < 2 && retryAfter <= 30) {
        if (!process.env.VITEST) {
          syncEventBus.emit({
            type: 'track_processed',
            message: `网易云音乐触发限流 (HTTP 429)，等待 ${retryAfter} 秒后自动重试...`,
            timestamp: Date.now(),
          });
        }
        await new Promise((r) => setTimeout(r, process.env.VITEST ? 20 : retryAfter * 1000));
        return this.postWeapi<T>(creds, path, payload, rateLimitAttempt + 1);
      }
      throw new RateLimitError('netease', retryAfter);
    }
    if (!res.ok) {
      throw new Error(`网易云音乐 API HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  private async resolveAccountInfo(creds: NetEaseCredentials): Promise<{
    userId: string | null;
    nickname: string | null;
    code: number;
  }> {
    const res = await this.postWeapi<{
      code?: number;
      account?: { id?: number | string } | null;
      profile?: { userId?: number | string; nickname?: string } | null;
    }>(creds, '/weapi/nuser/account/get', {});

    const rawId = res.account?.id ?? res.profile?.userId;
    const userId = rawId !== undefined && rawId !== null && String(rawId) !== '0' ? String(rawId) : null;
    const nickname = res.profile?.nickname?.trim() || null;
    return {
      userId,
      nickname,
      code: res.code ?? 0,
    };
  }

  async checkAuthHealth(account: AccountContext<NetEaseCredentials>): Promise<AuthHealth> {
    const creds = account.credentials;
    if (creds.mode === 'public_only') {
      return {
        status: 'ACTIVE',
        message: '公开歌单只读模式已就绪',
        storefront: 'cn',
      };
    }

    if (!creds.cookie?.trim()) {
      return { status: 'EXPIRED', message: '未提供网易云音乐 Cookie' };
    }

    try {
      const info = await this.resolveAccountInfo(creds);
      if (info.code !== 200 || !info.userId) {
        return {
          status: 'EXPIRED',
          message: '网易云音乐 Cookie 无效或已过期，请确认包含完整的 MUSIC_U 字段',
        };
      }

      if (creds.userId !== info.userId) {
        const updated: NetEaseCredentials = { ...creds, userId: info.userId };
        account.credentials = updated;
        await account.onCredentialsUpdated?.(updated);
      }

      return {
        status: 'ACTIVE',
        message: info.nickname
          ? `Cookie 有效（${info.nickname} · UID: ${info.userId}）`
          : `Cookie 有效（UID: ${info.userId}）`,
        storefront: 'cn',
      };
    } catch (err) {
      return {
        status: 'EXPIRED',
        message: `网易云音乐凭证校验失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async listUserPlaylists(account: AccountContext<NetEaseCredentials>): Promise<PlaylistSummary[]> {
    const creds = account.credentials;
    if (creds.mode === 'public_only') {
      return [];
    }

    let uid = creds.userId?.trim() || null;
    if (!uid) {
      const info = await this.resolveAccountInfo(creds);
      if (info.code !== 200 || !info.userId) {
        throw new Error('无法获取网易云音乐用户 UID，请检查 Cookie 是否有效');
      }
      uid = info.userId;
      const updated: NetEaseCredentials = { ...creds, userId: uid };
      account.credentials = updated;
      await account.onCredentialsUpdated?.(updated);
    }

    const res = await this.postWeapi<{
      code?: number;
      playlist?: Array<{
        id?: number | string;
        name?: string;
        description?: string | null;
        trackCount?: number;
        coverImgUrl?: string;
        privacy?: number;
        userId?: number | string;
        creator?: { userId?: number | string; nickname?: string };
      }>;
    }>(creds, '/weapi/user/playlist', {
      uid,
      limit: 100,
      offset: 0,
      includeVideo: true,
    });

    if (res.code && res.code !== 200) {
      throw new Error(`获取网易云音乐歌单列表失败 (code=${res.code})，Cookie 可能已过期`);
    }

    return (res.playlist ?? [])
      .filter((p) => p.id !== undefined && p.id !== null)
      .map((p) => {
        const ownerId = String(p.userId ?? p.creator?.userId ?? '');
        return {
          id: String(p.id),
          name: p.name?.trim() || `歌单 ${p.id}`,
          description: p.description?.trim() || undefined,
          trackCount: typeof p.trackCount === 'number' ? p.trackCount : undefined,
          coverUrl: normalizeImageUrl(p.coverImgUrl),
          isPublic: p.privacy === 0,
          ownerName: p.creator?.nickname?.trim() || undefined,
          editable: ownerId === String(uid),
        };
      });
  }

  private async getDailyRecommendTracks(
    creds: NetEaseCredentials,
  ): Promise<CanonicalTrack[]> {
    if (creds.mode === 'public_only' || !creds.cookie?.trim()) {
      throw new Error('获取网易云音乐「每日推荐」需要有效的登录 Cookie，公开只读模式无法访问');
    }
    const res = await this.postWeapi<{
      code?: number;
      message?: string;
      data?: {
        dailySongs?: NetEaseRawSong[];
      };
      recommend?: NetEaseRawSong[];
    }>(creds, '/weapi/v3/discovery/recommend/songs', {});

    if (res.code && res.code !== 200) {
      throw new Error(
        `拉取网易云「每日推荐」失败 (code=${res.code})${res.message ? `: ${res.message}` : ''}`,
      );
    }

    const rawSongs = res.data?.dailySongs ?? res.recommend ?? [];
    const tracks: CanonicalTrack[] = [];
    for (const raw of rawSongs) {
      const mapped = mapNetEaseSong(raw, raw.privilege);
      if (mapped) tracks.push(mapped);
    }
    return tracks;
  }

  async getPlaylistFingerprint(
    account: AccountContext<NetEaseCredentials>,
    playlistId: string,
  ): Promise<string | null> {
    const pid = extractNetEasePlaylistId(playlistId);
    if (pid === NETEASE_DAILY_RECOMMEND_PLAYLIST_ID) {
      try {
        const tracks = await this.getDailyRecommendTracks(account.credentials);
        if (tracks.length === 0) return null;
        return computeTrackListFingerprint(tracks.map((t) => t.trackId));
      } catch {
        return null;
      }
    }
    const res = await this.postWeapi<{
      code?: number;
      playlist?: {
        trackIds?: Array<{ id?: number | string }>;
        tracks?: NetEaseRawSong[];
        trackUpdateTime?: number;
        updateTime?: number;
      };
    }>(account.credentials, '/weapi/v6/playlist/detail', {
      id: pid,
      n: 100000,
      s: 8,
    });

    if (res.code && res.code !== 200) {
      return null;
    }

    const trackIds = (res.playlist?.trackIds ?? [])
      .map((item) => String(item.id ?? '').trim())
      .filter(Boolean);
    if (trackIds.length > 0) {
      return computeTrackListFingerprint(trackIds);
    }

    const fallbackIds = (res.playlist?.tracks ?? [])
      .map((t) => String(t.id ?? '').trim())
      .filter(Boolean);
    if (fallbackIds.length > 0) {
      return computeTrackListFingerprint(fallbackIds);
    }

    const ts = res.playlist?.trackUpdateTime ?? res.playlist?.updateTime;
    return ts ? String(ts) : null;
  }

  async getPlaylistTracks(
    account: AccountContext<NetEaseCredentials>,
    playlistId: string,
  ): Promise<CanonicalTrack[]> {
    const pid = extractNetEasePlaylistId(playlistId);
    const creds = account.credentials;

    if (pid === NETEASE_DAILY_RECOMMEND_PLAYLIST_ID) {
      return this.getDailyRecommendTracks(creds);
    }

    const detail = await this.postWeapi<{
      code?: number;
      message?: string;
      privileges?: NetEaseRawPrivilege[];
      playlist?: {
        trackIds?: Array<{ id?: number | string }>;
        tracks?: NetEaseRawSong[];
      };
    }>(creds, '/weapi/v6/playlist/detail', {
      id: pid,
      n: 100000,
      s: 8,
    });

    if (detail.code && detail.code !== 200) {
      throw new Error(
        `拉取网易云音乐歌单 ${pid} 失败 (code=${detail.code})${detail.message ? `: ${detail.message}` : ''}`,
      );
    }

    const privilegeMap = new Map<string, NetEaseRawPrivilege>();
    for (const priv of detail.privileges ?? []) {
      const pidKey = String(priv.id ?? '').trim();
      if (pidKey) privilegeMap.set(pidKey, priv);
    }

    const byId = new Map<string, CanonicalTrack>();
    for (const raw of detail.playlist?.tracks ?? []) {
      const rawId = String(raw.id ?? '').trim();
      const mapped = mapNetEaseSong(raw, rawId ? privilegeMap.get(rawId) : undefined);
      if (mapped) byId.set(mapped.trackId, mapped);
    }

    const orderedIds = (detail.playlist?.trackIds ?? [])
      .map((item) => String(item.id ?? '').trim())
      .filter(Boolean);

    if (orderedIds.length === 0) {
      return [...byId.values()];
    }

    const missingIds = [...new Set(orderedIds.filter((id) => !byId.has(id)))];
    for (const batch of chunkArray(missingIds, 400)) {
      const songRes = await this.postWeapi<{
        code?: number;
        songs?: NetEaseRawSong[];
        privileges?: NetEaseRawPrivilege[];
      }>(creds, '/weapi/v3/song/detail', {
        c: JSON.stringify(batch.map((id) => ({ id: /^\d+$/.test(id) ? Number(id) : id }))),
      });
      if (songRes.code && songRes.code !== 200) {
        throw new Error(`批量拉取网易云歌曲详情失败 (code=${songRes.code})`);
      }
      for (const priv of songRes.privileges ?? []) {
        const pidKey = String(priv.id ?? '').trim();
        if (pidKey) privilegeMap.set(pidKey, priv);
      }
      for (const raw of songRes.songs ?? []) {
        const rawId = String(raw.id ?? '').trim();
        const mapped = mapNetEaseSong(raw, rawId ? privilegeMap.get(rawId) : undefined);
        if (mapped) byId.set(mapped.trackId, mapped);
      }
    }

    const orderedTracks: CanonicalTrack[] = [];
    for (const id of orderedIds) {
      const track = byId.get(id);
      if (track) orderedTracks.push(track);
    }
    return orderedTracks;
  }

  async searchByIsrc(
    _account: AccountContext<NetEaseCredentials>,
    _isrcs: string[],
  ): Promise<Map<string, CanonicalTrack[]>> {
    // NetEase Cloud Music search API does not support ISRC lookup
    return new Map();
  }

  async searchTracks(
    account: AccountContext<NetEaseCredentials>,
    query: SearchQuery,
  ): Promise<CanonicalTrack[]> {
    const rawKeyword =
      query.rawQuery?.trim() || `${query.title} ${query.artists.slice(0, 2).join(' ')}`.trim();
    const keyword = toSimplifiedChinese(rawKeyword);
    if (!keyword) return [];

    const limit = Math.min(query.limit ?? 10, 30);
    const isRateLimitCode = (code?: number): boolean =>
      code === 405 || code === -460 || code === 429 || code === 50000005;

    const tryPlainSearch = async (url: string): Promise<{
      ok: boolean;
      rateLimited: boolean;
      code?: number;
      tracks: CanonicalTrack[];
    }> => {
      await this.searchLimiter.wait();
      const body = new URLSearchParams({
        s: keyword,
        type: '1',
        limit: String(limit),
        offset: '0',
        total: 'true',
      }).toString();

      const res = await fetchWithRetry(url, {
        method: 'POST',
        headers: this.buildHeaders(account.credentials, true),
        body,
      });

      if (res.status === 429) {
        return { ok: false, rateLimited: true, code: 429, tracks: [] };
      }
      if (!res.ok) {
        throw new Error(`网易云音乐搜索接口 HTTP ${res.status}`);
      }

      const json = (await res.json()) as {
        code?: number;
        result?: {
          songs?: NetEaseRawSong[];
        };
      };
      if (isRateLimitCode(json.code)) {
        return { ok: false, rateLimited: true, code: json.code, tracks: [] };
      }
      if (json.code && json.code !== 200) {
        throw new Error(`网易云音乐搜索返回错误码 ${json.code}`);
      }

      return {
        ok: true,
        rateLimited: false,
        tracks: (json.result?.songs ?? [])
          .map((raw) => mapNetEaseSong(raw))
          .filter((t): t is CanonicalTrack => t !== null),
      };
    };

    const tryWeapiSearch = async (): Promise<{
      ok: boolean;
      rateLimited: boolean;
      code?: number;
      tracks: CanonicalTrack[];
    }> => {
      await this.searchLimiter.wait();
      const json = await this.postWeapi<{
        code?: number;
        result?: { songs?: NetEaseRawSong[] };
      }>(account.credentials, '/weapi/cloudsearch/get/web', {
        s: keyword,
        type: 1,
        limit,
        offset: 0,
        total: true,
      });
      if (isRateLimitCode(json.code)) {
        return { ok: false, rateLimited: true, code: json.code, tracks: [] };
      }
      if (json.code && json.code !== 200) {
        throw new Error(`网易云音乐搜索返回错误码 ${json.code}`);
      }
      return {
        ok: true,
        rateLimited: false,
        tracks: (json.result?.songs ?? [])
          .map((raw) => mapNetEaseSong(raw))
          .filter((t): t is CanonicalTrack => t !== null),
      };
    };

    const hasUserCookie =
      account.credentials.mode === 'cookie' && Boolean(account.credentials.cookie?.trim());

    // If plain search recently hit 405 and user has a cookie, try weapi search first during cooldown
    if (hasUserCookie && Date.now() < this.useWeapiSearchUntil) {
      const weapiFirst = await tryWeapiSearch();
      if (weapiFirst.ok) return weapiFirst.tracks;
    }

    const primary = await tryPlainSearch('https://music.163.com/api/cloudsearch/pc');
    if (primary.ok) return primary.tracks;

    if (primary.rateLimited) {
      // Fallback 1: alternate NetEase gateway host
      const alt = await tryPlainSearch('https://interface.music.163.com/api/search/get/web');
      if (alt.ok) return alt.tracks;

      // Fallback 2: encrypted weapi search (when logged in with MUSIC_U cookie)
      if (hasUserCookie) {
        const weapiRes = await tryWeapiSearch();
        if (weapiRes.ok) {
          this.useWeapiSearchUntil = Date.now() + 90_000;
          return weapiRes.tracks;
        }
      }

      throw new RateLimitError(
        'netease',
        60,
        `网易云音乐搜索触发频率限制 (code=${primary.code ?? 405})，请稍候约 60 秒后继续`,
      );
    }

    return [];
  }

  async addTracks(
    account: AccountContext<NetEaseCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    const creds = account.credentials;
    if (creds.mode !== 'cookie' || !creds.cookie?.trim()) {
      throw new Error('向网易云音乐写入歌单需要登录 Cookie，当前账号为仅公开只读模式');
    }
    const cleanIds = trackIds.map((id) => id.trim()).filter(Boolean);
    if (cleanIds.length === 0) return;

    const pid = extractNetEasePlaylistId(playlistId);
    const sendBatch = async (ids: string[]) => {
      await this.writeLimiter.wait();
      const res = await this.postWeapi<{
        status?: number;
        code?: number;
        message?: string;
        body?: { code?: number; message?: string };
      }>(creds, '/weapi/playlist/manipulate/tracks', {
        op: 'add',
        pid,
        trackIds: JSON.stringify(ids),
        imme: 'true',
      });
      const code = res.body?.code ?? res.code ?? res.status ?? 0;
      const msg = res.body?.message || res.message || '请检查网易云音乐 Cookie 是否过期及歌单权限';
      return { code, msg };
    };

    for (const batch of chunkArray(cleanIds, 10)) {
      const { code, msg } = await sendBatch(batch);
      // 502 means track(s) already exist in the playlist
      if (code === 200 || code === 502) continue;

      if (code === -460 || code === 405) {
        throw new RateLimitError(
          'netease',
          60,
          `网易云音乐写入触发频率/风控限制 (code=${code}: ${msg})，请稍候约 60 秒后继续`,
        );
      }

      // On code=524 ("当前环境异常，已取消喜欢") during a multi-track batch, retry tracks one-by-one
      // with gentler pacing because NetEase Favorites (specialType=5) restricts bulk multi-track likes.
      if (code === 524 && batch.length > 1) {
        for (const singleId of batch) {
          const single = await sendBatch([singleId]);
          if (single.code === 200 || single.code === 502) continue;
          if (single.code === -460 || single.code === 405) {
            throw new RateLimitError(
              'netease',
              60,
              `网易云音乐写入触发频率/风控限制 (code=${single.code}: ${single.msg})，请稍候约 60 秒后继续`,
            );
          }
          throw new Error(
            `网易云音乐写入歌单被风控拦截 (code=${single.code}: ${single.msg})，建议稍后再试或新建普通歌单同步`,
          );
        }
        continue;
      }

      throw new Error(
        code === 524
          ? `网易云音乐写入歌单被风控拦截 (code=524: ${msg})，建议稍后再试或新建普通歌单同步`
          : `网易云音乐写入歌单失败 (code=${code}): ${msg}`,
      );
    }
  }

  async removeTracks(
    account: AccountContext<NetEaseCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    const creds = account.credentials;
    if (creds.mode !== 'cookie' || !creds.cookie?.trim()) {
      throw new Error('从网易云音乐移除曲目需要登录 Cookie，当前账号为仅公开只读模式');
    }
    const cleanIds = trackIds.map((id) => id.trim()).filter(Boolean);
    if (cleanIds.length === 0) return;

    const pid = extractNetEasePlaylistId(playlistId);
    for (const batch of chunkArray(cleanIds, 10)) {
      await this.writeLimiter.wait();
      const res = await this.postWeapi<{
        status?: number;
        code?: number;
        message?: string;
        body?: { code?: number; message?: string };
      }>(creds, '/weapi/playlist/manipulate/tracks', {
        op: 'del',
        pid,
        trackIds: JSON.stringify(batch),
        imme: 'true',
      });

      const code = res.body?.code ?? res.code ?? res.status ?? 0;
      if (code === -460 || code === 405) {
        throw new RateLimitError('netease', 60, `网易云音乐移除曲目触发频率限制 (code=${code})`);
      }
      if (code !== 200) {
        const msg = res.body?.message || res.message || '请检查网易云音乐 Cookie 是否过期及歌单权限';
        throw new Error(`网易云音乐移除歌单曲目失败 (code=${code}): ${msg}`);
      }
    }
  }

  async createPlaylist(
    account: AccountContext<NetEaseCredentials>,
    params: { name: string; description?: string; isPublic?: boolean },
  ): Promise<PlaylistSummary> {
    const creds = account.credentials;
    if (creds.mode !== 'cookie' || !creds.cookie?.trim()) {
      throw new Error('创建网易云音乐歌单需要登录 Cookie，当前账号为仅公开只读模式');
    }

    const res = await this.postWeapi<{
      code?: number;
      id?: number | string;
      message?: string;
      playlist?: {
        id?: number | string;
        name?: string;
        coverImgUrl?: string;
        privacy?: number;
      };
    }>(creds, '/weapi/playlist/create', {
      name: params.name.trim(),
      privacy: params.isPublic ? 0 : 10,
      type: 'NORMAL',
    });

    const id = String(res.id ?? res.playlist?.id ?? '').trim();
    if ((res.code && res.code !== 200) || !id) {
      throw new Error(
        `网易云音乐创建歌单失败 (code=${res.code ?? 0}): ${res.message ?? '请检查 Cookie 是否有效'}`,
      );
    }

    return {
      id,
      name: res.playlist?.name?.trim() || params.name.trim(),
      description: params.description,
      trackCount: 0,
      coverUrl: normalizeImageUrl(res.playlist?.coverImgUrl),
      isPublic: Boolean(params.isPublic),
      editable: true,
    };
  }
}
