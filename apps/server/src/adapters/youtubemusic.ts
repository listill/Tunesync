import crypto from 'node:crypto';
import type { CanonicalTrack, DeadTrackReason, PlaylistSummary } from '@tunesync/shared';
import {
  computeTrackListFingerprint,
  fetchWithRetry,
  MinIntervalLimiter,
  RateLimitError,
  type AccountContext,
  type AuthHealth,
  type MusicPlatformAdapter,
  type SearchQuery,
  type YouTubeMusicCredentials,
} from './base.js';
import {
  addYouTubeOAuthTracks,
  checkYouTubeOAuthHealth,
  createYouTubeOAuthPlaylist,
  getYouTubeOAuthPlaylistTracks,
  listYouTubeOAuthPlaylists,
  persistRotatedYouTubeCookies,
  removeYouTubeOAuthTracks,
} from './youtube-oauth.js';
import { syncEventBus } from '../core/events.js';

const YTM_ORIGIN = 'https://music.youtube.com';
const YTM_API_BASE = 'https://music.youtube.com/youtubei/v1';
const YTM_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// Official InnerTube filter param for "Songs" tab on music.youtube.com
const YTM_SEARCH_SONGS_PARAMS = 'EgWKAQIIAWoKEAkQBRAKEAMQBA%3D%3D';

function buildClientVersion(): string {
  const d = new Date();
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `1.${y}${m}${day}.01.00`;
}

function unquoteShellValue(raw: string): string {
  let s = raw.trim();
  if (s.startsWith("$'") && s.endsWith("'")) {
    s = s.slice(2, -1);
  } else if (
    (s.startsWith("'") && s.endsWith("'")) ||
    (s.startsWith('"') && s.endsWith('"'))
  ) {
    s = s.slice(1, -1);
  }
  return s.replace(/\\"/g, '"').replace(/\\'/g, "'").trim();
}

