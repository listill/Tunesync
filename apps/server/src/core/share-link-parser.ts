import type {
  CanonicalTrack,
  ParsedTransferTrack,
  Platform,
  TransferParseResultDto,
} from '@tunesync/shared';
import { platformAccounts, type DbContext } from '../db/index.js';
import {
  AdapterRegistry,
  extractBilibiliPlaylistId,
  extractDeezerPlaylistId,
  extractNetEasePlaylistId,
  extractQobuzPlaylistId,
  extractQQPlaylistId,
  extractTidalPlaylistId,
  extractYouTubeMusicPlaylistId,
  fetchWithRetry,
  mapAmSong,
  type AccountContext,
  type AmRawSong,
  type AppleMusicCredentials,
  type BilibiliCredentials,
  type PlatformCredentials,
  type SpotifyCredentials,
} from '../adapters/index.js';
import type { SyncService } from './sync-engine.js';
import { splitArtistNames } from './playlist-formats.js';
import { cleanVideoTrackForMusicSync } from './video-matcher.js';
import {
  extractBilibiliSpaceCollectionRef,
  extractBilibiliVideoRef,
  extractYouTubeVideoId,
  parseVideoChapters,
} from './video-chapters.js';

const BROWSER_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const SHORT_LINK_HOSTS = new Set([
  'c6.y.qq.com',
  '163cn.tv',
  'spotify.link',
  'spoti.fi',
  'qishui.douyin.com',
  'v.douyin.com',
  'youtu.be',
  'deezer.page.link',
]);

export type ShareLinkPlatform = Platform | 'qishui';

export interface DetectedShareLink {
  platform: ShareLinkPlatform;
  playlistId: string;
  storefront?: string;
}

export class ShareLinkParseError extends Error {
  constructor(
    message: string,
    public readonly statusCode: 400 | 404 | 422 | 502 = 400,
  ) {
    super(message);
    this.name = 'ShareLinkParseError';
  }
}

