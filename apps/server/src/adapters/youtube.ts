import {
  resolveVideoContentPriorities,
  type CanonicalTrack,
  type DeadTrackReason,
  type PlaylistSummary,
} from '@tunesync/shared';
import {
  computeTrackListFingerprint,
  fetchWithRetry,
  MinIntervalLimiter,
  RateLimitError,
  type AccountContext,
  type AuthHealth,
  type MusicPlatformAdapter,
  type SearchQuery,
  type YouTubeCredentials,
} from './base.js';
import {
  buildYouTubeAuthorizationHeader,
  extractInnerTubeErrorDetail,
  extractSapisidFromCookie,
  extractYouTubeMusicPlaylistId,
  isInnerTubeLoggedOut,
  parseYouTubeMusicCurlOrCookie,
} from './youtubemusic.js';
import { syncEventBus } from '../core/events.js';
import { isOfficialMusicChannel } from '../core/video-matcher.js';
import {
  extractYouTubeChannelFromInput,
  parseCreatorFeedPlaylistId,
} from '../core/video-creator-feed.js';
import {
  addYouTubeOAuthTracks,
  checkYouTubeOAuthHealth,
  createYouTubeOAuthPlaylist,
  getYouTubeOAuthPlaylistTracks,
  listYouTubeOAuthPlaylists,
  persistRotatedYouTubeCookies,
  removeYouTubeOAuthTracks,
} from './youtube-oauth.js';

const YT_ORIGIN = 'https://www.youtube.com';
const YT_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
// InnerTube search filter: Videos only (excludes channels, shorts-only shelves, playlists)
const YT_SEARCH_VIDEOS_PARAMS = 'EgIQAQ%3D%3D';

function getYouTubeApiBase(): string {
  return (process.env.YOUTUBE_API_BASE || 'https://www.youtube.com/youtubei/v1').replace(/\/+$/, '');
}

function buildWebClientVersion(): string {
  const d = new Date();
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `2.${y}${m}${day}.01.00`;
}

export function parseYouTubeCurlOrCookie(rawInput: string): {
  cookie: string;
  authUser: string;
  visitorId?: string;
  pageId?: string;
} {
  try {
    return parseYouTubeMusicCurlOrCookie(rawInput);
  } catch {
    throw new Error(
      '未在 Cookie 中检测到 SAPISID / __Secure-3PAPISID 字段。请先登录 www.youtube.com，再从 Network 面板复制包含完整 Cookie 的请求（Copy as cURL）或 Cookie 请求头。',
    );
  }
}

export function extractYouTubePlaylistId(raw: string): string {
  const s = raw.trim();
  if (!s) return s;
  if (/^channel:/i.test(s)) return s;
  if (/^(watch_later|wl|vlwl)$/i.test(s)) return 'WL';
  if (/^(liked|ll|vlll)$/i.test(s)) return 'LL';
  return extractYouTubeMusicPlaylistId(s);
}

function toYouTubeBrowseId(rawPlaylistId: string): string {
  const canonical = extractYouTubePlaylistId(rawPlaylistId);
  if (canonical.startsWith('VL') || canonical.startsWith('FE')) {
    return canonical;
  }
  return `VL${canonical}`;
}

type JsonObj = Record<string, unknown>;

