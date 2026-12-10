import { eq } from 'drizzle-orm';
import type {
  ParsedTransferTrack,
  Platform,
  ScrobbleArtistItemDto,
  ScrobbleOverviewDto,
  ScrobbleProvider,
  ScrobbleRange,
  ScrobbleRecentTrackDto,
  ScrobbleSettingsDto,
  ScrobbleSettingsUpdateInput,
  ScrobbleSyncPlaylistInput,
  ScrobbleSyncPlaylistResultDto,
  ScrobbleSyncTrackItemDto,
  ScrobbleTrackItemDto,
} from '@tunesync/shared';
import {
  appSettings,
  decryptJson,
  encryptJson,
  platformAccounts,
  type DbContext,
} from '../db/index.js';
import type { AdapterRegistry } from '../adapters/index.js';
import { fetchWithRetry } from '../adapters/base.js';
import { buildLibraryIndex } from './library.js';
import type { PlaylistTransferService } from './playlist-transfer.js';
import type { SyncService } from './sync-engine.js';

export const SCROBBLE_SETTINGS_KEY = 'scrobble_settings';
const SCROBBLE_USER_AGENT = 'Tunesync/1.0 (+https://github.com/listill/Tunesync)';

export interface StoredScrobbleSettings {
  provider: ScrobbleProvider;
  lastfmUsername: string;
  lastfmApiKey: string;
  listenbrainzUsername: string;
  listenbrainzToken: string;
}

export class ScrobbleError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 401 | 403 | 404 | 502 = 400,
  ) {
    super(message);
    this.name = 'ScrobbleError';
  }
}

const DEFAULT_SCROBBLE_SETTINGS: StoredScrobbleSettings = {
  provider: 'disabled',
  lastfmUsername: '',
  lastfmApiKey: '',
  listenbrainzUsername: '',
  listenbrainzToken: '',
};

function getLastFmApiBase(): string {
  return (process.env.LASTFM_API_BASE?.trim() || 'https://ws.audioscrobbler.com/2.0').replace(
    /\/+$/,
    '',
  );
}

function getListenBrainzApiBase(): string {
  return (process.env.LISTENBRAINZ_API_BASE?.trim() || 'https://api.listenbrainz.org/1').replace(
    /\/+$/,
    '',
  );
}

export function getScrobbleSettingsRaw(ctx: DbContext): StoredScrobbleSettings {
  const row = ctx.db
    .select()
    .from(appSettings)
    .where(eq(appSettings.key, SCROBBLE_SETTINGS_KEY))
    .get();
  if (!row) return { ...DEFAULT_SCROBBLE_SETTINGS };
  try {
    const parsed = decryptJson<Partial<StoredScrobbleSettings>>(row.valueEncrypted, ctx.dataDir);
    const provider: ScrobbleProvider =
      parsed.provider === 'lastfm' || parsed.provider === 'listenbrainz'
        ? parsed.provider
        : 'disabled';
    return {
      provider,
      lastfmUsername: String(parsed.lastfmUsername ?? '').trim(),
      lastfmApiKey: String(parsed.lastfmApiKey ?? '').trim(),
      listenbrainzUsername: String(parsed.listenbrainzUsername ?? '').trim(),
      listenbrainzToken: String(parsed.listenbrainzToken ?? '').trim(),
    };
  } catch {
    return { ...DEFAULT_SCROBBLE_SETTINGS };
  }
}

export function isScrobbleConfigured(raw: StoredScrobbleSettings): boolean {
  if (raw.provider === 'lastfm') {
    return Boolean(raw.lastfmUsername && raw.lastfmApiKey);
  }
  if (raw.provider === 'listenbrainz') {
    return Boolean(raw.listenbrainzUsername);
  }
  return false;
}

export function getScrobbleSettingsDto(ctx: DbContext): ScrobbleSettingsDto {
  const raw = getScrobbleSettingsRaw(ctx);
  return {
    provider: raw.provider,
    lastfmUsername: raw.lastfmUsername,
    hasLastfmApiKey: Boolean(raw.lastfmApiKey),
    listenbrainzUsername: raw.listenbrainzUsername,
    hasListenbrainzToken: Boolean(raw.listenbrainzToken),
    configured: isScrobbleConfigured(raw),
  };
}