export function extractUrlFromShareText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';

  const spotifyUriMatch = trimmed.match(/spotify:playlist:[A-Za-z0-9]+/i);
  if (spotifyUriMatch?.[0]) {
    return spotifyUriMatch[0];
  }

  const urlMatch = trimmed.match(/https?:\/\/[^\s\u3000<>"'「」『』《》【】（）()，。！？；：、]+/i);
  if (!urlMatch?.[0]) {
    return '';
  }

  return urlMatch[0].replace(/[.,;:!?'"`>\]}）》】」』，。！？；：、]+$/, '').trim();
}

function extractTitleHintFromShareText(raw: string): string | null {
  const bookMatch = raw.match(/《([^》]{1,100})》/);
  if (bookMatch?.[1]?.trim()) {
    return bookMatch[1].trim();
  }
  const quoteMatch = raw.match(/「([^」]{1,100})」/);
  if (quoteMatch?.[1]?.trim()) {
    return quoteMatch[1].trim();
  }
  return null;
}

function isShortLinkUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    const host = parsed.hostname.toLowerCase();
    if (SHORT_LINK_HOSTS.has(host)) return true;
    if (host === 'music.apple.com' && !/\/playlist\/.*pl\./i.test(parsed.pathname)) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

const MAX_SHORT_LINK_REDIRECTS = 5;
const MAX_REDIRECT_HTML_BYTES = 512 * 1024;

function isPrivateOrReservedIpv4(octets: [number, number, number, number]): boolean {
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function parseIpv4Host(host: string): [number, number, number, number] | null {
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return null;
  const nums = match.slice(1).map(Number);
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isPrivateOrReservedIpv6(host: string): boolean {
  const lower = host.toLowerCase();
  if (lower === '::' || lower === '::1' || lower === '0:0:0:0:0:0:0:0' || lower === '0:0:0:0:0:0:0:1') {
    return true;
  }

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  const v4MappedDotted = lower.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4MappedDotted?.[1]) {
    const v4 = parseIpv4Host(v4MappedDotted[1]);
    return v4 ? isPrivateOrReservedIpv4(v4) : true;
  }
  const v4MappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
  if (v4MappedHex?.[1] && v4MappedHex[2]) {
    const hi = parseInt(v4MappedHex[1], 16);
    const lo = parseInt(v4MappedHex[2], 16);
    return isPrivateOrReservedIpv4([(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff]);
  }

  const firstHextetMatch = lower.match(/^([0-9a-f]{1,4}):/);
  if (firstHextetMatch?.[1]) {
    const first = parseInt(firstHextetMatch[1], 16);
    // fc00::/7 (Unique Local Address)
    if ((first & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (Link-Local Address)
    if ((first & 0xffc0) === 0xfe80) return true;
  }
  return false;
}

export function assertSafePublicHttpUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ShareLinkParseError('无效的分享链接 URL', 400);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new ShareLinkParseError('仅支持 http/https 协议的公开分享链接', 400);
  }

  const rawHost = parsed.hostname.toLowerCase();
  const host =
    rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost;

  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal')
  ) {
    throw new ShareLinkParseError('拒绝访问本地或内网地址', 400);
  }

  const ipv4 = parseIpv4Host(host);
  if (ipv4) {
    if (isPrivateOrReservedIpv4(ipv4)) {
      throw new ShareLinkParseError('拒绝访问私有或回环 IP 地址', 400);
    }
    return parsed;
  }

  if (host.includes(':')) {
    if (isPrivateOrReservedIpv6(host)) {
      throw new ShareLinkParseError('拒绝访问私有或回环 IPv6 地址', 400);
    }
    return parsed;
  }

  return parsed;
}

async function readResponseTextCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text().catch(() => '');
    return text.slice(0, maxBytes);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let out = '';
  try {
    while (total < maxBytes) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      const chunk = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      total += chunk.byteLength;
      out += decoder.decode(chunk, { stream: total < maxBytes });
      if (total >= maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    out += decoder.decode();
  } catch {
    await reader.cancel().catch(() => {});
  }
  return out;
}

function extractMetaRefreshUrl(html: string, baseUrl: string): string | null {
  const metaTagRe = /<meta\b[^>]*>/gi;
  let match: RegExpExecArray | null;
  while ((match = metaTagRe.exec(html)) !== null) {
    const tag = match[0];
    if (!/\bhttp-equiv\s*=\s*(?:["']refresh["']|refresh(?:\s|>|\/|$))/i.test(tag)) {
      continue;
    }
    const contentMatch =
      tag.match(/\bcontent\s*=\s*"([^"]*)"/i) ??
      tag.match(/\bcontent\s*=\s*'([^']*)'/i);
    if (!contentMatch?.[1]) continue;
    const urlMatch = contentMatch[1].match(/\burl\s*=\s*['"]?([^"'\s;>]+)/i);
    if (urlMatch?.[1]) {
      try {
        return new URL(urlMatch[1].trim(), baseUrl).toString();
      } catch {
        return null;
      }
    }
  }
  return null;
}

export async function resolveShortLink(url: string): Promise<string> {
  if (!/^https?:\/\//i.test(url)) {
    return url;
  }

  let currentUrl = assertSafePublicHttpUrl(url).toString();
  if (!isShortLinkUrl(currentUrl)) {
    return currentUrl;
  }

  try {
    for (let hop = 0; hop < MAX_SHORT_LINK_REDIRECTS; hop++) {
      assertSafePublicHttpUrl(currentUrl);
      const res = await fetchWithRetry(
        currentUrl,
        {
          method: 'GET',
          redirect: 'manual',
          headers: {
            'User-Agent': BROWSER_USER_AGENT,
            Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
            'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
          },
        },
        { retries: 1, timeoutMs: 10_000, retryOn5xx: false },
      );

      if (res.status >= 300 && res.status < 400) {
        const location = res.headers.get('location')?.trim();
        await res.body?.cancel().catch(() => {});
        if (!location) {
          return currentUrl;
        }
        const nextUrl = new URL(location, currentUrl).toString();
        currentUrl = assertSafePublicHttpUrl(nextUrl).toString();
        continue;
      }

      if (res.status >= 200 && res.status < 300) {
        const contentType = res.headers.get('content-type') ?? '';
        if (contentType.includes('text/html')) {
          const html = await readResponseTextCapped(res, MAX_REDIRECT_HTML_BYTES);
          const metaRedirect = extractMetaRefreshUrl(html, currentUrl);
          if (metaRedirect) {
            return assertSafePublicHttpUrl(metaRedirect).toString();
          }
          const jsRedirect = html.match(
            /(?:location\.href|location\.replace)\s*(?:=|\()\s*['"](https?:\/\/[^'"]+)['"]/i,
          )?.[1];
          if (jsRedirect) {
            return assertSafePublicHttpUrl(jsRedirect).toString();
          }
        } else {
          await res.body?.cancel().catch(() => {});
        }
        return currentUrl;
      }

      await res.body?.cancel().catch(() => {});
      return currentUrl;
    }

    return currentUrl;
  } catch (err) {
    if (err instanceof ShareLinkParseError) {
      throw err;
    }
    return currentUrl;
  }
}

export function detectShareLinkPlatform(url: string): DetectedShareLink | null {
  const trimmed = url.trim();
  if (!trimmed) return null;

  const spotifyUri = trimmed.match(/^spotify:playlist:([A-Za-z0-9]+)$/i);
  if (spotifyUri?.[1]) {
    return { platform: 'spotify', playlistId: spotifyUri[1] };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const fullUrl = parsed.toString();

  // Spotify
  if (host === 'open.spotify.com' || host.endsWith('.spotify.com')) {
    const m = parsed.pathname.match(/\/(?:intl-[a-z-]+\/)?(?:embed\/)?playlist\/([A-Za-z0-9]+)/i);
    if (m?.[1]) {
      return { platform: 'spotify', playlistId: m[1] };
    }
    return null;
  }

  // QQ Music
  if (
    host === 'y.qq.com' ||
    host === 'i.y.qq.com' ||
    host === 'c.y.qq.com' ||
    host === 'c6.y.qq.com' ||
    host.endsWith('.y.qq.com')
  ) {
    const id = extractQQPlaylistId(fullUrl);
    if (/^\d+$/.test(id)) {
      return { platform: 'qqmusic', playlistId: id };
    }
    return null;
  }

  // NetEase Cloud Music
  if (
    host === 'music.163.com' ||
    host === 'y.music.163.com' ||
    host.endsWith('.music.163.com')
  ) {
    const id = extractNetEasePlaylistId(fullUrl);
    if (/^\d+$/.test(id)) {
      return { platform: 'netease', playlistId: id };
    }
    return null;
  }

  // YouTube Music / YouTube
  if (
    host === 'music.youtube.com' ||
    host === 'youtube.com' ||
    host === 'www.youtube.com' ||
    host === 'm.youtube.com' ||
    host === 'youtu.be'
  ) {
    const hasPlaylistParam =
      parsed.searchParams.has('list') || /\/browse\/VL[A-Za-z0-9_-]+/.test(parsed.pathname);
    if (hasPlaylistParam) {
      const id = extractYouTubeMusicPlaylistId(fullUrl);
      if (id && id !== fullUrl) {
        return { platform: 'youtube_music', playlistId: id };
      }
    }
    return null;
  }

  // Apple Music
  if (host === 'music.apple.com') {
    const withStorefront = parsed.pathname.match(
      /^\/([a-z]{2})\/playlist\/(?:[^/]+\/)?(pl\.[A-Za-z0-9._-]+)/i,
    );
    if (withStorefront?.[1] && withStorefront[2]) {
      return {
        platform: 'apple_music',
        playlistId: withStorefront[2],
        storefront: withStorefront[1].toLowerCase(),
      };
    }
    const withoutStorefront = parsed.pathname.match(
      /\/playlist\/(?:[^/]+\/)?(pl\.[A-Za-z0-9._-]+)/i,
    );
    if (withoutStorefront?.[1]) {
      return {
        platform: 'apple_music',
        playlistId: withoutStorefront[1],
        storefront: 'cn',
      };
    }
    return null;
  }

  // Tidal
  if (
    host === 'tidal.com' ||
    host === 'www.tidal.com' ||
    host === 'listen.tidal.com' ||
    host.endsWith('.tidal.com')
  ) {
    if (/\/(?:browse\/)?playlist\//i.test(parsed.pathname)) {
      const id = extractTidalPlaylistId(fullUrl);
      if (id && id !== fullUrl) {
        return { platform: 'tidal', playlistId: id };
      }
    }
    return null;
  }

  // Deezer
  if (host === 'deezer.com' || host === 'www.deezer.com' || host.endsWith('.deezer.com')) {
    if (/\/playlist\/\d+/i.test(parsed.pathname)) {
      const id = extractDeezerPlaylistId(fullUrl);
      if (/^\d+$/.test(id)) {
        return { platform: 'deezer', playlistId: id };
      }
    }
    return null;
  }

  // Qobuz
  if (
    host === 'open.qobuz.com' ||
    host === 'play.qobuz.com' ||
    host === 'www.qobuz.com' ||
    host.endsWith('.qobuz.com')
  ) {
    if (/\/playlist\/\d+/i.test(parsed.pathname)) {
      const id = extractQobuzPlaylistId(fullUrl);
      if (/^\d+$/.test(id)) {
        return { platform: 'qobuz', playlistId: id };
      }
    }
    return null;
  }

  // Qishui Music (汽水音乐)
  if (
    host === 'qishui.douyin.com' ||
    host === 'music.douyin.com' ||
    host === 'luna.douyin.com'
  ) {
    const idFromQuery =
      parsed.searchParams.get('playlist_id') ??
      parsed.searchParams.get('id') ??
      parsed.searchParams.get('media_id');
    if (idFromQuery && /^[A-Za-z0-9_-]+$/.test(idFromQuery)) {
      return { platform: 'qishui', playlistId: idFromQuery };
    }
    const idFromPath = parsed.pathname.match(/\/(?:share\/)?playlist\/([A-Za-z0-9_-]+)/i)?.[1];
    if (idFromPath) {
      return { platform: 'qishui', playlistId: idFromPath };
    }
    return null;
  }

  // Bilibili favorite folder / medialist
  if (host === 'space.bilibili.com' || host === 'www.bilibili.com' || host === 'm.bilibili.com' || host === 'bilibili.com') {
    const hasFavMarker =
      parsed.searchParams.has('fid') ||
      parsed.searchParams.has('media_id') ||
      /\/medialist\/detail\/ml\d+/i.test(parsed.pathname) ||
      /\/favlist/i.test(parsed.pathname);
    if (hasFavMarker) {
      const id = extractBilibiliPlaylistId(fullUrl);
      if (/^\d+$/.test(id)) {
        return { platform: 'bilibili', playlistId: id };
      }
    }
    return null;
  }

  return null;
}

export function canonicalTracksToTransferTracks(
  tracks: CanonicalTrack[],
): ParsedTransferTrack[] {
  return tracks.map((track, idx) => ({
    index: idx,
    title: track.title,
    artists: track.artists,
    ...(track.album ? { album: track.album } : {}),
    ...(typeof track.durationMs === 'number' && track.durationMs >= 0
      ? { durationMs: Math.round(track.durationMs) }
      : {}),
    ...(track.isrc ? { isrc: track.isrc } : {}),
    sourcePlatform: track.platform,
    sourceTrackId: track.trackId,
    ...(track.externalUrl ? { externalUrl: track.externalUrl } : {}),
  }));
}

function findPreferredAccountId(ctx: DbContext, platform: Platform): string | null {
  const rows = ctx.db.select().from(platformAccounts).all();
  const candidates = rows.filter((row) => row.platform === platform);
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const aScore =
      (a.healthStatus === 'ACTIVE' ? 2 : 0) + (a.authMode !== 'public_only' ? 1 : 0);
    const bScore =
      (b.healthStatus === 'ACTIVE' ? 2 : 0) + (b.authMode !== 'public_only' ? 1 : 0);
    return bScore - aScore;
  });

  return candidates[0]?.id ?? null;
}

function createPublicOnlyAccountContext(
  platform: 'qqmusic' | 'netease' | 'youtube_music' | 'deezer' | 'bilibili',
): AccountContext<PlatformCredentials> {
  if (platform === 'bilibili') {
    return {
      id: '__share_link_public_bilibili__',
      platform: 'bilibili',
      displayName: 'Bilibili Public',
      storefront: null,
      authMode: 'public_only',
      credentials: { mode: 'public_only' },
    };
  }
  if (platform === 'qqmusic') {
    return {
      id: 'public-qqmusic',
      platform: 'qqmusic',
      displayName: 'QQ 音乐公开解析',
      storefront: null,
      authMode: 'public_only',
      credentials: { mode: 'public_only' },
    };
  }
  if (platform === 'netease') {
    return {
      id: 'public-netease',
      platform: 'netease',
      displayName: '网易云音乐公开解析',
      storefront: null,
      authMode: 'public_only',
      credentials: { mode: 'public_only' },
    };
  }
  if (platform === 'deezer') {
    return {
      id: 'public-deezer',
      platform: 'deezer',
      displayName: 'Deezer 公开解析',
      storefront: null,
      authMode: 'public_only',
      credentials: { mode: 'public_only' },
    };
  }
  return {
    id: 'public-youtubemusic',
    platform: 'youtube_music',
    displayName: 'YouTube Music 公开解析',
    storefront: null,
    authMode: 'public_only',
    credentials: { mode: 'public_only', region: 'US', language: 'zh-CN' },
  };
}

async function parseSpotifyEmbedPlaylist(playlistId: string): Promise<{
  playlistName: string;
  tracks: ParsedTransferTrack[];
  warnings: string[];
}> {
  const embedUrl = `https://open.spotify.com/embed/playlist/${encodeURIComponent(playlistId)}`;
  const res = await fetchWithRetry(
    embedUrl,
    {
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    },
    { retries: 1, timeoutMs: 12_000 },
  );
  if (!res.ok) {
    throw new ShareLinkParseError(
      `Spotify 公开歌单页面获取失败 (HTTP ${res.status})，请确认歌单已设为公开或绑定 Spotify 账号后重试`,
      502,
    );
  }
  const html = await res.text();
  const warnings: string[] = [];

  const nextDataMatch = html.match(
    /<script[^>]+id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/i,
  );
  if (nextDataMatch?.[1]) {
    try {
      const json = JSON.parse(nextDataMatch[1]) as {
        props?: {
          pageProps?: {
            state?: {
              data?: {
                entity?: {
                  name?: string;
                  title?: string;
                  trackList?: Array<{
                    uri?: string;
                    title?: string;
                    subtitle?: string;
                    duration?: number;
                  }>;
                };
              };
            };
          };
        };
      };
      const entity = json.props?.pageProps?.state?.data?.entity;
      const trackList = entity?.trackList ?? [];
      if (trackList.length > 0) {
        const tracks: ParsedTransferTrack[] = [];
        for (const item of trackList) {
          const title = item.title?.trim();
          if (!title) continue;
          const trackId = item.uri?.startsWith('spotify:track:')
            ? item.uri.slice('spotify:track:'.length)
            : undefined;
          const artists = splitArtistNames(item.subtitle?.replace(/\u00a0/g, ' '));
          tracks.push({
            index: tracks.length,
            title,
            artists,
            ...(typeof item.duration === 'number' && item.duration > 0
              ? { durationMs: Math.round(item.duration) }
              : {}),
            sourcePlatform: 'spotify',
            ...(trackId ? { sourceTrackId: trackId } : {}),
            ...(trackId ? { externalUrl: `https://open.spotify.com/track/${trackId}` } : {}),
          });
        }
        if (tracks.length >= 100) {
          warnings.push(
            'Spotify 免登录公开预览最多返回前 100 首曲目；如需导入完整超长歌单，建议先在账号管理中绑定 Spotify 账号。',
          );
        }
        return {
          playlistName: entity?.name?.trim() || entity?.title?.trim() || `Spotify 歌单 ${playlistId}`,
          tracks,
          warnings,
        };
      }
    } catch {
      // Fall through to initial-state fallback
    }
  }

  const initialStateMatch = html.match(
    /<script[^>]+id="initial-state"[^>]*>([\s\S]*?)<\/script>/i,
  );
  if (initialStateMatch?.[1]) {
    try {
      const decoded = Buffer.from(initialStateMatch[1].trim(), 'base64').toString('utf8');
      const json = JSON.parse(decoded) as {
        data?: {
          entity?: {
            name?: string;
            trackList?: Array<{ uri?: string; title?: string; subtitle?: string; duration?: number }>;
          };
        };
      };
      const entity = json.data?.entity;
      const trackList = entity?.trackList ?? [];
      if (trackList.length > 0) {
        const tracks: ParsedTransferTrack[] = trackList
          .filter((item) => Boolean(item.title?.trim()))
          .map((item, idx) => {
            const trackId = item.uri?.startsWith('spotify:track:')
              ? item.uri.slice('spotify:track:'.length)
              : undefined;
            return {
              index: idx,
              title: item.title!.trim(),
              artists: splitArtistNames(item.subtitle),
              ...(typeof item.duration === 'number' && item.duration > 0
                ? { durationMs: Math.round(item.duration) }
                : {}),
              sourcePlatform: 'spotify' as const,
              ...(trackId ? { sourceTrackId: trackId } : {}),
              ...(trackId ? { externalUrl: `https://open.spotify.com/track/${trackId}` } : {}),
            };
          });
        return {
          playlistName: entity?.name?.trim() || `Spotify 歌单 ${playlistId}`,
          tracks,
          warnings,
        };
      }
    } catch {
      // Fall through
    }
  }

  throw new ShareLinkParseError(
    '未能从 Spotify 公开页面解析到曲目，请确认该歌单为公开歌单，或在账号管理中绑定 Spotify 后重试',
    422,
  );
}

async function fetchAppleMusicCatalogPlaylistWithAccount(
  account: AccountContext<AppleMusicCredentials>,
  storefront: string,
  playlistId: string,
): Promise<{ playlistName: string; tracks: CanonicalTrack[] } | null> {
  const { developerToken, mediaUserToken, preferredLocale } = account.credentials;
  const cleanDevToken = developerToken.replace(/^Bearer\s+/i, '').trim();
  if (!cleanDevToken) return null;

  const locale = preferredLocale || 'zh-Hans-CN';
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cleanDevToken}`,
    Origin: 'https://music.apple.com',
    Referer: 'https://music.apple.com/',
    Accept: 'application/json',
  };
  if (mediaUserToken?.trim()) {
    headers['Music-User-Token'] = mediaUserToken.trim();
    headers['Media-User-Token'] = mediaUserToken.trim();
  }

  try {
    const metaUrl = `https://api.music.apple.com/v1/catalog/${encodeURIComponent(storefront)}/playlists/${encodeURIComponent(playlistId)}?l=${encodeURIComponent(locale)}`;
    const metaRes = await fetchWithRetry(metaUrl, { headers }, { retries: 1, timeoutMs: 12_000 });
    if (!metaRes.ok) return null;

    const metaJson = (await metaRes.json()) as {
      data?: Array<{
        attributes?: { name?: string };
        relationships?: { tracks?: { data?: AmRawSong[]; next?: string } };
      }>;
    };
    const pl = metaJson.data?.[0];
    const playlistName = pl?.attributes?.name?.trim() || `Apple Music 歌单 ${playlistId}`;
    const tracks: CanonicalTrack[] = [];
    for (const raw of pl?.relationships?.tracks?.data ?? []) {
      const mapped = mapAmSong(raw, locale);
      if (mapped) tracks.push(mapped);
    }

    let nextPath = pl?.relationships?.tracks?.next ?? null;
    let pages = 0;
    while (nextPath && pages < 100) {
      pages++;
      const nextUrl = nextPath.startsWith('http')
        ? nextPath
        : `https://api.music.apple.com${nextPath}`;
      const pageRes = await fetchWithRetry(nextUrl, { headers }, { retries: 1, timeoutMs: 12_000 });
      if (!pageRes.ok) break;
      const pageJson = (await pageRes.json()) as { data?: AmRawSong[]; next?: string };
      for (const raw of pageJson.data ?? []) {
        const mapped = mapAmSong(raw, locale);
        if (mapped) tracks.push(mapped);
      }
      nextPath = pageJson.next ?? null;
    }

    return tracks.length > 0 ? { playlistName, tracks } : null;
  } catch {
    return null;
  }
}

function collectAppleServerDataTracks(
  node: unknown,
  out: ParsedTransferTrack[],
  seen: Set<string>,
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectAppleServerDataTracks(item, out, seen);
    }
    return;
  }

  const obj = node as Record<string, unknown>;
  // Apple Music serialized-server-data trackLockup items
  if (
    typeof obj.title === 'string' &&
    typeof obj.artistName === 'string' &&
    (obj.contentDescriptor || obj.trackNumber !== undefined || obj.duration !== undefined)
  ) {
    const title = obj.title.trim();
    const artists = splitArtistNames(obj.artistName);
    const id =
      typeof obj.id === 'string'
        ? obj.id
        : typeof (obj.contentDescriptor as Record<string, unknown> | undefined)?.identifiers === 'object'
          ? String(
              (
                (obj.contentDescriptor as Record<string, unknown>).identifiers as Record<
                  string,
                  unknown
                >
              ).storeAdamID ?? '',
            )
          : '';
    const dedupKey = id || `${title}::${artists.join(',')}`;
    if (title && !seen.has(dedupKey)) {
      seen.add(dedupKey);
      const durationMs =
        typeof obj.duration === 'number' && obj.duration > 0
          ? Math.round(obj.duration)
          : undefined;
      out.push({
        index: out.length,
        title,
        artists,
        ...(typeof obj.subtitle === 'string' && obj.subtitle.trim()
          ? { album: obj.subtitle.trim() }
          : {}),
        ...(durationMs ? { durationMs } : {}),
        sourcePlatform: 'apple_music',
        ...(id ? { sourceTrackId: id } : {}),
      });
    }
    return;
  }

  // Standard Apple Music API song objects embedded inside serialized-server-data
  if (obj.type === 'songs' && obj.attributes && typeof obj.attributes === 'object') {
    const attrs = obj.attributes as Record<string, unknown>;
    const title = typeof attrs.name === 'string' ? attrs.name.trim() : '';
    const artistName = typeof attrs.artistName === 'string' ? attrs.artistName : '';
    const id = typeof obj.id === 'string' ? obj.id : '';
    const dedupKey = id || `${title}::${artistName}`;
    if (title && !seen.has(dedupKey)) {
      seen.add(dedupKey);
      out.push({
        index: out.length,
        title,
        artists: splitArtistNames(artistName),
        ...(typeof attrs.albumName === 'string' && attrs.albumName.trim()
          ? { album: attrs.albumName.trim() }
          : {}),
        ...(typeof attrs.durationInMillis === 'number' && attrs.durationInMillis > 0
          ? { durationMs: Math.round(attrs.durationInMillis) }
          : {}),
        ...(typeof attrs.isrc === 'string' && attrs.isrc.trim()
          ? { isrc: attrs.isrc.trim().toUpperCase() }
          : {}),
        sourcePlatform: 'apple_music',
        ...(id ? { sourceTrackId: id } : {}),
        ...(typeof attrs.url === 'string' && attrs.url.trim()
          ? { externalUrl: attrs.url.trim() }
          : {}),
      });
    }
    return;
  }

  for (const value of Object.values(obj)) {
    if (value && typeof value === 'object') {
      collectAppleServerDataTracks(value, out, seen);
    }
  }
}