function isObj(v: unknown): v is JsonObj {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function getText(node: unknown): string {
  if (typeof node === 'string') return node.trim();
  if (!isObj(node)) return '';
  if (typeof node.simpleText === 'string') return node.simpleText.trim();
  if (typeof node.content === 'string') return node.content.trim();
  if (Array.isArray(node.runs)) {
    return node.runs
      .filter(isObj)
      .map((r) => (typeof r.text === 'string' ? r.text : ''))
      .join('')
      .trim();
  }
  return '';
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
  if (isObj(obj.nextContinuationData) && typeof obj.nextContinuationData.continuation === 'string') {
    return obj.nextContinuationData.continuation;
  }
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

function extractThumbnailUrl(node: unknown): string | undefined {
  if (!isObj(node)) return undefined;
  const thumbs = Array.isArray(node.thumbnails)
    ? (node.thumbnails.filter(isObj) as Array<{ url?: string; width?: number }>)
    : [];
  if (thumbs.length === 0) return undefined;
  thumbs.sort((a, b) => (b.width ?? 0) - (a.width ?? 0));
  const raw = thumbs[0]?.url;
  if (!raw) return undefined;
  return raw.startsWith('//') ? `https:${raw}` : raw;
}

function hasOfficialArtistBadge(renderer: JsonObj): boolean {
  const badges = Array.isArray(renderer.ownerBadges) ? renderer.ownerBadges : [];
  for (const badge of badges) {
    if (!isObj(badge)) continue;
    const meta = isObj(badge.metadataBadgeRenderer) ? badge.metadataBadgeRenderer : null;
    if (!meta) continue;
    const style = typeof meta.style === 'string' ? meta.style : '';
    const iconType = isObj(meta.icon) && typeof meta.icon.iconType === 'string' ? meta.icon.iconType : '';
    const tooltip = typeof meta.tooltip === 'string' ? meta.tooltip : '';
    if (
      /VERIFIED_ARTIST|OFFICIAL_ARTIST/i.test(style) ||
      /OFFICIAL_ARTIST_BADGE/i.test(iconType) ||
      /Official Artist Channel|官方音乐人频道/i.test(tooltip)
    ) {
      return true;
    }
  }
  return false;
}

function extractChannelInfo(renderer: JsonObj): { channelName?: string; channelId?: string } {
  const ownerNode =
    renderer.shortBylineText ??
    renderer.ownerText ??
    renderer.longBylineText ??
    renderer.channelTitle;
  const channelName = getText(ownerNode) || undefined;
  let channelId: string | undefined;

  if (isObj(ownerNode) && Array.isArray(ownerNode.runs)) {
    for (const run of ownerNode.runs) {
      if (!isObj(run) || !isObj(run.navigationEndpoint)) continue;
      const browse = isObj(run.navigationEndpoint.browseEndpoint)
        ? run.navigationEndpoint.browseEndpoint
        : null;
      if (browse && typeof browse.browseId === 'string' && browse.browseId.startsWith('UC')) {
        channelId = browse.browseId;
        break;
      }
    }
  }

  return { channelName, channelId };
}

function detectUnavailableVideo(
  title: string,
  renderer: JsonObj,
): {
  availability: 'AVAILABLE' | 'UNAVAILABLE';
  unavailableReason?: DeadTrackReason;
  unavailableDetail?: string;
} {
  const lowerTitle = title.toLowerCase();
  if (
    renderer.isPlayable === false ||
    isObj(renderer.unplayableText) ||
    /^\[(deleted|private)\s+video\]$/i.test(title) ||
    /^(已删除的视频|私享视频|私人视频|不可用的视频)$/.test(title) ||
    lowerTitle === 'deleted video' ||
    lowerTitle === 'private video'
  ) {
    const unplayableMsg = getText(renderer.unplayableText);
    const lowerMsg = unplayableMsg.toLowerCase();
    let unavailableReason: DeadTrackReason = 'UNPLAYABLE';
    if (/copyright|版权/.test(lowerMsg)) {
      unavailableReason = 'COPYRIGHT_REMOVED';
    } else if (/region|country|地区|国家/.test(lowerMsg)) {
      unavailableReason = 'REGION_RESTRICTED';
    } else if (/deleted|removed|private|删除|私享/.test(lowerTitle) || /deleted|removed|private/.test(lowerMsg)) {
      unavailableReason = 'DELETED_OR_PRIVATE';
    }
    return {
      availability: 'UNAVAILABLE',
      unavailableReason,
      unavailableDetail: unplayableMsg || 'YouTube 视频已删除、设为私享或不可播放',
    };
  }
  return { availability: 'AVAILABLE' };
}

interface ParsedYouTubeVideoItem {
  track: CanonicalTrack;
  setVideoId?: string;
}

function parsePlaylistVideoRenderer(renderer: JsonObj): ParsedYouTubeVideoItem | null {
  const videoId = typeof renderer.videoId === 'string' ? renderer.videoId.trim() : '';
  if (!videoId) return null;

  const title = getText(renderer.title) || '[Unavailable video]';
  const { channelName, channelId } = extractChannelInfo(renderer);
  const { availability, unavailableReason, unavailableDetail } = detectUnavailableVideo(
    title,
    renderer,
  );

  const lengthSeconds =
    typeof renderer.lengthSeconds === 'string' || typeof renderer.lengthSeconds === 'number'
      ? Number(renderer.lengthSeconds)
      : NaN;
  const durationMs =
    Number.isFinite(lengthSeconds) && lengthSeconds > 0
      ? Math.round(lengthSeconds * 1000)
      : parseDurationTextToMs(getText(renderer.lengthText));

  const coverUrl = extractThumbnailUrl(renderer.thumbnail);
  const setVideoId =
    typeof renderer.setVideoId === 'string' && renderer.setVideoId.trim()
      ? renderer.setVideoId.trim()
      : undefined;

  const isOfficial =
    hasOfficialArtistBadge(renderer) || isOfficialMusicChannel(channelName);

  return {
    setVideoId,
    track: {
      platform: 'youtube',
      trackId: videoId,
      title,
      artists: channelName ? [channelName] : ['YouTube'],
      durationMs,
      coverUrl,
      externalUrl: `https://www.youtube.com/watch?v=${videoId}`,
      availability,
      unavailableReason,
      unavailableDetail,
      channelName,
      channelId,
      isOfficialChannel: isOfficial,
      videoPartsCount: 1,
    },
  };
}

function extractVideoQualityFromBadges(renderer: JsonObj, isOfficial: boolean): {
  videoHeight?: number;
  videoHasHd?: boolean;
} {
  const badges = Array.isArray(renderer.badges) ? renderer.badges : [];
  let has4k = false;
  let hasHd = false;
  for (const badge of badges) {
    if (!isObj(badge)) continue;
    const meta = isObj(badge.metadataBadgeRenderer) ? badge.metadataBadgeRenderer : null;
    if (!meta) continue;
    const label = typeof meta.label === 'string' ? meta.label.trim() : '';
    if (/\b(4K|8K|2160p)\b/i.test(label)) {
      has4k = true;
      hasHd = true;
    } else if (/^(HD|1080p|720p|HDR)$/i.test(label) || /\bHD\b/i.test(label)) {
      hasHd = true;
    }
  }
  if (has4k) return { videoHeight: 2160, videoHasHd: true };
  if (hasHd || isOfficial) return { videoHasHd: true };
  // Real YouTube videoRenderer carries publishedTimeText/viewCountText; absence of HD/4K badge means SD (<=480p)
  if (renderer.publishedTimeText || renderer.viewCountText) {
    return { videoHasHd: false };
  }
  return {};
}

function parseViewCountText(raw: string): number | undefined {
  const cleaned = raw.trim().replace(/,/g, '');
  if (!cleaned) return undefined;
  // Chinese units: "128.5万次观看", "1.2亿次观看"
  const zhMatch = cleaned.match(/(\d+(?:\.\d+)?)\s*([万萬亿億])/);
  if (zhMatch?.[1] && zhMatch[2]) {
    const val = Number(zhMatch[1]);
    const mult = zhMatch[2] === '亿' || zhMatch[2] === '億' ? 100_000_000 : 10_000;
    return Number.isFinite(val) ? Math.round(val * mult) : undefined;
  }
  // English compact units: "1.2M views", "458K views", "2.1B views"
  const compactMatch = cleaned.match(/(\d+(?:\.\d+)?)\s*([KMB])\b/i);
  if (compactMatch?.[1] && compactMatch[2]) {
    const val = Number(compactMatch[1]);
    const unit = compactMatch[2].toUpperCase();
    const mult = unit === 'B' ? 1_000_000_000 : unit === 'M' ? 1_000_000 : 1_000;
    return Number.isFinite(val) ? Math.round(val * mult) : undefined;
  }
  // Plain integer: "123456 views", "54321 次观看"
  const plainMatch = cleaned.match(/(\d+)/);
  if (plainMatch?.[1]) {
    const val = Number(plainMatch[1]);
    return Number.isFinite(val) ? Math.round(val) : undefined;
  }
  return undefined;
}

function parseVideoRenderer(renderer: JsonObj): CanonicalTrack | null {
  const videoId = typeof renderer.videoId === 'string' ? renderer.videoId.trim() : '';
  if (!videoId) return null;

  const title = getText(renderer.title);
  if (!title) return null;

  const { channelName, channelId } = extractChannelInfo(renderer);
  const durationMs = parseDurationTextToMs(getText(renderer.lengthText));
  const coverUrl = extractThumbnailUrl(renderer.thumbnail);
  const isOfficial =
    hasOfficialArtistBadge(renderer) || isOfficialMusicChannel(channelName);
  const quality = extractVideoQualityFromBadges(renderer, isOfficial);
  const videoViewCount = parseViewCountText(
    getText(renderer.viewCountText) || getText(renderer.shortViewCountText),
  );

  return {
    platform: 'youtube',
    trackId: videoId,
    title,
    artists: channelName ? [channelName] : ['YouTube'],
    durationMs,
    coverUrl,
    externalUrl: `https://www.youtube.com/watch?v=${videoId}`,
    availability: 'AVAILABLE',
    channelName,
    channelId,
    isOfficialChannel: isOfficial,
    videoPartsCount: 1,
    ...(quality.videoHeight ? { videoHeight: quality.videoHeight } : {}),
    ...(quality.videoHasHd !== undefined ? { videoHasHd: quality.videoHasHd } : {}),
    ...(videoViewCount !== undefined ? { videoViewCount } : {}),
  };
}

function parseVideoCountText(text: string, allowBareNumber = false): number | undefined {
  const cleaned = text.trim();
  if (!cleaned) return undefined;
  if (/^(no\s+videos?|没有视频|沒有影片|0\s*(?:videos?|个视频|個影片))$/i.test(cleaned)) {
    return 0;
  }
  const withUnit = cleaned.match(/([\d,]+)\s*(?:videos?|个视频|個影片|本の動画|개|首)/i);
  if (withUnit?.[1]) {
    const n = Number(withUnit[1].replace(/,/g, ''));
    return Number.isFinite(n) ? n : undefined;
  }
  if (allowBareNumber) {
    // Reject duration-like badges (e.g. "3:45")
    if (cleaned.includes(':')) return undefined;
    const bare = cleaned.match(/^([\d,]+)$/);
    if (bare?.[1]) {
      const n = Number(bare[1].replace(/,/g, ''));
      return Number.isFinite(n) ? n : undefined;
    }
  }
  return undefined;
}

function extractLockupPlaylistCountAndCover(vm: JsonObj): {
  trackCount?: number;
  coverUrl?: string;
} {
  let trackCount: number | undefined;
  let coverUrl: string | undefined;

  if (isObj(vm.contentImage)) {
    const badgeNodes: JsonObj[] = [];
    collectByKey(vm.contentImage, 'thumbnailBadgeViewModel', badgeNodes);
    collectByKey(vm.contentImage, 'badgeViewModel', badgeNodes);
    for (const badge of badgeNodes) {
      const badgeText = getText(badge.text);
      const parsed = parseVideoCountText(badgeText, true);
      if (parsed !== undefined) {
        trackCount = parsed;
        break;
      }
    }

    const thumbVms: JsonObj[] = [];
    collectByKey(vm.contentImage, 'thumbnailViewModel', thumbVms);
    for (const tvm of thumbVms) {
      if (isObj(tvm.image) && Array.isArray(tvm.image.sources)) {
        const sources = tvm.image.sources.filter(
          (s): s is JsonObj => isObj(s) && typeof s.url === 'string' && s.url.trim().length > 0,
        );
        if (sources.length > 0) {
          sources.sort((a, b) => Number(b.width ?? 0) - Number(a.width ?? 0));
          coverUrl = String(sources[0]!.url).trim();
          break;
        }
      }
    }
  }

  if (trackCount === undefined && isObj(vm.metadata)) {
    const metadataParts: JsonObj[] = [];
    collectByKey(vm.metadata, 'metadataParts', metadataParts);
    // metadataParts is an array of objects; collect all `text` fields inside vm.metadata
    const textObjs: JsonObj[] = [];
    collectByKey(vm.metadata, 'text', textObjs);
    for (const txt of textObjs) {
      const val = getText(txt);
      const parsed = parseVideoCountText(val, false);
      if (parsed !== undefined) {
        trackCount = parsed;
        break;
      }
    }
  }

  return { trackCount, coverUrl };
}

function parsePlaylistRenderer(renderer: JsonObj): PlaylistSummary | null {
  const rawId =
    typeof renderer.playlistId === 'string'
      ? renderer.playlistId.trim()
      : isObj(renderer.navigationEndpoint) &&
          isObj(renderer.navigationEndpoint.browseEndpoint) &&
          typeof renderer.navigationEndpoint.browseEndpoint.browseId === 'string'
        ? extractYouTubePlaylistId(renderer.navigationEndpoint.browseEndpoint.browseId)
        : '';

  if (!rawId) return null;

  const name = getText(renderer.title);
  if (!name && rawId !== 'WL' && rawId !== 'LL') return null;

  const countText =
    getText(renderer.videoCountText) ||
    getText(renderer.videoCountShortText) ||
    getText(renderer.videoCount);
  const trackCount = parseVideoCountText(countText, true);

  let coverUrl = extractThumbnailUrl(renderer.thumbnail);
  if (!coverUrl && Array.isArray(renderer.thumbnails) && isObj(renderer.thumbnails[0])) {
    coverUrl = extractThumbnailUrl(renderer.thumbnails[0]);
  }

  return {
    id: rawId,
    name: name || rawId,
    ...(trackCount !== undefined ? { trackCount } : {}),
    coverUrl,
    isPublic: rawId !== 'WL' && rawId !== 'LL',
    editable: true,
  };
}

function parseLockupPlaylistViewModel(vm: JsonObj): PlaylistSummary | null {
  const contentId = typeof vm.contentId === 'string' ? vm.contentId.trim() : '';
  const contentType = typeof vm.contentType === 'string' ? vm.contentType : '';
  if (!contentId || (contentType && !/PLAYLIST/i.test(contentType))) return null;
  const canonicalId = extractYouTubePlaylistId(contentId);
  if (!canonicalId) return null;

  const metadata = isObj(vm.metadata) && isObj(vm.metadata.lockupMetadataViewModel)
    ? vm.metadata.lockupMetadataViewModel
    : null;
  const title = metadata ? getText(metadata.title) : '';
  if (!title && canonicalId !== 'WL' && canonicalId !== 'LL') return null;

  const { trackCount, coverUrl } = extractLockupPlaylistCountAndCover(vm);

  return {
    id: canonicalId,
    name: title || canonicalId,
    ...(trackCount !== undefined ? { trackCount } : {}),
    ...(coverUrl ? { coverUrl } : {}),
    isPublic: canonicalId !== 'WL' && canonicalId !== 'LL',
    editable: true,
  };
}

export class YouTubeAdapter implements MusicPlatformAdapter<YouTubeCredentials> {
  readonly platform = 'youtube' as const;
  private readonly limiter = new MinIntervalLimiter(
    process.env.VITEST ? 0 : 350,
    process.env.VITEST ? 0 : 300,
  );
  private readonly browseLimiter = new MinIntervalLimiter(
    process.env.VITEST ? 0 : 180,
    process.env.VITEST ? 0 : 120,
  );
  private readonly rateLimitedUntil = new Map<string, number>();
  private readonly inflightPlaylistReads = new Map<string, Promise<CanonicalTrack[]>>();

  private async requestInnerTube<T>(
    account: AccountContext<YouTubeCredentials>,
    endpoint: string,
    payload: Record<string, unknown>,
    options: { requireAuth?: boolean; queryParams?: Record<string, string> } = {},
    rateLimitAttempt = 0,
  ): Promise<T> {
    const blockedUntil = this.rateLimitedUntil.get(account.id);
    if (blockedUntil && Date.now() < blockedUntil) {
      const waitSec = Math.ceil((blockedUntil - Date.now()) / 1000);
      throw new RateLimitError(
        'youtube',
        waitSec,
        `YouTube 当前处于限流冷却期，请在 ${waitSec} 秒后重试`,
      );
    }

    const creds = account.credentials;
    const isCookieMode = creds.mode === 'cookie';
    if (options.requireAuth && !isCookieMode) {
      throw new Error(
        '当前 YouTube 账号为公开列表只读模式，无法写入稍后观看或私人播放列表，请切换为 Cookie 登录模式',
      );
    }

    if (endpoint === 'browse') {
      await this.browseLimiter.wait();
    } else {
      await this.limiter.wait();
    }

    const headers: Record<string, string> = {
      'User-Agent': YT_USER_AGENT,
      Origin: YT_ORIGIN,
      Referer: `${YT_ORIGIN}/`,
      'X-Origin': YT_ORIGIN,
      'Content-Type': 'application/json',
      'Accept-Language': `${creds.language || 'zh-CN'},zh;q=0.9,en;q=0.8`,
    };

    if (isCookieMode && creds.cookie) {
      const sapisid = extractSapisidFromCookie(creds.cookie);
      if (!sapisid) {
        throw new Error('YouTube Cookie 缺少 SAPISID 字段，请重新从 www.youtube.com 复制 Cookie 或 cURL');
      }
      headers.Cookie = creds.cookie;
      headers.Authorization = buildYouTubeAuthorizationHeader(creds.cookie, YT_ORIGIN);
      headers['X-Goog-AuthUser'] = creds.authUser || '0';
      if (creds.visitorId) headers['X-Goog-Visitor-Id'] = creds.visitorId;
      if (creds.pageId) headers['X-Goog-PageId'] = creds.pageId;
    }

    const qs = new URLSearchParams({ prettyPrint: 'false', ...(options.queryParams ?? {}) });
    const url = `${getYouTubeApiBase()}/${endpoint}?${qs.toString()}`;

    const body = {
      context: {
        client: {
          clientName: 'WEB',
          clientVersion: buildWebClientVersion(),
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
      await persistRotatedYouTubeCookies(account, res, 'youtube');
    }

    if (res.status === 429) {
      const retryHeader = Number(res.headers.get('Retry-After') ?? '');
      if (rateLimitAttempt < 1 && Number.isFinite(retryHeader) && retryHeader > 0 && retryHeader <= 30) {
        if (!process.env.VITEST) {
          syncEventBus.emit({
            type: 'track_processed',
            message: `YouTube 触发限流 (HTTP 429)，等待 ${retryHeader} 秒后自动重试...`,
            timestamp: Date.now(),
          });
        }
        await new Promise((r) => setTimeout(r, process.env.VITEST ? 20 : retryHeader * 1000));
        return this.requestInnerTube<T>(account, endpoint, payload, options, rateLimitAttempt + 1);
      }
      const retryAfterSec = Math.max(30, Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : 60);
      this.rateLimitedUntil.set(account.id, Date.now() + (retryAfterSec + 5) * 1000);
      throw new RateLimitError(
        'youtube',
        retryAfterSec,
        `YouTube 触发限流 (HTTP 429)，请等待约 ${retryAfterSec} 秒后再试`,
      );
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `YouTube 鉴权失败 (HTTP ${res.status})：Cookie 可能已过期，请重新从 www.youtube.com 复制 Cookie 或 cURL`,
      );
    }

    if (!res.ok) {
      if (res.status === 502 || res.status === 503 || res.status === 504) {
        throw new Error(
          `YouTube 上游服务响应超时或暂不可用 (HTTP ${res.status})，列表较大时可能偶发，请稍后重试`,
        );
      }
      const errText = await res.text();
      throw new Error(`YouTube API HTTP ${res.status}: ${errText.slice(0, 240)}`);
    }

    return (await res.json()) as T;
  }

  async checkAuthHealth(account: AccountContext<YouTubeCredentials>): Promise<AuthHealth> {
    if (account.credentials.mode === 'oauth') {
      return checkYouTubeOAuthHealth(account);
    }
    if (account.credentials.mode === 'public_only') {
      return {
        status: 'ACTIVE',
        storefront: (account.credentials.region || account.storefront || 'US').toUpperCase(),
        message: '公开播放列表只读模式（如需写入稍后观看/自建列表请使用 Cookie 模式）',
      };
    }

    if (!account.credentials.cookie || !extractSapisidFromCookie(account.credentials.cookie)) {
      return {
        status: 'EXPIRED',
        message: 'Cookie 缺少 SAPISID 字段，请从 www.youtube.com 重新复制 Cookie 或 cURL',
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
          message: 'YouTube Cookie 已失效或未登录，请重新复制 Cookie / cURL',
        };
      }

      const accountName = getText(header.accountName) || 'YouTube User';
      const channelHandle = getText(header.channelHandle);
      const label = channelHandle ? `${accountName} (${channelHandle})` : accountName;
      return {
        status: 'ACTIVE',
        storefront: (account.credentials.region || account.storefront || 'US').toUpperCase(),
        message: `Cookie 有效：已登录 ${label}（支持稍后观看与自建播放列表读写）`,
      };
    } catch (err) {
      return {
        status: 'EXPIRED',
        message: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async listUserPlaylists(account: AccountContext<YouTubeCredentials>): Promise<PlaylistSummary[]> {
    if (account.credentials.mode === 'oauth') {
      return listYouTubeOAuthPlaylists(account);
    }
    if (account.credentials.mode === 'public_only') {
      return [];
    }

    const playlists: PlaylistSummary[] = [
      {
        id: 'WL',
        name: '稍后观看 (Watch Later)',
        description: 'YouTube 内置稍后观看列表',
        isPublic: false,
        editable: true,
      },
      {
        id: 'LL',
        name: '赞过的视频 (Liked Videos)',
        description: 'YouTube 赞过的视频列表（仅建议作为源读取，不推荐作为目标批量点赞）',
        isPublic: false,
        editable: false,
      },
    ];
    const byId = new Map<string, PlaylistSummary>(playlists.map((p) => [p.id, p]));

    const upsertPlaylist = (pl: PlaylistSummary | null) => {
      if (!pl) return;
      const existing = byId.get(pl.id);
      if (existing) {
        if (typeof pl.trackCount === 'number' && existing.trackCount === undefined) {
          existing.trackCount = pl.trackCount;
        }
        if (pl.coverUrl && !existing.coverUrl) {
          existing.coverUrl = pl.coverUrl;
        }
        return;
      }
      byId.set(pl.id, pl);
      playlists.push(pl);
    };

    const collectPlaylists = (payload: JsonObj) => {
      for (const key of ['gridPlaylistRenderer', 'playlistRenderer', 'compactPlaylistRenderer']) {
        const nodes: JsonObj[] = [];
        collectByKey(payload, key, nodes);
        for (const node of nodes) {
          upsertPlaylist(parsePlaylistRenderer(node));
        }
      }

      const lockups: JsonObj[] = [];
      collectByKey(payload, 'lockupViewModel', lockups);
      for (const vm of lockups) {
        upsertPlaylist(parseLockupPlaylistViewModel(vm));
      }
    };

    try {
      const data = await this.requestInnerTube<JsonObj>(
        account,
        'browse',
        { browseId: 'FEplaylist_aggregation' },
        { requireAuth: true },
      );
      collectPlaylists(data);
    } catch {
      // Fall back to FElibrary if playlist_aggregation is unavailable
    }

    if (playlists.length <= 2) {
      try {
        const libData = await this.requestInnerTube<JsonObj>(
          account,
          'browse',
          { browseId: 'FElibrary' },
          { requireAuth: true },
        );
        collectPlaylists(libData);
      } catch {
        // Keep built-in WL & LL even if library browse fails
      }
    }

    return playlists;
  }

  private async fetchPlaylistItemsWithSetIds(
    account: AccountContext<YouTubeCredentials>,
    playlistId: string,
    maxItems?: number,
  ): Promise<ParsedYouTubeVideoItem[]> {
    const browseId = toYouTubeBrowseId(playlistId);
    const data = await this.requestInnerTube<JsonObj>(account, 'browse', { browseId });

    const items: ParsedYouTubeVideoItem[] = [];
    const seenKeys = new Set<string>();

    const collectFromPayload = (payload: JsonObj) => {
      const rows: JsonObj[] = [];
      collectByKey(payload, 'playlistVideoRenderer', rows);
      for (const row of rows) {
        const parsed = parsePlaylistVideoRenderer(row);
        if (!parsed) continue;
        const dedupKey = parsed.setVideoId ? `${parsed.track.trackId}:${parsed.setVideoId}` : parsed.track.trackId;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
        items.push(parsed);
        if (maxItems && items.length >= maxItems) break;
      }
    };

    collectFromPayload(data);

    let continuation = extractContinuationToken(data);
    let pages = 0;
    while (continuation && pages < 100 && (!maxItems || items.length < maxItems)) {
      pages++;
      let nextData: JsonObj;
      try {
        nextData = await this.requestInnerTube<JsonObj>(account, 'browse', { continuation });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const isTransient = /(?:502|503|504|timeout|aborted|ECONNRESET|socket)/i.test(msg);
        if (!isTransient) throw err;
        await new Promise((r) => setTimeout(r, process.env.VITEST ? 10 : 2000));
        nextData = await this.requestInnerTube<JsonObj>(account, 'browse', { continuation });
      }
      const before = items.length;
      collectFromPayload(nextData);
      const nextToken = extractContinuationToken(nextData);
      if (!nextToken || nextToken === continuation || items.length === before) break;
      continuation = nextToken;
    }

    return items;
  }

  async resolveChannelInfo(
    account: AccountContext<YouTubeCredentials>,
    rawInput: string,
  ): Promise<{
    channelId: string;
    name: string;
    handle?: string;
    avatarUrl?: string;
    isOfficial: boolean;
  }> {
    const extracted = extractYouTubeChannelFromInput(rawInput);
    let channelId = extracted.channelId;
    let handle = extracted.handle;

    if (!channelId && extracted.url) {
      const resolved = await this.requestInnerTube<JsonObj>(account, 'navigation/resolve_url', {
        url: extracted.url,
      });
      const ep = isObj(resolved.endpoint) ? resolved.endpoint : null;
      const browse = ep && isObj(ep.browseEndpoint) ? ep.browseEndpoint : null;
      if (browse && typeof browse.browseId === 'string' && browse.browseId.startsWith('UC')) {
        channelId = browse.browseId;
      }
    }

    if (!channelId) {
      // Search channels by name (sp = EgIQAg== filters to Channels)
      const searchRes = await this.requestInnerTube<JsonObj>(account, 'search', {
        query: rawInput.trim(),
        params: 'EgIQAg%3D%3D',
      });
      const channels: JsonObj[] = [];
      collectByKey(searchRes, 'channelRenderer', channels);
      const top = channels[0];
      if (top && typeof top.channelId === 'string' && top.channelId.startsWith('UC')) {
        const name = getText(top.title) || rawInput.trim();
        const avatarUrl = extractThumbnailUrl(top.thumbnail);
        const ownerHandle = getText(top.subscriberCountText).startsWith('@')
          ? getText(top.subscriberCountText)
          : undefined;
        return {
          channelId: top.channelId,
          name,
          handle: ownerHandle,
          avatarUrl,
          isOfficial: hasOfficialArtistBadge(top) || isOfficialMusicChannel(name),
        };
      }
      throw new Error(`未找到 YouTube 频道「${rawInput.trim()}」，请尝试粘贴频道主页链接或 @handle`);
    }

    // Fetch channel metadata via browse
    try {
      const browseData = await this.requestInnerTube<JsonObj>(account, 'browse', {
        browseId: channelId,
      });
      const metaList: JsonObj[] = [];
      collectByKey(browseData, 'channelMetadataRenderer', metaList);
      const meta = metaList[0];
      const name =
        (meta && typeof meta.title === 'string' && meta.title.trim()) ||
        handle ||
        channelId;
      const avatarUrl = meta ? extractThumbnailUrl(meta.avatar) : undefined;
      const vanity = meta && typeof meta.vanityChannelUrl === 'string' ? meta.vanityChannelUrl : '';
      const handleMatch = /youtube\.com\/(@[A-Za-z0-9._-]+)/i.exec(vanity);
      return {
        channelId,
        name,
        handle: handle || handleMatch?.[1],
        avatarUrl,
        isOfficial: isOfficialMusicChannel(name),
      };
    } catch {
      return {
        channelId,
        name: handle || channelId,
        handle,
        isOfficial: isOfficialMusicChannel(handle || channelId),
      };
    }
  }

  async getChannelUploads(
    account: AccountContext<YouTubeCredentials>,
    channelId: string,
    limit = 20,
  ): Promise<CanonicalTrack[]> {
    const uploadsPlaylistId = channelId.startsWith('UC')
      ? `UU${channelId.slice(2)}`
      : channelId;
    if (account.credentials.mode === 'oauth') {
      const items = await getYouTubeOAuthPlaylistTracks(account, uploadsPlaylistId, 'youtube', {
        maxItems: limit,
      });
      return items.map((item) => item.track);
    }
    const items = await this.fetchPlaylistItemsWithSetIds(account, uploadsPlaylistId, limit);
    return items.map((item) => item.track);
  }

  async getPlaylistFingerprint(
    account: AccountContext<YouTubeCredentials>,
    playlistId: string,
  ): Promise<string | null> {
    const tracks = await this.getPlaylistTracks(account, playlistId);
    return computeTrackListFingerprint(tracks.map((t) => t.trackId));
  }

  async getPlaylistTracks(
    account: AccountContext<YouTubeCredentials>,
    playlistId: string,
  ): Promise<CanonicalTrack[]> {
    const creatorFeed = parseCreatorFeedPlaylistId(playlistId);
    if (creatorFeed && creatorFeed.platform === 'youtube') {
      return this.getChannelUploads(account, creatorFeed.creatorId, creatorFeed.limit);
    }

    const readKey = `${account.id}:${account.credentials.mode}:${extractYouTubePlaylistId(playlistId)}`;
    const inflight = this.inflightPlaylistReads.get(readKey);
    if (inflight) {
      return inflight;
    }

    const promise = (async () => {
      if (account.credentials.mode === 'oauth') {
        const items = await getYouTubeOAuthPlaylistTracks(account, playlistId, 'youtube');
        return items.map((item) => item.track);
      }
      const items = await this.fetchPlaylistItemsWithSetIds(account, playlistId);
      return items.map((item) => item.track);
    })().finally(() => {
      if (this.inflightPlaylistReads.get(readKey) === promise) {
        this.inflightPlaylistReads.delete(readKey);
      }
    });

    this.inflightPlaylistReads.set(readKey, promise);
    return promise;
  }

  async searchByIsrc(): Promise<Map<string, CanonicalTrack[]>> {
    return new Map();
  }

  private async searchRawVideos(
    account: AccountContext<YouTubeCredentials>,
    keyword: string,
    limit: number,
  ): Promise<CanonicalTrack[]> {
    const data = await this.requestInnerTube<JsonObj>(account, 'search', {
      query: keyword,
      params: YT_SEARCH_VIDEOS_PARAMS,
    });

    const renderers: JsonObj[] = [];
    collectByKey(data, 'videoRenderer', renderers);
    const results: CanonicalTrack[] = [];
    const seen = new Set<string>();

    for (const r of renderers) {
      const track = parseVideoRenderer(r);
      if (!track || seen.has(track.trackId)) continue;
      seen.add(track.trackId);
      results.push(track);
      if (results.length >= limit) break;
    }
    return results;
  }

  async searchTracks(
    account: AccountContext<YouTubeCredentials>,
    query: SearchQuery,
  ): Promise<CanonicalTrack[]> {
    const limit = Math.min(20, Math.max(1, query.limit ?? 10));
    const baseQuery = (
      query.rawQuery || [query.title, ...(query.artists ?? [])].filter(Boolean).join(' ')
    ).trim();
    if (!baseQuery) return [];

    const collected: CanonicalTrack[] = [];
    const seen = new Set<string>();
    const pushUnique = (tracks: CanonicalTrack[]) => {
      for (const t of tracks) {
        if (seen.has(t.trackId)) continue;
        seen.add(t.trackId);
        collected.push(t);
      }
    };

    const videoOpts = query.videoOptions;
    const preferredCreators = (videoOpts?.preferredCreators ?? []).filter(
      (c) => !c.platform || c.platform === 'youtube',
    );

    // 1. Targeted search with preferred channels (in explicit priority order)
    for (const creator of preferredCreators.slice(0, 4)) {
      if (collected.length >= limit) break;
      try {
        const res = await this.searchRawVideos(account, `${baseQuery} ${creator.name}`, 5);
        pushUnique(res);
      } catch {
        // continue to general search
      }
    }

    // 2. Content-priority aware search:
    // On YouTube, clean "Artist Title" reliably surfaces official artist/label MVs and "- Topic" studio audio together.
    // Previously appending "Official Audio" in STUDIO_AUDIO mode hid official MVs completely.
    const priorities = resolveVideoContentPriorities(videoOpts);
    const liveOnly =
      priorities.length === 1 && priorities[0] === 'LIVE_PERFORMANCE';
    const mvOnly =
      priorities.length === 1 && priorities[0] === 'OFFICIAL_MV';

    if (liveOnly) {
      if (collected.length < limit) {
        const res = await this.searchRawVideos(account, `${baseQuery} Live`.trim(), limit);
        pushUnique(res);
      }
      if (collected.length < Math.min(4, limit)) {
        try {
          const res = await this.searchRawVideos(account, baseQuery, limit);
          pushUnique(res);
        } catch {
          // ignore fallback error
        }
      }
    } else if (mvOnly) {
      if (collected.length < limit) {
        const res = await this.searchRawVideos(account, `${baseQuery} Official MV`.trim(), limit);
        pushUnique(res);
      }
      const hasOfficialHit = collected.some((c) => Boolean(c.isOfficialChannel));
      if (!hasOfficialHit || collected.length < Math.min(4, limit)) {
        try {
          const res = await this.searchRawVideos(account, baseQuery, limit);
          pushUnique(res);
        } catch {
          // ignore fallback error
        }
      }
    } else {
      // Coexisting priorities (e.g. OFFICIAL_MV + STUDIO_AUDIO) or STUDIO_AUDIO / ANY:
      // Always run the clean query first so Official MVs and Official Topic Audio both enter the candidate pool!
      if (collected.length < limit) {
        const res = await this.searchRawVideos(account, baseQuery, limit);
        pushUnique(res);
      }
      // If #1 priority is LIVE_PERFORMANCE (coexisting with MV/Studio), also enrich with Live query
      if (priorities[0] === 'LIVE_PERFORMANCE' && collected.length < limit) {
        try {
          const res = await this.searchRawVideos(account, `${baseQuery} Live`.trim(), 6);
          pushUnique(res);
        } catch {
          // ignore fallback error
        }
      } else if (
        priorities[0] === 'STUDIO_AUDIO' &&
        !collected.some((c) => Boolean(c.isOfficialChannel)) &&
        collected.length < limit
      ) {
        try {
          const res = await this.searchRawVideos(account, `${baseQuery} Official Audio`.trim(), 6);
          pushUnique(res);
        } catch {
          // ignore fallback error
        }
      }
    }

    return collected.slice(0, limit);
  }

  async addTracks(
    account: AccountContext<YouTubeCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const canonicalId = extractYouTubePlaylistId(playlistId);
    const uniqueIds = Array.from(new Set(trackIds.map((id) => id.trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return;

    if (account.credentials.mode === 'oauth') {
      await addYouTubeOAuthTracks(account, canonicalId, uniqueIds);
      return;
    }

    if (canonicalId === 'LL') {
      for (const videoId of uniqueIds) {
        const res = await this.requestInnerTube<JsonObj>(
          account,
          'like/like',
          { target: { videoId } },
          { requireAuth: true },
        );
        if (isInnerTubeLoggedOut(res)) {
          throw new Error(
            'YouTube Cookie 已过期（Google 检测到未登录状态）。建议在浏览器无痕窗口登录 www.youtube.com 复制 cURL 后直接关闭无痕窗口，并在「账号管理」更新凭证。',
          );
        }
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
          'YouTube Cookie 已过期（Google 检测到未登录状态）。建议在浏览器无痕窗口登录 www.youtube.com 复制 cURL 后直接关闭无痕窗口（不要点退出登录），并在「账号管理」更新凭证。',
        );
      }

      if (typeof data.status === 'string' && data.status !== 'STATUS_SUCCEEDED') {
        const detail = extractInnerTubeErrorDetail(data);
        throw new Error(
          `YouTube 写入播放列表失败 (${data.status})${detail ? `：${detail}` : '：请确认该列表存在、可编辑且 Cookie 有效'}`,
        );
      }
    }
  }

  async removeTracks(
    account: AccountContext<YouTubeCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const canonicalId = extractYouTubePlaylistId(playlistId);
    const targetSet = new Set(trackIds.map((id) => id.trim()).filter(Boolean));
    if (targetSet.size === 0) return;

    if (account.credentials.mode === 'oauth') {
      await removeYouTubeOAuthTracks(account, canonicalId, Array.from(targetSet), 'youtube');
      return;
    }

    if (canonicalId === 'LL') {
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
      if (isInnerTubeLoggedOut(data)) {
        throw new Error('YouTube Cookie 已过期（Google 检测到未登录状态），请更新凭证');
      }
      if (typeof data.status === 'string' && data.status !== 'STATUS_SUCCEEDED') {
        const detail = extractInnerTubeErrorDetail(data);
        throw new Error(`YouTube 移除视频失败 (${data.status})${detail ? `：${detail}` : ''}`);
      }
    }
  }

  async createPlaylist(
    account: AccountContext<YouTubeCredentials>,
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

    if (isInnerTubeLoggedOut(data)) {
      throw new Error(
        'YouTube Cookie 已过期（Google 检测到未登录状态），请在「账号管理」更新 Cookie 后重试',
      );
    }

    if (!data.playlistId) {
      throw new Error('YouTube 新建播放列表失败：未返回列表 ID，请检查 Cookie 是否有效');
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

export interface YouTubeVideoMusicMetadata {
  musicAttribution?: string;
  videoZone?: string;
  tags?: string[];
}

const ytMusicMetaCache = new Map<string, { data: YouTubeVideoMusicMetadata | null; ts: number }>();
const YT_MUSIC_META_CACHE_TTL_MS = 60 * 60 * 1000;

function asObj(v: unknown): JsonObj | undefined {
  return isObj(v) ? v : undefined;
}

/**
 * Extracts YouTube's bottom "Music in this video / 音乐" Content ID attribution card
 * (videoAttributeViewModel inside horizontalCardListRenderer, legacy metadataRowRenderer,
 * and auto-generated "Provided to YouTube by" descriptions) from an InnerTube /next payload.
 */
export function extractYouTubeNextMusicMetadata(payload: JsonObj): YouTubeVideoMusicMetadata | null {
  let musicAttribution: string | undefined;
  let videoZone: string | undefined;
  const tags: string[] = [];

  // 1) Modern structured description horizontalCardListRenderer (e.g. "音乐 · 1 首歌曲" -> videoAttributeViewModel)
  const cardLists: JsonObj[] = [];
  collectByKey(payload, 'horizontalCardListRenderer', cardLists);
  for (const list of cardLists) {
    const header = asObj(list.header);
    const richHeader = asObj(header?.richListHeaderRenderer ?? header?.carouselHeaderRenderer);
    const headerTitle = getText(richHeader?.title).trim();
    const headerSubtitle = getText(richHeader?.subtitle).trim();
    const headerCombined = `${headerTitle} ${headerSubtitle}`.trim();

    // Skip "提及的人员 / People mentioned / Products" carousels
    if (/人员|提及|people|featured|product|商品|merch/i.test(headerCombined)) {
      continue;
    }

    const headerIsMusic =
      /\bmusic\b|音乐|歌曲|\bsongs?\b|音频/i.test(headerCombined) ||
      asObj(richHeader?.icon)?.iconType === 'MUSIC_NOTE';

    const cards = Array.isArray(list.cards) ? list.cards : [];
    for (const rawCard of cards) {
      const vm = asObj(asObj(rawCard)?.videoAttributeViewModel);
      if (!vm) continue;
      const songTitle = (typeof vm.title === 'string' ? vm.title : getText(vm.title)).trim();
      const artist = (typeof vm.subtitle === 'string' ? vm.subtitle : getText(vm.subtitle)).trim();
      const album = (
        typeof vm.secondarySubtitle === 'string'
          ? vm.secondarySubtitle
          : getText(vm.secondarySubtitle)
      ).trim();
      const imageStyle = typeof vm.imageStyle === 'string' ? vm.imageStyle : '';
      const looksLikeMusicCard =
        headerIsMusic ||
        (imageStyle === 'VIDEO_ATTRIBUTE_IMAGE_STYLE_SQUARE' && Boolean(songTitle && (artist || album)));

      if (looksLikeMusicCard && songTitle) {
        musicAttribution = artist ? `${songTitle} - ${artist}` : songTitle;
        videoZone = 'Music';
        break;
      }
    }
    if (musicAttribution) break;
  }

  // 2) Legacy metadataRowContainerRenderer ("Song" / "Artist" / "Licensed to YouTube by")
  if (!musicAttribution) {
    const rows: JsonObj[] = [];
    collectByKey(payload, 'metadataRowRenderer', rows);
    let songRow = '';
    let artistRow = '';
    let licensedMusic = false;
    for (const row of rows) {
      const label = getText(row.title).trim().toLowerCase();
      const contents = Array.isArray(row.contents)
        ? row.contents.map((c) => getText(c).trim()).filter(Boolean).join(', ')
        : '';
      if (!contents) continue;
      if (/^(song|歌曲|music|音乐)$/.test(label)) {
        songRow = contents;
      } else if (/^(artist|艺人|音乐人|歌手)$/.test(label)) {
        artistRow = contents;
      } else if (/licensed to youtube|授权给 youtube|音乐授权/.test(label)) {
        licensedMusic = true;
      }
    }
    if (songRow) {
      musicAttribution = artistRow ? `${songRow} - ${artistRow}` : songRow;
      videoZone = 'Music';
    } else if (licensedMusic) {
      musicAttribution = 'YouTube Licensed Music';
      videoZone = 'Music';
    }
  }

  // 3) Auto-generated "Provided to YouTube by ..." description (official audio art tracks)
  if (!musicAttribution) {
    const descNodes: JsonObj[] = [];
    collectByKey(payload, 'attributedDescription', descNodes);
    for (const d of descNodes) {
      const content = typeof d.content === 'string' ? d.content : '';
      const providedMatch = content.match(/Provided to YouTube by ([^\n]{2,80})/i);
      if (providedMatch?.[1]) {
        musicAttribution = `Provided by ${providedMatch[1].trim()}`;
        videoZone = 'Music';
        break;
      }
      if (/Auto-generated by YouTube\./i.test(content) && /℗|Released on:/i.test(content)) {
        musicAttribution = 'YouTube Official Art Track';
        videoZone = 'Music';
        break;
      }
    }
  }

  // 4) Extract hashtags from description/superTitle if present
  const primaryInfos: JsonObj[] = [];
  collectByKey(payload, 'videoPrimaryInfoRenderer', primaryInfos);
  for (const info of primaryInfos) {
    const superTitle = getText(info.superTitleLink);
    const hashMatches = superTitle.match(/#[^\s#]{2,30}/g);
    if (hashMatches) {
      for (const h of hashMatches) {
        const clean = h.slice(1).trim();
        if (clean && !tags.includes(clean)) tags.push(clean);
      }
    }
  }

  if (!musicAttribution && !videoZone && tags.length === 0) {
    return null;
  }
  return {
    ...(musicAttribution ? { musicAttribution } : {}),
    ...(videoZone ? { videoZone } : {}),
    ...(tags.length > 0 ? { tags: tags.slice(0, 10) } : {}),
  };
}

/**
 * Lightweight, 0-quota public InnerTube /next probe that retrieves YouTube's bottom
 * "Music in this video" attribution card and hashtags for ambiguous videos.
 */
export async function inspectYouTubeVideoMusicMetadata(
  videoId: string,
): Promise<YouTubeVideoMusicMetadata | null> {
  const trimmed = videoId.trim();
  if (!/^[A-Za-z0-9_-]{11}$/.test(trimmed)) return null;

  const cached = ytMusicMetaCache.get(trimmed);
  if (cached && Date.now() - cached.ts < YT_MUSIC_META_CACHE_TTL_MS) {
    return cached.data;
  }

  const base = getYouTubeApiBase();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(`${base}/next?prettyPrint=false`, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': YT_USER_AGENT,
          Origin: YT_ORIGIN,
          Referer: `${YT_ORIGIN}/watch?v=${trimmed}`,
          'X-YouTube-Client-Name': '1',
          'X-YouTube-Client-Version': buildWebClientVersion(),
        },
        body: JSON.stringify({
          context: {
            client: {
              clientName: 'WEB',
              clientVersion: buildWebClientVersion(),
              hl: 'zh-CN',
              gl: 'US',
            },
          },
          videoId: trimmed,
        }),
      });
      if (!res.ok) {
        ytMusicMetaCache.set(trimmed, { data: null, ts: Date.now() });
        return null;
      }
      const json = (await res.json()) as JsonObj;
      const parsed = extractYouTubeNextMusicMetadata(json);
      ytMusicMetaCache.set(trimmed, { data: parsed, ts: Date.now() });
      return parsed;
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return null;
  }
}