export function saveScrobbleSettingsRaw(ctx: DbContext, settings: StoredScrobbleSettings): void {
  const encrypted = encryptJson(settings, ctx.dataDir);
  const now = Date.now();
  const existing = ctx.db
    .select({ key: appSettings.key })
    .from(appSettings)
    .where(eq(appSettings.key, SCROBBLE_SETTINGS_KEY))
    .get();
  if (existing) {
    ctx.db
      .update(appSettings)
      .set({ valueEncrypted: encrypted, updatedAt: now })
      .where(eq(appSettings.key, SCROBBLE_SETTINGS_KEY))
      .run();
  } else {
    ctx.db
      .insert(appSettings)
      .values({ key: SCROBBLE_SETTINGS_KEY, valueEncrypted: encrypted, updatedAt: now })
      .run();
  }
}

export function updateScrobbleSettings(
  ctx: DbContext,
  input: ScrobbleSettingsUpdateInput,
): ScrobbleSettingsDto {
  const current = getScrobbleSettingsRaw(ctx);
  const next: StoredScrobbleSettings = {
    provider: input.provider,
    lastfmUsername:
      input.lastfmUsername !== undefined ? input.lastfmUsername.trim() : current.lastfmUsername,
    lastfmApiKey: input.clearLastfmApiKey
      ? ''
      : input.lastfmApiKey !== undefined && input.lastfmApiKey.trim() !== ''
        ? input.lastfmApiKey.trim()
        : current.lastfmApiKey,
    listenbrainzUsername:
      input.listenbrainzUsername !== undefined
        ? input.listenbrainzUsername.trim()
        : current.listenbrainzUsername,
    listenbrainzToken: input.clearListenbrainzToken
      ? ''
      : input.listenbrainzToken !== undefined && input.listenbrainzToken.trim() !== ''
        ? input.listenbrainzToken.trim()
        : current.listenbrainzToken,
  };
  saveScrobbleSettingsRaw(ctx, next);
  return getScrobbleSettingsDto(ctx);
}

function normalizeMatchKey(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\(\[（【][^\)\]）】]*[\)\]）】]/g, '')
    .replace(/[\s\p{P}]+/gu, '')
    .trim();
}

function asArray<T>(value: T | T[] | undefined | null): T[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function mapRangeToListenBrainz(range: ScrobbleRange): string {
  switch (range) {
    case '7day':
      return 'week';
    case '1month':
      return 'month';
    case '3month':
      return 'quarter';
    case '6month':
      return 'half_yearly';
    case '12month':
      return 'year';
    case 'overall':
    default:
      return 'all_time';
  }
}

interface RawScrobbleFetchResult {
  provider: 'lastfm' | 'listenbrainz';
  username: string;
  profileUrl: string;
  totalScrobbles: number;
  topTracks: Array<{
    rank: number;
    title: string;
    artist: string;
    album?: string;
    playcount: number;
    mbid?: string;
    externalUrl?: string;
  }>;
  topArtists: Array<{
    rank: number;
    name: string;
    playcount: number;
    externalUrl?: string;
  }>;
  recentTracks: ScrobbleRecentTrackDto[];
  activitySeries: Array<{ label: string; count: number }>;
}

async function fetchLastFmJson<T>(
  method: string,
  params: Record<string, string>,
  apiKey: string,
): Promise<T> {
  const qs = new URLSearchParams({
    method,
    api_key: apiKey,
    format: 'json',
    ...params,
  });
  const url = `${getLastFmApiBase()}?${qs.toString()}`;
  const res = await fetchWithRetry(url, {
    headers: {
      'User-Agent': SCROBBLE_USER_AGENT,
      Accept: 'application/json',
    },
  });
  const text = await res.text();
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new ScrobbleError(`Last.fm 返回非 JSON 响应 (HTTP ${res.status})`, 502);
  }
  if (!res.ok || typeof json.error === 'number') {
    const code = typeof json.error === 'number' ? json.error : res.status;
    const msg = typeof json.message === 'string' ? json.message : `HTTP ${res.status}`;
    if (code === 10 || code === 26 || res.status === 401 || res.status === 403) {
      throw new ScrobbleError(`Last.fm API Key 无效：${msg}`, 401);
    }
    if (code === 6 || res.status === 404) {
      throw new ScrobbleError(`Last.fm 用户名不存在：${msg}`, 404);
    }
    throw new ScrobbleError(`Last.fm 请求失败 (${code})：${msg}`, 502);
  }
  return json as T;
}