async function parseAppleMusicPublicPage(
  storefront: string,
  playlistId: string,
  fallbackUrl: string,
): Promise<{ playlistName: string; tracks: ParsedTransferTrack[]; warnings: string[] }> {
  let pageUrl = `https://music.apple.com/${encodeURIComponent(storefront)}/playlist/${encodeURIComponent(playlistId)}`;
  try {
    const parsedFallback = assertSafePublicHttpUrl(fallbackUrl);
    if (parsedFallback.hostname.toLowerCase() === 'music.apple.com') {
      pageUrl = parsedFallback.toString();
    }
  } catch {
    // Keep canonical Apple Music URL
  }

  const res = await fetchWithRetry(
    pageUrl,
    {
      headers: {
        'User-Agent': BROWSER_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
    },
    { retries: 1, timeoutMs: 12_000 },
  );
  if (!res.ok) {
    throw new ShareLinkParseError(
      `Apple Music 公开歌单页面获取失败 (HTTP ${res.status})，建议绑定 Apple Music 账号后重试`,
      502,
    );
  }
  const html = await res.text();
  const tracks: ParsedTransferTrack[] = [];
  const seen = new Set<string>();
  let playlistName = '';

  const titleMatch = html.match(/<meta[^>]+property="og:title"[^>]+content="([^"]+)"/i);
  if (titleMatch?.[1]) {
    playlistName = titleMatch[1].replace(/\s+by\s+.*$/i, '').trim();
  }

  const serverDataMatch = html.match(
    /<script[^>]+id="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/i,
  );
  if (serverDataMatch?.[1]) {
    try {
      const parsed = JSON.parse(serverDataMatch[1]);
      collectAppleServerDataTracks(parsed, tracks, seen);
    } catch {
      // Fall through to JSON-LD
    }
  }

  if (tracks.length === 0) {
    const ldJsonRegex = /<script[^>]+type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi;
    let m: RegExpExecArray | null;
    while ((m = ldJsonRegex.exec(html)) !== null) {
      try {
        const ld = JSON.parse(m[1] ?? '{}') as {
          '@type'?: string;
          name?: string;
          track?: Array<{
            name?: string;
            byArtist?: { name?: string } | Array<{ name?: string }>;
            url?: string;
          }>;
        };
        if (ld['@type'] === 'MusicPlaylist' && Array.isArray(ld.track)) {
          if (!playlistName && ld.name) playlistName = ld.name.trim();
          for (const t of ld.track) {
            const title = t.name?.trim();
            if (!title) continue;
            const artists = Array.isArray(t.byArtist)
              ? t.byArtist.map((a) => a.name?.trim() ?? '').filter(Boolean)
              : t.byArtist?.name?.trim()
                ? [t.byArtist.name.trim()]
                : [];
            const key = `${title}::${artists.join(',')}`;
            if (seen.has(key)) continue;
            seen.add(key);
            tracks.push({
              index: tracks.length,
              title,
              artists,
              sourcePlatform: 'apple_music',
              ...(t.url ? { externalUrl: t.url } : {}),
            });
          }
        }
      } catch {
        // Ignore malformed ld+json block
      }
    }
  }

  if (tracks.length === 0) {
    throw new ShareLinkParseError(
      '未能从 Apple Music 公开页面解析到曲目，请确认歌单为公开状态或在账号管理中绑定 Apple Music 账号后重试',
      422,
    );
  }

  return {
    playlistName: playlistName || `Apple Music 歌单 ${playlistId}`,
    tracks,
    warnings: [],
  };
}