function extractCookieField(cookie: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?:^|;\\s*)${escaped}=([^;\\s]+)`, 'i').exec(cookie);
  return m?.[1]?.trim() || null;
}

export function extractSapisidFromCookie(cookie: string): string | null {
  return (
    extractCookieField(cookie, 'SAPISID') ??
    extractCookieField(cookie, '__Secure-3PAPISID') ??
    extractCookieField(cookie, '__Secure-1PAPISID')
  );
}

export function computeSapisidHash(
  sapisid: string,
  origin = YTM_ORIGIN,
  timestampSec = Math.floor(Date.now() / 1000),
): string {
  const hash = crypto
    .createHash('sha1')
    .update(`${timestampSec} ${sapisid} ${origin}`)
    .digest('hex');
  return `SAPISIDHASH ${timestampSec}_${hash}`;
}

/**
 * Builds modern Chrome-compatible YouTube InnerTube Authorization header including
 * SAPISIDHASH, SAPISID1PHASH, and SAPISID3PHASH when the corresponding cookies exist.
 */
export function buildYouTubeAuthorizationHeader(
  cookie: string,
  origin = YTM_ORIGIN,
  timestampSec = Math.floor(Date.now() / 1000),
): string {
  const sapisid = extractCookieField(cookie, 'SAPISID');
  const p1 = extractCookieField(cookie, '__Secure-1PAPISID');
  const p3 = extractCookieField(cookie, '__Secure-3PAPISID');
  const sha = (val: string) =>
    crypto.createHash('sha1').update(`${timestampSec} ${val} ${origin}`).digest('hex');
  const parts: string[] = [];
  if (sapisid) parts.push(`SAPISIDHASH ${timestampSec}_${sha(sapisid)}`);
  if (p1) parts.push(`SAPISID1PHASH ${timestampSec}_${sha(p1)}`);
  if (p3) parts.push(`SAPISID3PHASH ${timestampSec}_${sha(p3)}`);
  if (parts.length === 0) {
    const fallback = extractSapisidFromCookie(cookie);
    if (fallback) parts.push(computeSapisidHash(fallback, origin, timestampSec));
  }
  return parts.join(' ');
}

/**
 * Detects when YouTube / YouTube Music InnerTube returns HTTP 200 but explicitly reports
 * an unauthenticated session in responseContext.serviceTrackingParams (logged_in=0 / yt_li=0).
 */
export function isInnerTubeLoggedOut(data: unknown): boolean {
  if (!data || typeof data !== 'object') return false;
  const rc = (data as Record<string, unknown>).responseContext;
  if (!rc || typeof rc !== 'object') return false;
  const stp = (rc as Record<string, unknown>).serviceTrackingParams;
  if (!Array.isArray(stp)) return false;
  for (const svc of stp) {
    if (!svc || typeof svc !== 'object') continue;
    const params = (svc as Record<string, unknown>).params;
    if (!Array.isArray(params)) continue;
    for (const p of params) {
      if (!p || typeof p !== 'object') continue;
      const key = (p as Record<string, unknown>).key;
      const val = (p as Record<string, unknown>).value;
      if ((key === 'logged_in' || key === 'yt_li') && val === '0') {
        return true;
      }
    }
  }
  return false;
}

/**
 * Extracts a human-readable alert/error string from InnerTube edit_playlist / browse responses.
 */
export function extractInnerTubeErrorDetail(data: unknown): string | null {
  if (!data || typeof data !== 'object') return null;
  const alerts: string[] = [];
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const obj = node as Record<string, unknown>;
    for (const [k, v] of Object.entries(obj)) {
      if (
        (k === 'alertRenderer' ||
          k === 'alertWithButtonRenderer' ||
          k === 'notificationTextRenderer') &&
        v &&
        typeof v === 'object'
      ) {
        const textNode = (v as Record<string, unknown>).text;
        if (textNode && typeof textNode === 'object') {
          const tObj = textNode as Record<string, unknown>;
          if (typeof tObj.simpleText === 'string' && tObj.simpleText.trim()) {
            alerts.push(tObj.simpleText.trim());
          } else if (Array.isArray(tObj.runs)) {
            const joined = tObj.runs
              .map((r) => (r && typeof r === 'object' && typeof (r as Record<string, unknown>).text === 'string' ? (r as Record<string, unknown>).text : ''))
              .join('')
              .trim();
            if (joined) alerts.push(joined);
          }
        }
      } else {
        walk(v);
      }
    }
  };
  walk(data);
  return alerts[0] ?? null;
}

/**
 * Parse either a Chrome/Safari "Copy as cURL" snippet, raw HTTP headers, or a bare Cookie string
 * copied from music.youtube.com into normalized YouTube Music credentials.
 */
export function parseYouTubeMusicCurlOrCookie(rawInput: string): {
  cookie: string;
  authUser: string;
  visitorId?: string;
  pageId?: string;
} {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('请粘贴来自 music.youtube.com 的 Cookie 或 Copy as cURL 内容');
  }

  let cookie = '';
  let authUser = '0';
  let visitorId: string | undefined;
  let pageId: string | undefined;

  const isCurl = /^\s*curl\b/i.test(trimmed);
  if (isCurl) {
    const normalized = trimmed.replace(/\\\r?\n/g, ' ');
    // Match -H '...' / -H "..." / --header '...' / -b '...' / --cookie '...'
    const headerRegex =
      /(?:-H|--header)\s+(\$'(?:\\.|[^'])*'|'(?:[^']*)'|"(?:\\.|[^"])*")/gi;
    let m: RegExpExecArray | null;
    while ((m = headerRegex.exec(normalized)) !== null) {
      const headerLine = unquoteShellValue(m[1] ?? '');
      const colonIdx = headerLine.indexOf(':');
      if (colonIdx <= 0) continue;
      const name = headerLine.slice(0, colonIdx).trim().toLowerCase();
      const val = headerLine.slice(colonIdx + 1).trim();
      if (name === 'cookie' && val) cookie = val;
      else if (name === 'x-goog-authuser' && val) authUser = val;
      else if (name === 'x-goog-visitor-id' && val) visitorId = val;
      else if (name === 'x-goog-pageid' && val) pageId = val;
    }

    if (!cookie) {
      const cookieFlagRegex =
        /(?:-b|--cookie)\s+(\$'(?:\\.|[^'])*'|'(?:[^']*)'|"(?:\\.|[^"])*")/i;
      const cm = cookieFlagRegex.exec(normalized);
      if (cm?.[1]) {
        cookie = unquoteShellValue(cm[1]);
      }
    }
  } else if (/^cookie\s*:/im.test(trimmed)) {
    const lines = trimmed.split(/\r?\n/);
    for (const line of lines) {
      const colonIdx = line.indexOf(':');
      if (colonIdx <= 0) continue;
      const name = line.slice(0, colonIdx).trim().toLowerCase();
      const val = line.slice(colonIdx + 1).trim();
      if (name === 'cookie' && val) cookie = val;
      else if (name === 'x-goog-authuser' && val) authUser = val;
      else if (name === 'x-goog-visitor-id' && val) visitorId = val;
      else if (name === 'x-goog-pageid' && val) pageId = val;
    }
  } else {
    cookie = trimmed.replace(/^cookie\s*:\s*/i, '').replace(/[\r\n]+/g, ' ').trim();
  }

  if (!cookie || !extractSapisidFromCookie(cookie)) {
    throw new Error(
      '未在 Cookie 中检测到 SAPISID / __Secure-3PAPISID 字段。请先登录 music.youtube.com，再从 Network 面板复制包含完整 Cookie 的请求（Copy as cURL）或 Cookie 请求头。',
    );
  }

  return { cookie, authUser, visitorId, pageId };
}

/**
 * Normalize a YouTube / YouTube Music playlist URL, browseId (VLPL...), or bare ID into a canonical playlist ID
 * (e.g. `PL...`, `LM`, `OLAK5uy_...`).
 */
export function extractYouTubeMusicPlaylistId(raw: string): string {
  const s = raw.trim();
  if (!s) return s;

  // Match ?list=... or &list=...
  const listMatch = s.match(/[?&]list=([A-Za-z0-9_-]+)/);
  if (listMatch?.[1]) {
    const id = listMatch[1];
    return id.startsWith('VL') && id.length > 2 ? id.slice(2) : id;
  }

  // Match /browse/VL...
  const browseMatch = s.match(/\/browse\/(VL[A-Za-z0-9_-]+)/);
  if (browseMatch?.[1]) {
    return browseMatch[1].slice(2);
  }

  // Strip leading VL prefix (e.g. VLLM -> LM, VLPLxxx -> PLxxx)
  if (s.startsWith('VL') && s.length > 2) {
    return s.slice(2);
  }

  return s;
}

function toBrowseId(rawPlaylistId: string): string {
  const canonical = extractYouTubeMusicPlaylistId(rawPlaylistId);
  if (canonical.startsWith('VL') || canonical.startsWith('FE')) {
    return canonical;
  }
  return `VL${canonical}`;
}

function parseDurationTextToMs(text: string): number | undefined {
  const m = text.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{2})$/);
  if (!m) return undefined;
  const hours = m[1] ? Number(m[1]) : 0;
  const mins = Number(m[2]);
  const secs = Number(m[3]);
  if (!Number.isFinite(hours) || !Number.isFinite(mins) || !Number.isFinite(secs)) {
    return undefined;
  }
  return ((hours * 60 + mins) * 60 + secs) * 1000;
}

type JsonObj = Record<string, unknown>;

function isObj(v: unknown): v is JsonObj {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function getRuns(node: unknown): Array<{ text?: string; navigationEndpoint?: JsonObj }> {
  if (!isObj(node)) return [];
  const runs = node.runs;
  if (!Array.isArray(runs)) return [];
  return runs.filter(isObj) as Array<{ text?: string; navigationEndpoint?: JsonObj }>;
}

function getRunsText(node: unknown): string {
  return getRuns(node)
    .map((r) => (typeof r.text === 'string' ? r.text : ''))
    .join('')
    .trim();
}

function getPageType(navEndpoint: unknown): string | null {
  if (!isObj(navEndpoint)) return null;
  const browse = navEndpoint.browseEndpoint;
  if (!isObj(browse)) return null;
  const configs = browse.browseEndpointContextSupportedConfigs;
  if (!isObj(configs)) return null;
  const musicCfg = configs.browseEndpointContextMusicConfig;
  if (!isObj(musicCfg)) return null;
  return typeof musicCfg.pageType === 'string' ? musicCfg.pageType : null;
}

function collectByKey(root: unknown, targetKey: string, out: JsonObj[]): void {
  if (!root || typeof root !== 'object') return;
  if (Array.isArray(root)) {
    for (const item of root) collectByKey(item, targetKey, out);
    return;
  }
  const obj = root as JsonObj;
  for (const [k, v] of Object.entries(obj)) {
    if (k === targetKey && isObj(v)) {
      out.push(v);
    } else if (v && typeof v === 'object') {
      collectByKey(v, targetKey, out);
    }
  }
}

function extractContinuationToken(root: unknown): string | null {
  if (!root || typeof root !== 'object') return null;
  if (Array.isArray(root)) {
    for (const item of root) {
      const tok = extractContinuationToken(item);
      if (tok) return tok;
    }
    return null;
  }
  const obj = root as JsonObj;

  // Classic InnerTube continuations array
  if (isObj(obj.nextContinuationData) && typeof obj.nextContinuationData.continuation === 'string') {
    return obj.nextContinuationData.continuation;
  }
  // Newer continuationItemRenderer -> continuationEndpoint -> continuationCommand -> token
  if (isObj(obj.continuationCommand) && typeof obj.continuationCommand.token === 'string') {
    return obj.continuationCommand.token;
  }

  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const tok = extractContinuationToken(v);
      if (tok) return tok;
    }
  }
  return null;
}

function extractBestThumbnail(renderer: JsonObj): string | undefined {
  const thumbObj =
    (isObj(renderer.thumbnail) && isObj(renderer.thumbnail.musicThumbnailRenderer)
      ? renderer.thumbnail.musicThumbnailRenderer
      : isObj(renderer.thumbnailRenderer) &&
          isObj(renderer.thumbnailRenderer.musicThumbnailRenderer)
        ? renderer.thumbnailRenderer.musicThumbnailRenderer
        : null) as JsonObj | null;
  if (!thumbObj || !isObj(thumbObj.thumbnail) || !Array.isArray(thumbObj.thumbnail.thumbnails)) {
    return undefined;
  }
  const thumbs = thumbObj.thumbnail.thumbnails.filter(isObj) as Array<{
    url?: string;
    width?: number;
  }>;
  if (thumbs.length === 0) return undefined;
  thumbs.sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  return thumbs[0]?.url;
}

function isMetadataNoiseToken(token: string): boolean {
  const s = token.trim();
  if (!s || s === '•' || s === '·' || s === ',' || s === '&') return true;
  if (/^(song|video|single|ep|album|playlist|podcast|episode|top result|歌曲|视频|单曲|专辑|播放列表)$/i.test(s)) {
    return true;
  }
  if (/^\d{4}$/.test(s)) return true; // year
  if (/^(?:\d+:)?\d{1,2}:\d{2}$/.test(s)) return true; // duration
  if (/(plays|views|次播放|次观看|listeners|subscribers)/i.test(s)) return true;
  return false;
}

function extractSetVideoIdFromMenu(renderer: JsonObj): string | undefined {
  const menuItems: JsonObj[] = [];
  collectByKey(renderer.menu, 'playlistEditEndpoint', menuItems);
  for (const ep of menuItems) {
    if (!Array.isArray(ep.actions)) continue;
    for (const act of ep.actions) {
      if (
        isObj(act) &&
        act.action === 'ACTION_REMOVE_VIDEO' &&
        typeof act.setVideoId === 'string' &&
        act.setVideoId
      ) {
        return act.setVideoId;
      }
    }
  }
  return undefined;
}

const YTM_UNAVAILABLE_TITLE_REGEX =
  /^(?:deleted video|private video|song is unavailable|video unavailable|已删除的视频|私享视频|无法播放的视频)$/i;

interface ParsedYtmTrackItem {
  track: CanonicalTrack;
  setVideoId?: string;
}

export function parseMusicResponsiveItem(renderer: JsonObj): ParsedYtmTrackItem | null {
  const flexCols = Array.isArray(renderer.flexColumns) ? renderer.flexColumns : [];
  if (flexCols.length === 0) return null;

  const col0 =
    isObj(flexCols[0]) && isObj(flexCols[0].musicResponsiveListItemFlexColumnRenderer)
      ? flexCols[0].musicResponsiveListItemFlexColumnRenderer
      : null;
  const titleRuns = getRuns(col0?.text);
  const title = getRunsText(col0?.text);
  if (!title) return null;

  const isDisplayPolicyGreyOut =
    renderer.musicItemRendererDisplayPolicy === 'MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT';
  const isUnavailableTitle = YTM_UNAVAILABLE_TITLE_REGEX.test(title);
  const isUnavailable = isDisplayPolicyGreyOut || isUnavailableTitle;

  // Locate videoId across playlistItemData, flexColumn[0] watchEndpoint, or overlay play button
  let videoId: string | undefined;
  let setVideoId: string | undefined;

  if (isObj(renderer.playlistItemData)) {
    if (typeof renderer.playlistItemData.videoId === 'string') {
      videoId = renderer.playlistItemData.videoId;
    }
    if (typeof renderer.playlistItemData.playlistSetVideoId === 'string') {
      setVideoId = renderer.playlistItemData.playlistSetVideoId;
    }
  }
  if (!setVideoId) {
    setVideoId = extractSetVideoIdFromMenu(renderer);
  }
  if (!videoId) {
    for (const r of titleRuns) {
      if (isObj(r.navigationEndpoint) && isObj(r.navigationEndpoint.watchEndpoint)) {
        const vid = r.navigationEndpoint.watchEndpoint.videoId;
        if (typeof vid === 'string' && vid) {
          videoId = vid;
          break;
        }
      }
    }
  }
  if (!videoId) {
    const watchEps: JsonObj[] = [];
    collectByKey(renderer.overlay, 'watchEndpoint', watchEps);
    for (const wep of watchEps) {
      if (typeof wep.videoId === 'string' && wep.videoId) {
        videoId = wep.videoId;
        break;
      }
    }
  }

  const effectiveTrackId = videoId || (isUnavailable ? setVideoId : undefined);
  if (!effectiveTrackId) return null;

  const artists: string[] = [];
  let album: string | undefined;
  let durationMs: number | undefined;

  // Parse flexColumns[1..] for artists, album, and inline duration
  const unlinkedFallbackArtists: string[] = [];
  for (let i = 1; i < flexCols.length; i++) {
    const col =
      isObj(flexCols[i]) && isObj(flexCols[i].musicResponsiveListItemFlexColumnRenderer)
        ? flexCols[i].musicResponsiveListItemFlexColumnRenderer
        : null;
    if (!col) continue;
    const runs = getRuns(col.text);
    for (const run of runs) {
      const text = (run.text ?? '').trim();
      if (!text) continue;
      const dur = parseDurationTextToMs(text);
      if (dur !== undefined) {
        durationMs = dur;
        continue;
      }
      const pageType = getPageType(run.navigationEndpoint);
      if (
        pageType === 'MUSIC_PAGE_TYPE_ARTIST' ||
        pageType === 'MUSIC_PAGE_TYPE_USER_CHANNEL' ||
        pageType === 'MUSIC_PAGE_TYPE_PODCAST_SHOW_DETAIL_PAGE'
      ) {
        if (!artists.includes(text)) artists.push(text);
      } else if (pageType === 'MUSIC_PAGE_TYPE_ALBUM') {
        if (!album) album = text;
      } else if (i === 1 && !isMetadataNoiseToken(text)) {
        unlinkedFallbackArtists.push(text);
      } else if (i === 2 && !album && !isMetadataNoiseToken(text)) {
        album = text;
      }
    }
  }

  if (artists.length === 0 && unlinkedFallbackArtists.length > 0) {
    // Take first non-noise segment before album/plays (often unlinked artist text)
    artists.push(unlinkedFallbackArtists[0]!);
    if (!album && unlinkedFallbackArtists.length >= 2) {
      album = unlinkedFallbackArtists[1];
    }
  }

  // Parse fixedColumns[0] for duration (most reliable in playlist rows)
  if (durationMs === undefined && Array.isArray(renderer.fixedColumns)) {
    for (const fc of renderer.fixedColumns) {
      const fcr =
        isObj(fc) && isObj(fc.musicResponsiveListItemFixedColumnRenderer)
          ? fc.musicResponsiveListItemFixedColumnRenderer
          : null;
      if (!fcr) continue;
      const text = getRunsText(fcr.text);
      const dur = parseDurationTextToMs(text);
      if (dur !== undefined) {
        durationMs = dur;
        break;
      }
    }
  }

  // Explicit badge check
  const badges: JsonObj[] = [];
  collectByKey(renderer.badges, 'musicInlineBadgeRenderer', badges);
  const isExplicit = badges.some((b) => isObj(b.icon) && b.icon.iconType === 'MUSIC_EXPLICIT_BADGE');

  const availability: 'AVAILABLE' | 'UNAVAILABLE' = isUnavailable ? 'UNAVAILABLE' : 'AVAILABLE';
  const unavailableReason: DeadTrackReason | undefined = isUnavailable
    ? 'DELETED_OR_PRIVATE'
    : undefined;
  const unavailableDetail: string | undefined = isUnavailable
    ? isDisplayPolicyGreyOut
      ? 'YouTube Music 曲目已变灰不可播放 (GREY_OUT)'
      : `YouTube Music 视频已删除或设为私享 (${title})`
    : undefined;

  const track: CanonicalTrack = {
    platform: 'youtube_music',
    trackId: effectiveTrackId,
    title,
    artists: artists.length > 0 ? artists : ['Unknown Artist'],
    album,
    durationMs,
    coverUrl: extractBestThumbnail(renderer),
    externalUrl: videoId ? `${YTM_ORIGIN}/watch?v=${encodeURIComponent(videoId)}` : undefined,
    isExplicit: isExplicit || undefined,
    availability,
    ...(unavailableReason ? { unavailableReason } : {}),
    ...(unavailableDetail ? { unavailableDetail } : {}),
  };

  return { track, setVideoId };
}

function parsePlaylistCard(renderer: JsonObj): PlaylistSummary | null {
  const title = getRunsText(renderer.title);
  if (!title) return null;

  let browseId: string | undefined;
  if (isObj(renderer.navigationEndpoint) && isObj(renderer.navigationEndpoint.browseEndpoint)) {
    const bid = renderer.navigationEndpoint.browseEndpoint.browseId;
    if (typeof bid === 'string') browseId = bid;
  }
  if (!browseId) return null;

  // Skip "Episodes for Later" / auto-generated non-playlist cards
  if (browseId === 'VLSE' || browseId === 'FEmusic_liked_videos') return null;

  const id = extractYouTubeMusicPlaylistId(browseId);
  if (!id) return null;

  const subtitleText = getRunsText(renderer.subtitle);
  const countMatch = subtitleText.match(/(\d[\d,]*)\s*(?:songs|tracks|首|videos)/i);
  const trackCount = countMatch?.[1] ? Number(countMatch[1].replace(/,/g, '')) : undefined;

  // Detect editability: self-created playlists only.
  // LM (Liked Music) is intentionally marked editable: false so users never accidentally mass-like
  // hundreds of tracks into their shared YouTube/YTM Likes feed (which cannot be bulk-cleared in UI).
  const menuActions: JsonObj[] = [];
  collectByKey(renderer.menu, 'deletePlaylistEndpoint', menuActions);
  collectByKey(renderer.menu, 'playlistEditorEndpoint', menuActions);
  const isLikedMusic = id === 'LM';
  const editable =
    !isLikedMusic &&
    (menuActions.length > 0 || id.startsWith('PL'));

  return {
    id,
    name: title,
    trackCount: Number.isFinite(trackCount) ? trackCount : undefined,
    coverUrl: extractBestThumbnail(renderer),
    editable,
    ownerName: subtitleText || undefined,
  };
}

export class YouTubeMusicAdapter implements MusicPlatformAdapter<YouTubeMusicCredentials> {
  readonly platform = 'youtube_music' as const;
  private readonly limiter = new MinIntervalLimiter(
    process.env.VITEST ? 0 : 650,
    process.env.VITEST ? 0 : 250,
  );
  // Lighter interval for read-only browse pagination so large playlists (1,000-5,000 tracks) load ~3x faster
  private readonly browseLimiter = new MinIntervalLimiter(
    process.env.VITEST ? 0 : 180,
    process.env.VITEST ? 0 : 120,
  );
  private readonly rateLimitedUntil = new Map<string, number>();
  private readonly inflightPlaylistReads = new Map<string, Promise<CanonicalTrack[]>>();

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

  private async requestInnerTube<T>(
    account: AccountContext<YouTubeMusicCredentials>,
    endpoint: string,
    payload: Record<string, unknown>,
    options: { requireAuth?: boolean; queryParams?: Record<string, string> } = {},
    rateLimitAttempt = 0,
  ): Promise<T> {
    const remainingCooldown = this.getRateLimitRemainingSec(account.id);
    if (remainingCooldown > 0) {
      throw new RateLimitError(
        'youtube_music',
        remainingCooldown,
        `YouTube Music 仍在限流冷却期（剩余约 ${remainingCooldown} 秒），请稍后再试`,
      );
    }

    const creds = account.credentials;
    const isCookieMode = creds.mode === 'cookie';
    if (options.requireAuth && !isCookieMode) {
      throw new Error(
        '当前 YouTube Music 账号为公开歌单只读模式，无法执行此操作，请改用 Cookie 登录模式',
      );
    }

    if (endpoint === 'browse') {
      await this.browseLimiter.wait();
    } else {
      await this.limiter.wait();
    }

    const headers: Record<string, string> = {
      'User-Agent': YTM_USER_AGENT,
      Origin: YTM_ORIGIN,
      Referer: `${YTM_ORIGIN}/`,
      'X-Origin': YTM_ORIGIN,
      'Content-Type': 'application/json',
      'Accept-Language': `${creds.language || 'zh-CN'},zh;q=0.9,en;q=0.8`,
    };

    if (isCookieMode && creds.cookie) {
      const sapisid = extractSapisidFromCookie(creds.cookie);
      if (!sapisid) {
        throw new Error('YouTube Music Cookie 缺少 SAPISID 字段，请重新复制 Cookie 或 cURL');
      }
      headers.Cookie = creds.cookie;
      headers.Authorization = buildYouTubeAuthorizationHeader(creds.cookie, YTM_ORIGIN);
      headers['X-Goog-AuthUser'] = creds.authUser || '0';
      if (creds.visitorId) headers['X-Goog-Visitor-Id'] = creds.visitorId;
      if (creds.pageId) headers['X-Goog-PageId'] = creds.pageId;
    }

    const qs = new URLSearchParams({ prettyPrint: 'false', ...(options.queryParams ?? {}) });
    const url = `${YTM_API_BASE}/${endpoint}?${qs.toString()}`;

    const body = {
      context: {
        client: {
          clientName: 'WEB_REMIX',
          clientVersion: buildClientVersion(),
          hl: creds.language || 'zh-CN',
          gl: (creds.region || account.storefront || 'US').toUpperCase(),
        },
        user: {
          lockedSafetyMode: false,
        },
      },
      ...payload,
    };

    const res = await fetchWithRetry(
      url,
      {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      },
      { timeoutMs: endpoint === 'browse' ? 25_000 : 20_000, retries: 3 },
    );

    if (isCookieMode) {
      await persistRotatedYouTubeCookies(account, res, 'youtube_music');
    }

    if (res.status === 429) {
      const retryHeader = Number(res.headers.get('Retry-After') ?? '');
      if (rateLimitAttempt < 1 && Number.isFinite(retryHeader) && retryHeader > 0 && retryHeader <= 30) {
        if (!process.env.VITEST) {
          syncEventBus.emit({
            type: 'track_processed',
            message: `YouTube Music 触发限流 (HTTP 429)，等待 ${retryHeader} 秒后自动重试...`,
            timestamp: Date.now(),
          });
        }
        await new Promise((r) => setTimeout(r, process.env.VITEST ? 20 : retryHeader * 1000));
        return this.requestInnerTube<T>(account, endpoint, payload, options, rateLimitAttempt + 1);
      }
      const retryAfterSec = Math.max(30, Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : 60);
      this.rateLimitedUntil.set(account.id, Date.now() + (retryAfterSec + 5) * 1000);
      throw new RateLimitError(
        'youtube_music',
        retryAfterSec,
        `YouTube Music 触发请求限流 (HTTP 429)，请等待约 ${retryAfterSec} 秒后再试`,
      );
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `YouTube Music 鉴权失败 (HTTP ${res.status})：Cookie 可能已过期，请重新从 music.youtube.com 复制 Cookie 或 cURL`,
      );
    }

    if (!res.ok) {
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        throw new Error(
          `YouTube Music 上游服务响应超时或暂不可用 (HTTP ${res.status})，曲库较大时可能偶发，请稍后重试`,
        );
      }
      const errText = await res.text();
      throw new Error(`YouTube Music API HTTP ${res.status}: ${errText.slice(0, 240)}`);
    }

    return (await res.json()) as T;
  }

  async checkAuthHealth(account: AccountContext<YouTubeMusicCredentials>): Promise<AuthHealth> {
    if (account.credentials.mode === 'oauth') {
      return checkYouTubeOAuthHealth(account);
    }
    if (account.credentials.mode === 'public_only') {
      return {
        status: 'ACTIVE',
        storefront: (account.credentials.region || account.storefront || 'US').toUpperCase(),
        message: '免登公开歌单模式（仅读公开歌单，写入或读取私人歌单请切换为 Cookie 登录模式）',
      };
    }

    if (!account.credentials.cookie || !extractSapisidFromCookie(account.credentials.cookie)) {
      return {
        status: 'EXPIRED',
        message: 'Cookie 缺少 SAPISID 字段，请从 music.youtube.com 重新复制 Cookie 或 cURL',
      };
    }

    try {
      const data = await this.requestInnerTube<JsonObj>(
        account,
        'account/account_menu',
        { deviceTheme: 'DEVICE_THEME_SUPPORTED' },
        { requireAuth: true },
      );

      const headers: JsonObj[] = [];
      collectByKey(data, 'activeAccountHeaderRenderer', headers);
      const header = headers[0];
      if (!header) {
        return {
          status: 'EXPIRED',
          message: 'YouTube Music Cookie 已失效或未处于登录状态，请重新复制 Cookie / cURL',
        };
      }

      const accountName = getRunsText(header.accountName) || 'YouTube Music 用户';
      const channelHandle = getRunsText(header.channelHandle);
      const label = channelHandle ? `${accountName} (${channelHandle})` : accountName;
      return {
        status: 'ACTIVE',
        storefront: (account.credentials.region || account.storefront || 'US').toUpperCase(),
        message: `Cookie 有效：已登录 ${label}（支持读写自建歌单与“喜欢的音乐”）`,
      };
    } catch (err) {
      return {
        status: 'EXPIRED',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listUserPlaylists(
    account: AccountContext<YouTubeMusicCredentials>,
  ): Promise<PlaylistSummary[]> {
    if (account.credentials.mode === 'oauth') {
      return listYouTubeOAuthPlaylists(account);
    }
    if (account.credentials.mode === 'public_only') {
      return [];
    }

    const data = await this.requestInnerTube<JsonObj>(
      account,
      'browse',
      { browseId: 'FEmusic_liked_playlists' },
      { requireAuth: true },
    );

    const playlists: PlaylistSummary[] = [];
    const seen = new Set<string>();

    const collectFromPayload = (payload: JsonObj) => {
      const cards: JsonObj[] = [];
      collectByKey(payload, 'musicTwoRowItemRenderer', cards);
      for (const card of cards) {
        const pl = parsePlaylistCard(card);
        if (!pl || seen.has(pl.id)) continue;
        seen.add(pl.id);
        playlists.push(pl);
      }
    };

    collectFromPayload(data);

    // Follow continuations if user has many playlists
    let continuation = extractContinuationToken(data);
    let pages = 0;
    while (continuation && pages < 25) {
      pages++;
      const nextData = await this.requestInnerTube<JsonObj>(
        account,
        'browse',
        { continuation },
        { requireAuth: true },
      );
      collectFromPayload(nextData);
      const nextToken = extractContinuationToken(nextData);
      if (!nextToken || nextToken === continuation) break;
      continuation = nextToken;
    }

    // Ensure Liked Music (LM) appears first when present
    playlists.sort((a, b) => {
      if (a.id === 'LM' && b.id !== 'LM') return -1;
      if (b.id === 'LM' && a.id !== 'LM') return 1;
      return 0;
    });

    return playlists;
  }

  async listEphemeralPlaylists(
    account: AccountContext<YouTubeMusicCredentials>,
  ): Promise<PlaylistSummary[]> {
    if (account.credentials.mode === 'public_only' || account.credentials.mode === 'oauth') {
      return [];
    }

    const playlists: PlaylistSummary[] = [];
    const seen = new Set<string>();

    try {
      const data = await this.requestInnerTube<JsonObj>(
        account,
        'browse',
        { browseId: 'FEmusic_home' },
        { requireAuth: true },
      );

      const cards: JsonObj[] = [];
      collectByKey(data, 'musicTwoRowItemRenderer', cards);

      for (const card of cards) {
        const title = getRunsText(card.title);
        if (!title) continue;

        let rawId: string | undefined;
        const nav = isObj(card.navigationEndpoint) ? card.navigationEndpoint : null;
        if (nav && isObj(nav.browseEndpoint) && typeof nav.browseEndpoint.browseId === 'string') {
          rawId = nav.browseEndpoint.browseId;
        } else if (
          nav &&
          isObj(nav.watchPlaylistEndpoint) &&
          typeof nav.watchPlaylistEndpoint.playlistId === 'string'
        ) {
          rawId = nav.watchPlaylistEndpoint.playlistId;
        }
        if (!rawId) continue;

        const id = extractYouTubeMusicPlaylistId(rawId);
        if (!id || seen.has(id)) continue;

        const isMixId = /^(?:RDTMAK|RDCLAK|RDAMPL|RDAMVM)/i.test(id);
        const isMixTitle =
          /discover\s*mix|new\s*release|replay\s*mix|archive\s*mix|supermix|my\s*mix|chill\s*mix|energy\s*mix|focus\s*mix|workout\s*mix|探索合辑|新歌|重播|超级合辑|我的合辑|回顾|精选合辑|每周发现/i.test(
            title,
          );
        if (!isMixId && !isMixTitle) continue;

        seen.add(id);
        const subtitleText = getRunsText(card.subtitle);
        playlists.push({
          id,
          name: title,
          description: subtitleText || undefined,
          coverUrl: extractBestThumbnail(card),
          ownerName: 'YouTube Music',
          editable: false,
        });
      }
    } catch {
      // Best-effort discovery from Home feed
    }

    return playlists;
  }

  private async fetchPlaylistItemsWithSetIds(
    account: AccountContext<YouTubeMusicCredentials>,
    playlistId: string,
  ): Promise<ParsedYtmTrackItem[]> {
    const browseId = toBrowseId(playlistId);
    const data = await this.requestInnerTube<JsonObj>(account, 'browse', { browseId });

    const items: ParsedYtmTrackItem[] = [];
    const collectFromPayload = (payload: JsonObj) => {
      const rows: JsonObj[] = [];
      collectByKey(payload, 'musicResponsiveListItemRenderer', rows);
      for (const row of rows) {
        const parsed = parseMusicResponsiveItem(row);
        if (parsed) items.push(parsed);
      }
    };

    collectFromPayload(data);

    let continuation = extractContinuationToken(data);
    let pages = 0;
    while (continuation && pages < 100) {
      pages++;
      let nextData: JsonObj;
      try {
        nextData = await this.requestInnerTube<JsonObj>(account, 'browse', { continuation });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isTransient = /(?:502|503|504|timeout|aborted|ECONNRESET|socket)/i.test(msg);
        if (!isTransient) throw err;
        // One extra cool-off retry on deep pagination gateway timeouts
        await new Promise((r) => setTimeout(r, process.env.VITEST ? 10 : 2000));
        nextData = await this.requestInnerTube<JsonObj>(account, 'browse', { continuation });
      }
      const beforeCount = items.length;
      collectFromPayload(nextData);
      const nextToken = extractContinuationToken(nextData);
      if (!nextToken || nextToken === continuation || items.length === beforeCount) break;
      continuation = nextToken;
    }

    // Fallback for dynamic radio/mix playlists (e.g. RDTMAK / RDAMVM Supermix) whose tracks live under InnerTube `next`
    if (items.length === 0 && /^RD/i.test(extractYouTubeMusicPlaylistId(playlistId))) {
      try {
        const canonicalId = extractYouTubeMusicPlaylistId(playlistId);
        const nextData = await this.requestInnerTube<JsonObj>(account, 'next', {
          playlistId: canonicalId,
          isAudioOnly: true,
        });
        const panelRows: JsonObj[] = [];
        collectByKey(nextData, 'playlistPanelVideoRenderer', panelRows);
        for (const row of panelRows) {
          const videoId = typeof row.videoId === 'string' ? row.videoId.trim() : '';
          const title = getRunsText(row.title);
          if (!videoId || !title) continue;
          const bylineRuns = getRuns(row.longBylineText);
          const artists: string[] = [];
          let album: string | undefined;
          for (let i = 0; i < bylineRuns.length; i += 1) {
            const run = bylineRuns[i]!;
            const txt = (run.text ?? '').trim();
            if (!txt || txt === '•' || txt === '&' || txt === ',' || txt === '·') continue;
            const pt = isObj(run.navigationEndpoint) && isObj(run.navigationEndpoint.browseEndpoint)
              ? (run.navigationEndpoint.browseEndpoint.browseEndpointContextSupportedConfigs as JsonObj | undefined)
                  ?.browseEndpointContextMusicConfig
              : undefined;
            const pageType = isObj(pt) && typeof pt.pageType === 'string' ? pt.pageType : undefined;
            if (pageType === 'MUSIC_PAGE_TYPE_ALBUM') {
              if (!album) album = txt;
            } else if (!/^\d{4}$/.test(txt)) {
              if (!artists.includes(txt)) artists.push(txt);
            }
          }
          const durationMs = parseDurationTextToMs(getRunsText(row.lengthText));
          items.push({
            track: {
              platform: 'youtube_music',
              trackId: videoId,
              title,
              artists: artists.length > 0 ? artists : ['Unknown Artist'],
              album,
              durationMs,
              coverUrl: extractBestThumbnail(row),
              externalUrl: `${YTM_ORIGIN}/watch?v=${encodeURIComponent(videoId)}`,
              availability: 'AVAILABLE',
            },
          });
        }
      } catch {
        // Return whatever was collected via browse
      }
    }

    return items;
  }

  async getPlaylistFingerprint(
    account: AccountContext<YouTubeMusicCredentials>,
    playlistId: string,
  ): Promise<string | null> {
    if (account.credentials.mode === 'oauth') {
      const tracks = await this.getPlaylistTracks(account, playlistId);
      return computeTrackListFingerprint(tracks.map((t) => t.trackId));
    }
    const items = await this.fetchPlaylistItemsWithSetIds(account, playlistId);
    return computeTrackListFingerprint(items.map((x) => x.track.trackId));
  }

  async getPlaylistTracks(
    account: AccountContext<YouTubeMusicCredentials>,
    playlistId: string,
  ): Promise<CanonicalTrack[]> {
    const readKey = `${account.id}:${account.credentials.mode}:${extractYouTubeMusicPlaylistId(playlistId)}`;
    const inflight = this.inflightPlaylistReads.get(readKey);
    if (inflight) {
      return inflight;
    }

    const promise = (async () => {
      if (account.credentials.mode === 'oauth') {
        const items = await getYouTubeOAuthPlaylistTracks(account, playlistId, 'youtube_music');
        return items.map((x) => x.track);
      }
      const items = await this.fetchPlaylistItemsWithSetIds(account, playlistId);
      return items.map((x) => x.track);
    })().finally(() => {
      if (this.inflightPlaylistReads.get(readKey) === promise) {
        this.inflightPlaylistReads.delete(readKey);
      }
    });

    this.inflightPlaylistReads.set(readKey, promise);
    return promise;
  }

  async searchByIsrc(
    _account: AccountContext<YouTubeMusicCredentials>,
    _isrcs: string[],
  ): Promise<Map<string, CanonicalTrack[]>> {
    // YouTube Music InnerTube does not provide a native ISRC lookup endpoint; matcher uses text search directly
    return new Map();
  }

  async searchTracks(
    account: AccountContext<YouTubeMusicCredentials>,
    query: SearchQuery,
  ): Promise<CanonicalTrack[]> {
    const q =
      query.rawQuery?.trim() || `${query.title} ${query.artists[0] ?? ''}`.trim();
    if (!q) return [];
    const limit = Math.min(Math.max(query.limit ?? 10, 1), 20);

    const extractSongs = (data: JsonObj): CanonicalTrack[] => {
      const results: CanonicalTrack[] = [];
      const seen = new Set<string>();

      // Include top card result if it's a song/video with a watchEndpoint
      const topCards: JsonObj[] = [];
      collectByKey(data, 'musicCardShelfRenderer', topCards);
      for (const card of topCards) {
        const title = getRunsText(card.title);
        const watchEps: JsonObj[] = [];
        collectByKey(card.title, 'watchEndpoint', watchEps);
        const videoId = typeof watchEps[0]?.videoId === 'string' ? watchEps[0].videoId : undefined;
        if (title && videoId && !seen.has(videoId)) {
          const subRuns = getRuns(card.subtitle);
          const artists: string[] = [];
          let durationMs: number | undefined;
          for (const r of subRuns) {
            const text = (r.text ?? '').trim();
            const dur = parseDurationTextToMs(text);
            if (dur !== undefined) {
              durationMs = dur;
              continue;
            }
            const pt = getPageType(r.navigationEndpoint);
            if (pt === 'MUSIC_PAGE_TYPE_ARTIST' || pt === 'MUSIC_PAGE_TYPE_USER_CHANNEL') {
              if (text && !artists.includes(text)) artists.push(text);
            }
          }
          seen.add(videoId);
          results.push({
            platform: 'youtube_music',
            trackId: videoId,
            title,
            artists: artists.length > 0 ? artists : ['Unknown Artist'],
            durationMs,
            coverUrl: extractBestThumbnail(card),
            externalUrl: `${YTM_ORIGIN}/watch?v=${encodeURIComponent(videoId)}`,
          });
        }
      }

      const rows: JsonObj[] = [];
      collectByKey(data, 'musicResponsiveListItemRenderer', rows);
      for (const row of rows) {
        const parsed = parseMusicResponsiveItem(row);
        if (!parsed || seen.has(parsed.track.trackId)) continue;
        seen.add(parsed.track.trackId);
        results.push(parsed.track);
        if (results.length >= limit) break;
      }

      return results.slice(0, limit);
    };

    // Pass 1: Official YouTube Music "Songs" filter (prioritizes official audio Art Tracks over fan MVs)
    const songsData = await this.requestInnerTube<JsonObj>(account, 'search', {
      query: q,
      params: YTM_SEARCH_SONGS_PARAMS,
    });
    const songs = extractSongs(songsData);
    if (songs.length > 0) {
      return songs;
    }

    // Pass 2 fallback: Unfiltered search if Songs filter returned nothing
    const generalData = await this.requestInnerTube<JsonObj>(account, 'search', {
      query: q,
    });
    return extractSongs(generalData);
  }

  async addTracks(
    account: AccountContext<YouTubeMusicCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const canonicalId = extractYouTubeMusicPlaylistId(playlistId);
    const uniqueIds = [...new Set(trackIds.map((id) => id.trim()).filter(Boolean))];
    if (uniqueIds.length === 0) return;

    if (account.credentials.mode === 'oauth') {
      await addYouTubeOAuthTracks(account, canonicalId, uniqueIds);
      return;
    }

    if (canonicalId === 'LM') {
      for (const videoId of uniqueIds) {
        await this.requestInnerTube<JsonObj>(
          account,
          'like/like',
          { target: { videoId } },
          { requireAuth: true },
        );
      }
      return;
    }

    for (let i = 0; i < uniqueIds.length; i += 50) {
      const batch = uniqueIds.slice(i, i + 50);
      const data = await this.requestInnerTube<JsonObj>(
        account,
        'browse/edit_playlist',
        {
          playlistId: canonicalId,
          actions: batch.map((videoId) => ({
            action: 'ACTION_ADD_VIDEO',
            addedVideoId: videoId,
            dedupeOption: 'DEDUPE_OPTION_SKIP',
          })),
        },
        { requireAuth: true },
      );

      if (isInnerTubeLoggedOut(data)) {
        throw new Error(
          'YouTube Music Cookie 已过期（Google 检测到未登录状态）。建议在浏览器无痕窗口登录 music.youtube.com 复制 cURL 后直接关闭无痕窗口（不要点退出登录），并在「账号管理」更新凭证。',
        );
      }

      if (typeof data.status === 'string' && data.status !== 'STATUS_SUCCEEDED') {
        const detail = extractInnerTubeErrorDetail(data);
        throw new Error(
          `YouTube Music 写入歌单失败 (${data.status})${detail ? `：${detail}` : '：请确认该歌单为您可编辑的自建歌单且 Cookie 有效'}`,
        );
      }
    }
  }

  async removeTracks(
    account: AccountContext<YouTubeMusicCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const canonicalId = extractYouTubeMusicPlaylistId(playlistId);
    const targetSet = new Set(trackIds.map((id) => id.trim()).filter(Boolean));
    if (targetSet.size === 0) return;

    if (account.credentials.mode === 'oauth') {
      await removeYouTubeOAuthTracks(account, canonicalId, Array.from(targetSet), 'youtube_music');
      return;
    }

    if (canonicalId === 'LM') {
      for (const videoId of targetSet) {
        await this.requestInnerTube<JsonObj>(
          account,
          'like/removelike',
          { target: { videoId } },
          { requireAuth: true },
        );
      }
      return;
    }

    // InnerTube ACTION_REMOVE_VIDEO requires each item's playlistSetVideoId
    const currentItems = await this.fetchPlaylistItemsWithSetIds(account, canonicalId);
    const actions: Array<{
      action: 'ACTION_REMOVE_VIDEO';
      setVideoId: string;
      removedVideoId: string;
    }> = [];
    for (const item of currentItems) {
      if (targetSet.has(item.track.trackId) && item.setVideoId) {
        actions.push({
          action: 'ACTION_REMOVE_VIDEO',
          setVideoId: item.setVideoId,
          removedVideoId: item.track.trackId,
        });
      }
    }

    if (actions.length === 0) return;

    for (let i = 0; i < actions.length; i += 50) {
      const batch = actions.slice(i, i + 50);
      const data = await this.requestInnerTube<JsonObj>(
        account,
        'browse/edit_playlist',
        {
          playlistId: canonicalId,
          actions: batch,
        },
        { requireAuth: true },
      );
      if (typeof data.status === 'string' && data.status !== 'STATUS_SUCCEEDED') {
        throw new Error(`YouTube Music 移除曲目失败 (${data.status})`);
      }
    }
  }

  async createPlaylist(
    account: AccountContext<YouTubeMusicCredentials>,
    params: { name: string; description?: string; isPublic?: boolean },
  ): Promise<PlaylistSummary> {
    if (account.credentials.mode === 'oauth') {
      return createYouTubeOAuthPlaylist(account, params);
    }
    const data = await this.requestInnerTube<{ playlistId?: string }>(
      account,
      'playlist/create',
      {
        title: params.name,
        description: params.description ?? 'Created by Tunesync',
        privacyStatus: params.isPublic ? 'PUBLIC' : 'PRIVATE',
      },
      { requireAuth: true },
    );

    if (!data.playlistId) {
      throw new Error('YouTube Music 新建歌单失败：未返回歌单 ID，请检查 Cookie 是否有效');
    }

    return {
      id: data.playlistId,
      name: params.name,
      description: params.description,
      trackCount: 0,
      isPublic: Boolean(params.isPublic),
      editable: true,
    };
  }
}