async function fetchLastFmOverview(
  username: string,
  apiKey: string,
  range: ScrobbleRange,
  limit: number,
): Promise<RawScrobbleFetchResult> {
  const [infoRes, topTracksRes, topArtistsRes, recentRes] = await Promise.all([
    fetchLastFmJson<{
      user?: { name?: string; url?: string; playcount?: string | number };
    }>('user.getinfo', { user: username }, apiKey),
    fetchLastFmJson<{
      toptracks?: {
        track?:
          | Array<{
              name?: string;
              playcount?: string | number;
              mbid?: string;
              url?: string;
              artist?: { name?: string } | string;
            }>
          | {
              name?: string;
              playcount?: string | number;
              mbid?: string;
              url?: string;
              artist?: { name?: string } | string;
            };
      };
    }>('user.gettoptracks', { user: username, period: range, limit: String(limit) }, apiKey),
    fetchLastFmJson<{
      topartists?: {
        artist?:
          | Array<{ name?: string; playcount?: string | number; url?: string }>
          | { name?: string; playcount?: string | number; url?: string };
      };
    }>('user.gettopartists', { user: username, period: range, limit: '20' }, apiKey),
    fetchLastFmJson<{
      recenttracks?: {
        track?:
          | Array<{
              name?: string;
              artist?: { '#text'?: string; name?: string } | string;
              album?: { '#text'?: string } | string;
              date?: { uts?: string | number };
              '@attr'?: { nowplaying?: string };
            }>
          | {
              name?: string;
              artist?: { '#text'?: string; name?: string } | string;
              album?: { '#text'?: string } | string;
              date?: { uts?: string | number };
              '@attr'?: { nowplaying?: string };
            };
      };
    }>('user.getrecenttracks', { user: username, limit: '40' }, apiKey),
  ]);

  const rawTopTracks = asArray(topTracksRes.toptracks?.track);
  const topTracks = rawTopTracks
    .map((t, idx) => {
      const title = (t.name ?? '').trim();
      const artist =
        typeof t.artist === 'string' ? t.artist.trim() : (t.artist?.name ?? '').trim();
      if (!title || !artist) return null;
      return {
        rank: idx + 1,
        title,
        artist,
        playcount: Math.max(0, Number(t.playcount ?? 0) || 0),
        ...(t.mbid ? { mbid: t.mbid.trim() } : {}),
        ...(t.url ? { externalUrl: t.url.trim() } : {}),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const rawTopArtists = asArray(topArtistsRes.topartists?.artist);
  const topArtists = rawTopArtists
    .map((a, idx) => {
      const name = (a.name ?? '').trim();
      if (!name) return null;
      return {
        rank: idx + 1,
        name,
        playcount: Math.max(0, Number(a.playcount ?? 0) || 0),
        ...(a.url ? { externalUrl: a.url.trim() } : {}),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const rawRecent = asArray(recentRes.recenttracks?.track);
  const recentTracks: ScrobbleRecentTrackDto[] = [];
  const dayCounts = new Map<string, number>();

  for (const r of rawRecent) {
    const title = (r.name ?? '').trim();
    const artist =
      typeof r.artist === 'string'
        ? r.artist.trim()
        : (r.artist?.['#text'] ?? r.artist?.name ?? '').trim();
    const album =
      typeof r.album === 'string' ? r.album.trim() : (r.album?.['#text'] ?? '').trim();
    if (!title || !artist) continue;
    const nowPlaying = r['@attr']?.nowplaying === 'true';
    const uts = r.date?.uts ? Number(r.date.uts) : NaN;
    const playedAt = Number.isFinite(uts) && uts > 0 ? uts * 1000 : null;
    if (recentTracks.length < 20) {
      recentTracks.push({
        title,
        artist,
        ...(album ? { album } : {}),
        playedAt,
        ...(nowPlaying ? { nowPlaying: true } : {}),
      });
    }
    if (playedAt) {
      const d = new Date(playedAt);
      const label = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      dayCounts.set(label, (dayCounts.get(label) ?? 0) + 1);
    }
  }

  const activitySeries = Array.from(dayCounts.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([label, count]) => ({ label, count }));

  return {
    provider: 'lastfm',
    username: infoRes.user?.name?.trim() || username,
    profileUrl:
      infoRes.user?.url?.trim() || `https://www.last.fm/user/${encodeURIComponent(username)}`,
    totalScrobbles: Math.max(0, Number(infoRes.user?.playcount ?? 0) || 0),
    topTracks,
    topArtists,
    recentTracks,
    activitySeries,
  };
}

async function fetchListenBrainzJson<T>(
  path: string,
  token: string,
  allowNoContent = false,
): Promise<T | null> {
  const headers: Record<string, string> = {
    'User-Agent': SCROBBLE_USER_AGENT,
    Accept: 'application/json',
  };
  if (token) {
    headers.Authorization = `Token ${token}`;
  }
  const res = await fetchWithRetry(`${getListenBrainzApiBase()}${path}`, { headers });
  if (allowNoContent && res.status === 204) {
    return null;
  }
  if (res.status === 404) {
    throw new ScrobbleError('ListenBrainz 用户名不存在或暂无公开记录', 404);
  }
  if (res.status === 401 || res.status === 403) {
    throw new ScrobbleError('ListenBrainz Token 无效或无权限访问', 401);
  }
  if (!res.ok) {
    throw new ScrobbleError(`ListenBrainz 请求失败 (HTTP ${res.status})`, 502);
  }
  const text = await res.text();
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ScrobbleError(`ListenBrainz 返回非 JSON 响应 (HTTP ${res.status})`, 502);
  }
}

async function fetchListenBrainzOverview(
  username: string,
  token: string,
  range: ScrobbleRange,
  limit: number,
): Promise<RawScrobbleFetchResult> {
  const encodedUser = encodeURIComponent(username);
  const lbRange = mapRangeToListenBrainz(range);

  const [countRes, recordingsRes, artistsRes, activityRes, listensRes] = await Promise.all([
    fetchListenBrainzJson<{ payload?: { count?: number } }>(
      `/user/${encodedUser}/listen-count`,
      token,
      true,
    ),
    fetchListenBrainzJson<{
      payload?: {
        recordings?: Array<{
          track_name?: string;
          artist_name?: string;
          release_name?: string;
          listen_count?: number;
          recording_mbid?: string;
        }>;
      };
    }>(`/stats/user/${encodedUser}/recordings?range=${lbRange}&count=${limit}`, token, true),
    fetchListenBrainzJson<{
      payload?: {
        artists?: Array<{
          artist_name?: string;
          listen_count?: number;
          artist_mbid?: string;
        }>;
      };
    }>(`/stats/user/${encodedUser}/artists?range=${lbRange}&count=20`, token, true),
    fetchListenBrainzJson<{
      payload?: {
        listening_activity?: Array<{
          time_range?: string;
          listen_count?: number;
        }>;
      };
    }>(`/stats/user/${encodedUser}/listening-activity?range=${lbRange}`, token, true),
    fetchListenBrainzJson<{
      payload?: {
        listens?: Array<{
          listened_at?: number;
          track_metadata?: {
            track_name?: string;
            artist_name?: string;
            release_name?: string;
          };
        }>;
      };
    }>(`/user/${encodedUser}/listens?count=20`, token, true),
  ]);

  const topTracks = (recordingsRes?.payload?.recordings ?? [])
    .map((rec, idx) => {
      const title = (rec.track_name ?? '').trim();
      const artist = (rec.artist_name ?? '').trim();
      if (!title || !artist) return null;
      return {
        rank: idx + 1,
        title,
        artist,
        ...(rec.release_name?.trim() ? { album: rec.release_name.trim() } : {}),
        playcount: Math.max(0, Number(rec.listen_count ?? 0) || 0),
        ...(rec.recording_mbid ? { mbid: rec.recording_mbid.trim() } : {}),
        ...(rec.recording_mbid
          ? { externalUrl: `https://musicbrainz.org/recording/${rec.recording_mbid.trim()}` }
          : {}),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const topArtists = (artistsRes?.payload?.artists ?? [])
    .map((art, idx) => {
      const name = (art.artist_name ?? '').trim();
      if (!name) return null;
      return {
        rank: idx + 1,
        name,
        playcount: Math.max(0, Number(art.listen_count ?? 0) || 0),
        ...(art.artist_mbid
          ? { externalUrl: `https://musicbrainz.org/artist/${art.artist_mbid.trim()}` }
          : {}),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const recentTracks: ScrobbleRecentTrackDto[] = (listensRes?.payload?.listens ?? [])
    .map((item) => {
      const title = (item.track_metadata?.track_name ?? '').trim();
      const artist = (item.track_metadata?.artist_name ?? '').trim();
      const album = (item.track_metadata?.release_name ?? '').trim();
      if (!title || !artist) return null;
      const playedAt =
        typeof item.listened_at === 'number' && item.listened_at > 0
          ? item.listened_at * 1000
          : null;
      return {
        title,
        artist,
        ...(album ? { album } : {}),
        playedAt,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  const activitySeries = (activityRes?.payload?.listening_activity ?? [])
    .map((pt) => ({
      label: (pt.time_range ?? '').trim(),
      count: Math.max(0, Number(pt.listen_count ?? 0) || 0),
    }))
    .filter((pt) => pt.label.length > 0);

  return {
    provider: 'listenbrainz',
    username,
    profileUrl: `https://listenbrainz.org/user/${encodedUser}/`,
    totalScrobbles: Math.max(0, Number(countRes?.payload?.count ?? 0) || 0),
    topTracks,
    topArtists,
    recentTracks,
    activitySeries,
  };
}

export async function getScrobbleOverview(
  ctx: DbContext,
  options: { range?: ScrobbleRange; limit?: number } = {},
): Promise<ScrobbleOverviewDto> {
  const range: ScrobbleRange = options.range ?? '1month';
  const limit = Math.max(5, Math.min(100, options.limit ?? 30));
  const settings = getScrobbleSettingsRaw(ctx);

  if (!isScrobbleConfigured(settings)) {
    return {
      configured: false,
      provider: settings.provider,
      username: '',
      profileUrl: null,
      range,
      totalScrobbles: 0,
      topTracks: [],
      topArtists: [],
      recentTracks: [],
      activitySeries: [],
      libraryOverlap: {
        topTracksInLibrary: 0,
        topTracksMissing: 0,
        overlapRate: 0,
      },
      fetchedAt: Date.now(),
    };
  }

  const raw =
    settings.provider === 'lastfm'
      ? await fetchLastFmOverview(settings.lastfmUsername, settings.lastfmApiKey, range, limit)
      : await fetchListenBrainzOverview(
          settings.listenbrainzUsername,
          settings.listenbrainzToken,
          range,
          limit,
        );

  // Cross-reference against local library cache
  const libIndex = buildLibraryIndex(ctx);
  const libraryByTrackPair = new Map<string, Set<Platform>>();
  const libraryArtistTrackCount = new Map<string, number>();

  for (const entry of libIndex.entries) {
    const titleKey = normalizeMatchKey(entry.dto.title);
    for (const artist of entry.dto.artists) {
      const artistKey = normalizeMatchKey(artist);
      if (!artistKey) continue;
      libraryArtistTrackCount.set(artistKey, (libraryArtistTrackCount.get(artistKey) ?? 0) + 1);
      if (titleKey) {
        const pairKey = `${titleKey}::${artistKey}`;
        let set = libraryByTrackPair.get(pairKey);
        if (!set) {
          set = new Set<Platform>();
          libraryByTrackPair.set(pairKey, set);
        }
        for (const p of entry.platforms) {
          set.add(p);
        }
      }
    }
  }

  let topTracksInLibrary = 0;
  const enrichedTopTracks: ScrobbleTrackItemDto[] = raw.topTracks.map((t) => {
    const pairKey = `${normalizeMatchKey(t.title)}::${normalizeMatchKey(t.artist)}`;
    const platforms = libraryByTrackPair.get(pairKey);
    const inLibrary = Boolean(platforms && platforms.size > 0);
    if (inLibrary) topTracksInLibrary += 1;
    return {
      ...t,
      inLibrary,
      libraryPlatforms: platforms ? Array.from(platforms) : [],
    };
  });

  const enrichedTopArtists: ScrobbleArtistItemDto[] = raw.topArtists.map((a) => ({
    ...a,
    inLibraryTrackCount: libraryArtistTrackCount.get(normalizeMatchKey(a.name)) ?? 0,
  }));

  const totalTop = enrichedTopTracks.length;
  const topTracksMissing = Math.max(0, totalTop - topTracksInLibrary);
  const overlapRate = totalTop > 0 ? Math.round((topTracksInLibrary / totalTop) * 1000) / 10 : 0;

  return {
    configured: true,
    provider: raw.provider,
    username: raw.username,
    profileUrl: raw.profileUrl,
    range,
    totalScrobbles: raw.totalScrobbles,
    topTracks: enrichedTopTracks,
    topArtists: enrichedTopArtists,
    recentTracks: raw.recentTracks,
    activitySeries: raw.activitySeries,
    libraryOverlap: {
      topTracksInLibrary,
      topTracksMissing,
      overlapRate,
    },
    fetchedAt: Date.now(),
  };
}

export async function testScrobbleConnection(
  input: ScrobbleSettingsUpdateInput,
  ctx: DbContext,
): Promise<{ ok: boolean; provider: ScrobbleProvider; username: string; totalScrobbles: number; message: string }> {
  const current = getScrobbleSettingsRaw(ctx);
  if (input.provider === 'disabled') {
    return {
      ok: true,
      provider: 'disabled',
      username: '',
      totalScrobbles: 0,
      message: '已关闭听歌记录联动',
    };
  }
  if (input.provider === 'lastfm') {
    const username = (input.lastfmUsername ?? current.lastfmUsername).trim();
    const apiKey = (input.lastfmApiKey?.trim() || current.lastfmApiKey).trim();
    if (!username || !apiKey) {
      throw new ScrobbleError('请填写 Last.fm 用户名与 API Key', 400);
    }
    const res = await fetchLastFmOverview(username, apiKey, '1month', 5);
    return {
      ok: true,
      provider: 'lastfm',
      username: res.username,
      totalScrobbles: res.totalScrobbles,
      message: `Last.fm 连接成功：${res.username}（累计 ${res.totalScrobbles.toLocaleString()} 次播放记录）`,
    };
  }
  const username = (input.listenbrainzUsername ?? current.listenbrainzUsername).trim();
  const token = input.clearListenbrainzToken
    ? ''
    : (input.listenbrainzToken?.trim() || current.listenbrainzToken).trim();
  if (!username) {
    throw new ScrobbleError('请填写 ListenBrainz 用户名', 400);
  }
  const res = await fetchListenBrainzOverview(username, token, '1month', 5);
  return {
    ok: true,
    provider: 'listenbrainz',
    username: res.username,
    totalScrobbles: res.totalScrobbles,
    message: `ListenBrainz 连接成功：${res.username}（累计 ${res.totalScrobbles.toLocaleString()} 次播放记录）`,
  };
}

export async function syncScrobblePlaylist(
  ctx: DbContext,
  adapters: AdapterRegistry,
  syncService: SyncService,
  transferService: PlaylistTransferService,
  input: ScrobbleSyncPlaylistInput,
): Promise<ScrobbleSyncPlaylistResultDto> {
  const range: ScrobbleRange = input.range ?? '1month';
  const limit = Math.max(5, Math.min(100, input.limit ?? 30));
  const dryRun = Boolean(input.dryRun);

  const overview = await getScrobbleOverview(ctx, { range, limit });
  if (!overview.configured || overview.provider === 'disabled') {
    throw new ScrobbleError('请先配置并启用 Last.fm 或 ListenBrainz 听歌记录账号', 400);
  }
  if (overview.topTracks.length === 0) {
    throw new ScrobbleError('该时间范围内暂无可用的听歌排行记录', 404);
  }

  const targetRow = ctx.db
    .select()
    .from(platformAccounts)
    .where(eq(platformAccounts.id, input.targetAccountId))
    .get();
  if (!targetRow) {
    throw new ScrobbleError('目标平台账号不存在', 404);
  }
  if (targetRow.authMode === 'public_only') {
    throw new ScrobbleError('公开只读模式账号无法写入歌单', 403);
  }

  const targetCtx = syncService.loadAccountContext(targetRow.id);
  const adapter = adapters.get(targetCtx.platform);

  let targetPlaylistId = input.targetPlaylistId?.trim() || '';
  let targetPlaylistName = input.createPlaylistName?.trim() || targetPlaylistId;
  let createdPlaylist = false;

  if (!targetPlaylistId && !input.createPlaylistName?.trim()) {
    throw new ScrobbleError('请选择目标歌单或填写要新建的歌单名称', 400);
  }

  if (!targetPlaylistId && input.createPlaylistName?.trim() && !dryRun) {
    if (!adapter.createPlaylist) {
      throw new ScrobbleError(`目标平台 ${targetCtx.platform} 不支持自动创建歌单`, 400);
    }
    const created = await adapter.createPlaylist(targetCtx, {
      name: input.createPlaylistName.trim(),
      description: `Generated by Tunesync from ${overview.provider} (${range})`,
    });
    targetPlaylistId = created.id;
    targetPlaylistName = created.name || input.createPlaylistName.trim();
    createdPlaylist = true;
  }

  const parsedTracks: ParsedTransferTrack[] = overview.topTracks.map((t, idx) => ({
    index: idx,
    title: t.title,
    artists: [t.artist],
    album: t.album,
  }));

  const matchRes = await transferService.matchTransferTracks({
    targetAccountId: targetRow.id,
    ...(targetPlaylistId ? { targetPlaylistId } : {}),
    tracks: parsedTracks,
    versionPolicy: input.versionPolicy ?? 'PREFER_STUDIO',
    ...(input.videoOptions ? { videoOptions: input.videoOptions } : {}),
  });

  const toAddIds: string[] = [];
  const toAddSeen = new Set<string>();
  const items: ScrobbleSyncTrackItemDto[] = [];

  for (let i = 0; i < overview.topTracks.length; i += 1) {
    const src = overview.topTracks[i]!;
    const matched = matchRes.items[i];
    const chosen = matched?.selectedCandidate ?? null;
    if (matched?.status === 'ALREADY_EXISTS' && chosen) {
      items.push({
        rank: src.rank,
        title: src.title,
        artist: src.artist,
        playcount: src.playcount,
        status: 'ALREADY_EXISTS',
        targetTrack: chosen.track,
        matchScore: chosen.score,
        reason: matched.reason,
      });
    } else if (
      matched &&
      (matched.status === 'MATCHED' ||
        (matched.status === 'NEEDS_REVIEW' && chosen && chosen.score >= 0.72)) &&
      chosen
    ) {
      if (!toAddSeen.has(chosen.track.trackId)) {
        toAddSeen.add(chosen.track.trackId);
        toAddIds.push(chosen.track.trackId);
      }
      items.push({
        rank: src.rank,
        title: src.title,
        artist: src.artist,
        playcount: src.playcount,
        status: 'MATCHED',
        targetTrack: chosen.track,
        matchScore: chosen.score,
        reason: matched.reason,
      });
    } else {
      items.push({
        rank: src.rank,
        title: src.title,
        artist: src.artist,
        playcount: src.playcount,
        status: 'NOT_FOUND',
        targetTrack: chosen?.track ?? null,
        matchScore: chosen?.score,
        reason: matched?.reason ?? 'No confident match found',
      });
    }
  }

  if (!dryRun && targetPlaylistId && toAddIds.length > 0) {
    await adapter.addTracks(targetCtx, targetPlaylistId, toAddIds);
  }

  const addedCount = items.filter((it) => it.status === 'MATCHED').length;
  const alreadyExistsCount = items.filter((it) => it.status === 'ALREADY_EXISTS').length;
  const notFoundCount = items.filter((it) => it.status === 'NOT_FOUND').length;

  const message = dryRun
    ? `试运行完成：共抓取 ${overview.topTracks.length} 首高频曲目，预计写入 ${addedCount} 首、已存在 ${alreadyExistsCount} 首、未匹配 ${notFoundCount} 首`
    : `同步完成：已将 ${addedCount} 首高频曲目写入「${targetPlaylistName}」（跳过已存在 ${alreadyExistsCount} 首、未匹配 ${notFoundCount} 首）`;

  return {
    provider: overview.provider,
    range,
    dryRun,
    targetAccountId: targetRow.id,
    targetPlatform: targetCtx.platform,
    targetPlaylistId: targetPlaylistId || '(new)',
    targetPlaylistName,
    createdPlaylist,
    totalFetched: overview.topTracks.length,
    addedCount,
    alreadyExistsCount,
    notFoundCount,
    items,
    message,
  };
}