function collectQishuiTracks(
  node: unknown,
  out: ParsedTransferTrack[],
  seen: Set<string>,
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectQishuiTracks(item, out, seen);
    }
    return;
  }
  const obj = node as Record<string, unknown>;
  const trackObj =
    obj.track && typeof obj.track === 'object' ? (obj.track as Record<string, unknown>) : obj;

  if (
    typeof trackObj.name === 'string' &&
    (Array.isArray(trackObj.artists) || typeof trackObj.artist_name === 'string')
  ) {
    const title = trackObj.name.trim();
    const artists: string[] = Array.isArray(trackObj.artists)
      ? (trackObj.artists as Array<Record<string, unknown> | string>)
          .map((a) => (typeof a === 'string' ? a : typeof a?.name === 'string' ? a.name : ''))
          .map((s) => s.trim())
          .filter(Boolean)
      : splitArtistNames(String(trackObj.artist_name ?? ''));

    const id = typeof trackObj.id === 'string' || typeof trackObj.id === 'number'
      ? String(trackObj.id)
      : '';
    const key = id || `${title}::${artists.join(',')}`;
    if (title && artists.length > 0 && !seen.has(key)) {
      seen.add(key);
      const albumObj = trackObj.album as Record<string, unknown> | undefined;
      const album = typeof albumObj?.name === 'string' ? albumObj.name.trim() : undefined;
      const durationMs =
        typeof trackObj.duration === 'number' && trackObj.duration > 0
          ? trackObj.duration >= 10_000
            ? Math.round(trackObj.duration)
            : Math.round(trackObj.duration * 1000)
          : undefined;
      out.push({
        index: out.length,
        title,
        artists,
        ...(album ? { album } : {}),
        ...(durationMs ? { durationMs } : {}),
      });
      return;
    }
  }

  for (const val of Object.values(obj)) {
    if (val && typeof val === 'object') {
      collectQishuiTracks(val, out, seen);
    }
  }
}

async function parseQishuiSharePage(
  url: string,
  playlistId: string,
): Promise<{ playlistName: string; tracks: ParsedTransferTrack[]; warnings: string[] }> {
  const safeUrl = assertSafePublicHttpUrl(url).toString();
  let html = '';
  try {
    const res = await fetchWithRetry(
      safeUrl,
      {
        redirect: 'manual',
        headers: {
          'User-Agent': BROWSER_USER_AGENT,
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
          'Accept-Language': 'zh-CN,zh;q=0.9',
        },
      },
      { retries: 1, timeoutMs: 10_000 },
    );
    if (res.ok) {
      html = await readResponseTextCapped(res, 2 * 1024 * 1024);
    } else {
      await res.body?.cancel().catch(() => {});
    }
  } catch {
    html = '';
  }

  const tracks: ParsedTransferTrack[] = [];
  const seen = new Set<string>();
  let playlistName = '';

  const routerMatch = html.match(/_ROUTER_DATA\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/i);
  if (routerMatch?.[1]) {
    try {
      const parsed = JSON.parse(routerMatch[1]);
      collectQishuiTracks(parsed, tracks, seen);
      const nameMatch = routerMatch[1].match(/"title"\s*:\s*"([^"]{1,100})"/);
      if (nameMatch?.[1]) {
        playlistName = nameMatch[1];
      }
    } catch {
      // Ignore JSON parse failure
    }
  }

  if (tracks.length === 0) {
    throw new ShareLinkParseError(
      '汽水音乐公开分享页当前启用了访问验证或需要登录，暂时无法直接抓取曲目。建议在汽水音乐中导出/复制歌单文本，再切换到「上传文件 / 粘贴文本」导入。',
      422,
    );
  }

  return {
    playlistName: playlistName || `汽水音乐歌单 ${playlistId}`,
    tracks,
    warnings: [],
  };
}

export async function parseShareLinkPlaylist(
  ctx: DbContext,
  syncService: SyncService,
  adapters: AdapterRegistry,
  rawInput: string,
): Promise<TransferParseResultDto> {
  const extractedUrl = extractUrlFromShareText(rawInput);
  if (!extractedUrl) {
    throw new ShareLinkParseError(
      '未在输入文本中识别到有效的歌单分享链接（支持 QQ 音乐、网易云音乐、Spotify、Apple Music、YouTube Music、Tidal、Deezer、Qobuz、汽水音乐）',
      400,
    );
  }

  const titleHint = extractTitleHintFromShareText(rawInput);
  const resolvedUrl = await resolveShortLink(extractedUrl);
  const detectedResolved = detectShareLinkPlatform(resolvedUrl);
  const detected = detectedResolved ?? detectShareLinkPlatform(extractedUrl);
  const effectiveUrl = detectedResolved ? resolvedUrl : extractedUrl;

  if (!detected) {
    // Fallback: Bilibili UP Space Collections (/lists), Bilibili Multi-P Videos (BV/av), or YouTube Concert Chapters
    const isBiliCollection = extractBilibiliSpaceCollectionRef(effectiveUrl) !== null;
    const isBiliVideo =
      /bilibili\.com|b23\.tv/i.test(effectiveUrl) && extractBilibiliVideoRef(effectiveUrl) !== null;
    const isYtVideo =
      /(?:youtube\.com|youtu\.be)/i.test(effectiveUrl) &&
      extractYouTubeVideoId(effectiveUrl) !== null;

    if (isBiliCollection || isBiliVideo || isYtVideo) {
      let bilibiliAccount;
      if (isBiliCollection || isBiliVideo) {
        const boundId = findPreferredAccountId(ctx, 'bilibili');
        if (boundId) {
          try {
            bilibiliAccount = syncService.loadAccountContext(boundId) as AccountContext<BilibiliCredentials>;
          } catch {
            // proceed in public mode
          }
        }
      }
      try {
        const parsed = await parseVideoChapters(effectiveUrl, { bilibiliAccount });
        const musicEntries = parsed.entries.filter((e) => !e.likelyNonMusic);
        const keptEntries = musicEntries.length > 0 ? musicEntries : parsed.entries;
        const skippedNonMusic = parsed.entries.length - keptEntries.length;
        const warnings = [...parsed.warnings];
        if (skippedNonMusic > 0) {
          warnings.push(`已自动跳过 ${skippedNonMusic} 条疑似非歌曲片段（开场/MC/片尾）`);
        }
        if (parsed.collections && parsed.collections.length > 1) {
          warnings.push(
            `该 UP 主共有 ${parsed.collections.length} 个合集，当前已解析「${parsed.videoTitle}」；如需切换其他合集可前往「视频音乐库 → 合集 / 分 P 拆解」`,
          );
        }
        const tracks: ParsedTransferTrack[] = keptEntries.map((entry, idx) => ({
          index: idx,
          title: entry.title,
          artists: entry.artists,
          ...(entry.album ? { album: entry.album } : {}),
          ...(entry.durationMs !== undefined ? { durationMs: entry.durationMs } : {}),
          sourcePlatform: parsed.platform,
          sourceTrackId: entry.videoId || parsed.videoId,
          ...(entry.externalUrl ? { externalUrl: entry.externalUrl } : {}),
          rawLine: entry.rawTitle,
        }));
        return {
          sourceType: 'share_link',
          detectedFormat: 'share_link',
          detectedPlatform: parsed.platform,
          playlistName: titleHint || parsed.videoTitle,
          resolvedUrl: parsed.videoUrl,
          tracks,
          warnings,
        };
      } catch (err) {
        throw new ShareLinkParseError(
          err instanceof Error ? err.message : String(err),
          400,
        );
      }
    }

    throw new ShareLinkParseError(
      '暂不支持该链接格式，请确认粘贴的是公开歌单、B 站收藏夹/合集/多 P 视频或 YouTube 播放列表/章节视频链接',
      400,
    );
  }

  const warnings: string[] = [];

  if (
    detected.platform === 'qqmusic' ||
    detected.platform === 'netease' ||
    detected.platform === 'youtube_music' ||
    detected.platform === 'deezer' ||
    detected.platform === 'bilibili'
  ) {
    const boundId = findPreferredAccountId(ctx, detected.platform);
    const adapter = adapters.get(detected.platform);
    let canonicalTracks: CanonicalTrack[];
    if (boundId) {
      try {
        const accountCtx = syncService.loadAccountContext(boundId);
        canonicalTracks = await adapter.getPlaylistTracks(accountCtx, detected.playlistId);
      } catch {
        warnings.push(
          `已绑定 ${detected.platform} 账号拉取失败或凭证已失效，已自动回退为公开只读模式解析`,
        );
        canonicalTracks = await adapter.getPlaylistTracks(
          createPublicOnlyAccountContext(detected.platform),
          detected.playlistId,
        );
      }
    } else {
      canonicalTracks = await adapter.getPlaylistTracks(
        createPublicOnlyAccountContext(detected.platform),
        detected.playlistId,
      );
    }
    const isMainYouTubeHost =
      detected.platform === 'youtube_music' &&
      /(?:^https?:\/\/)?(?:www\.|m\.)?youtube\.com\//i.test(effectiveUrl);
    const normalizedTracks =
      detected.platform === 'bilibili' || isMainYouTubeHost
        ? canonicalTracks.map((t) => cleanVideoTrackForMusicSync(t))
        : canonicalTracks;
    const playableTracks = normalizedTracks.filter((t) => t.availability !== 'UNAVAILABLE');
    const unavailableCount = normalizedTracks.length - playableTracks.length;
    if (unavailableCount > 0) {
      warnings.push(`原歌单中包含 ${unavailableCount} 首下架/灰显曲目，已保留在解析列表中以便跨平台补救匹配`);
    }

    const platformDefaultNames: Record<
      'qqmusic' | 'netease' | 'youtube_music' | 'deezer' | 'bilibili',
      string
    > = {
      qqmusic: `QQ 音乐歌单 ${detected.playlistId}`,
      netease: `网易云歌单 ${detected.playlistId}`,
      youtube_music: `YouTube Music 歌单 ${detected.playlistId}`,
      deezer: `Deezer 歌单 ${detected.playlistId}`,
      bilibili: `Bilibili 收藏夹 ${detected.playlistId}`,
    };

    return {
      sourceType: 'share_link',
      detectedFormat: 'share_link',
      detectedPlatform: detected.platform,
      playlistName: titleHint || platformDefaultNames[detected.platform],
      resolvedUrl: effectiveUrl,
      tracks: canonicalTracksToTransferTracks(normalizedTracks),
      warnings,
    };
  }

  if (detected.platform === 'tidal' || detected.platform === 'qobuz') {
    const label = detected.platform === 'tidal' ? 'Tidal' : 'Qobuz';
    const boundId = findPreferredAccountId(ctx, detected.platform);
    if (!boundId) {
      throw new ShareLinkParseError(
        `解析 ${label} 歌单链接需要先在账号管理中绑定 ${label} 账号`,
        422,
      );
    }
    const accountCtx = syncService.loadAccountContext(boundId);
    const adapter = adapters.get(detected.platform);
    const canonicalTracks = await adapter.getPlaylistTracks(accountCtx, detected.playlistId);
    const playableTracks = canonicalTracks.filter((t) => t.availability !== 'UNAVAILABLE');
    const unavailableCount = canonicalTracks.length - playableTracks.length;
    if (unavailableCount > 0) {
      warnings.push(`原歌单中包含 ${unavailableCount} 首不可播放曲目，已保留在解析列表中以便跨平台补救匹配`);
    }
    return {
      sourceType: 'share_link',
      detectedFormat: 'share_link',
      detectedPlatform: detected.platform,
      playlistName: titleHint || `${label} 歌单 ${detected.playlistId}`,
      resolvedUrl: effectiveUrl,
      tracks: canonicalTracksToTransferTracks(canonicalTracks),
      warnings,
    };
  }

  if (detected.platform === 'spotify') {
    const boundId = findPreferredAccountId(ctx, 'spotify');
    if (boundId) {
      try {
        const accountCtx = syncService.loadAccountContext(boundId);
        const creds = accountCtx.credentials as SpotifyCredentials;
        if (creds.accessToken || creds.refreshToken) {
          const adapter = adapters.get('spotify');
          const canonicalTracks = await adapter.getPlaylistTracks(accountCtx, detected.playlistId);
          return {
            sourceType: 'share_link',
            detectedFormat: 'share_link',
            detectedPlatform: 'spotify',
            playlistName: titleHint || `Spotify 歌单 ${detected.playlistId}`,
            resolvedUrl: effectiveUrl,
            tracks: canonicalTracksToTransferTracks(canonicalTracks),
            warnings,
          };
        }
      } catch {
        warnings.push('已绑定 Spotify 账号拉取失败，已自动回退为免登录公开页面解析');
      }
    }

    const parsed = await parseSpotifyEmbedPlaylist(detected.playlistId);
    return {
      sourceType: 'share_link',
      detectedFormat: 'share_link',
      detectedPlatform: 'spotify',
      playlistName: titleHint || parsed.playlistName,
      resolvedUrl: effectiveUrl,
      tracks: parsed.tracks,
      warnings: [...warnings, ...parsed.warnings],
    };
  }

  if (detected.platform === 'apple_music') {
    const storefront = detected.storefront || 'cn';
    const boundId = findPreferredAccountId(ctx, 'apple_music');
    if (boundId) {
      try {
        const accountCtx = syncService.loadAccountContext(boundId);
        const catalogRes = await fetchAppleMusicCatalogPlaylistWithAccount(
          accountCtx as AccountContext<AppleMusicCredentials>,
          storefront,
          detected.playlistId,
        );
        if (catalogRes && catalogRes.tracks.length > 0) {
          return {
            sourceType: 'share_link',
            detectedFormat: 'share_link',
            detectedPlatform: 'apple_music',
            playlistName: titleHint || catalogRes.playlistName,
            resolvedUrl: effectiveUrl,
            tracks: canonicalTracksToTransferTracks(catalogRes.tracks),
            warnings,
          };
        }
        // Fallback to library playlist API if user pasted a personal playlist ID
        const adapter = adapters.get('apple_music');
        const libTracks = await adapter.getPlaylistTracks(accountCtx, detected.playlistId);
        if (libTracks.length > 0) {
          return {
            sourceType: 'share_link',
            detectedFormat: 'share_link',
            detectedPlatform: 'apple_music',
            playlistName: titleHint || `Apple Music 歌单 ${detected.playlistId}`,
            resolvedUrl: effectiveUrl,
            tracks: canonicalTracksToTransferTracks(libTracks),
            warnings,
          };
        }
      } catch {
        warnings.push('已绑定 Apple Music 账号拉取失败，已自动回退为公开网页解析');
      }
    }

    const parsed = await parseAppleMusicPublicPage(storefront, detected.playlistId, effectiveUrl);
    return {
      sourceType: 'share_link',
      detectedFormat: 'share_link',
      detectedPlatform: 'apple_music',
      playlistName: titleHint || parsed.playlistName,
      resolvedUrl: effectiveUrl,
      tracks: parsed.tracks,
      warnings: [...warnings, ...parsed.warnings],
    };
  }

  // Qishui Music
  const parsed = await parseQishuiSharePage(effectiveUrl, detected.playlistId);
  return {
    sourceType: 'share_link',
    detectedFormat: 'share_link',
    detectedPlatform: 'qishui',
    playlistName: titleHint || parsed.playlistName,
    resolvedUrl: effectiveUrl,
    tracks: parsed.tracks,
    warnings: [...warnings, ...parsed.warnings],
  };
}
