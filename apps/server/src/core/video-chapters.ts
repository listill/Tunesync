import type { VideoChaptersParseResultDto, VideoChapterTrackDto } from '@tunesync/shared';
import { fetchWithRetry, type AccountContext, type BilibiliCredentials } from '../adapters/base.js';
import { cleanVideoTrackForMusicSync } from './video-matcher.js';

const BILIBILI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const YT_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function getBilibiliApiBase(): string {
  return (process.env.BILIBILI_API_BASE || 'https://api.bilibili.com').replace(/\/+$/, '');
}

function getYouTubeApiBase(): string {
  return (process.env.YOUTUBE_API_BASE || 'https://www.youtube.com/youtubei/v1').replace(/\/+$/, '');
}

export function extractBilibiliVideoRef(raw: string): { bvid?: string; aid?: number } | null {
  const s = raw.trim();
  const bv = /\b(BV[0-9A-Za-z]{10})\b/.exec(s);
  if (bv?.[1]) return { bvid: bv[1] };
  const av = /\bav(\d{4,14})\b/i.exec(s);
  if (av?.[1]) return { aid: Number(av[1]) };
  return null;
}

export function extractYouTubeVideoId(raw: string): string | null {
  const s = raw.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  const watchMatch = /[?&]v=([A-Za-z0-9_-]{11})/.exec(s);
  if (watchMatch?.[1]) return watchMatch[1];
  const shortMatch = /youtu\.be\/([A-Za-z0-9_-]{11})/.exec(s);
  if (shortMatch?.[1]) return shortMatch[1];
  const pathMatch = /youtube\.com\/(?:embed|live|shorts)\/([A-Za-z0-9_-]{11})/i.exec(s);
  if (pathMatch?.[1]) return pathMatch[1];
  return null;
}

export function parseTimestampToMs(raw: string): number | null {
  const m = raw.trim().match(/^(?:(\d{1,2}):)?(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const hours = m[1] ? Number(m[1]) : 0;
  const minutes = Number(m[2]);
  const seconds = Number(m[3]);
  if (
    !Number.isFinite(hours) ||
    !Number.isFinite(minutes) ||
    !Number.isFinite(seconds) ||
    seconds >= 60 ||
    (m[1] !== undefined && minutes >= 60)
  ) {
    return null;
  }
  return ((hours * 60 + minutes) * 60 + seconds) * 1000;
}

const NON_MUSIC_CHAPTER_PATTERN =
  /^(?:intro|outro|opening|ending|op|ed|credits?|end\s*credits?|mc(?:\s*\d+)?|talk(?:ing)?|intermission|encore\s*(?:break|call)?|curtain\s*call|applause|soundcheck|prologue|epilogue|开场|片头|片尾|尾声|串场|互动|聊天|致谢|谢幕|安可前|彩蛋|花絮|预告|广告|简介|前言)$/i;

export function isLikelyNonMusicChapter(rawTitle: string): boolean {
  const cleaned = rawTitle
    .replace(/^[\d一二三四五六七八九十]+[.\-、)\s]+/, '')
    .replace(/[【】\[\]()（）]/g, ' ')
    .trim();
  if (!cleaned || cleaned.length <= 1) return true;
  if (NON_MUSIC_CHAPTER_PATTERN.test(cleaned)) return true;
  if (/^(?:mc\b|talking\b|band\s+intro|member\s+intro|开场白|中场休息|乐队介绍|成员介绍)/i.test(cleaned)) {
    return true;
  }
  return false;
}

export interface RawChapterEntry {
  rawTitle: string;
  startMs: number;
  durationMs?: number;
}

export function parseChaptersFromDescription(
  description: string,
  totalDurationMs?: number,
): RawChapterEntry[] {
  const lines = description.split(/\r?\n/);
  const found: Array<{ rawTitle: string; startMs: number }> = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    // Pattern A: [01.] 00:00 Title   or  (00:00) Title   or  [00:00] - Title
    const leadingMatch =
      /^(?:(?:#?\d{1,3}[.)、\s-]+)?)\s*[\[(]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\])]?\s*(?:[-–:|·•\s]+)(.+)$/.exec(
        line,
      );
    if (leadingMatch?.[1] && leadingMatch[2]) {
      const startMs = parseTimestampToMs(leadingMatch[1]);
      const title = leadingMatch[2]
        .replace(/^[-–:|·•\s]+/, '')
        .replace(/[\s\-–:|]+$/, '')
        .trim();
      if (startMs !== null && title) {
        found.push({ startMs, rawTitle: title });
        continue;
      }
    }

    // Pattern B: 01. Song Title 03:42   or  Song Title - 03:42   or  Song Title (03:42)
    const trailingMatch =
      /^(?:(?:#?\d{1,3}[.)、\s-]+)?)(.+?)\s*(?:[-–:|·•\s]+)?[\[(]?((?:\d{1,2}:)?\d{1,2}:\d{2})[\])]?$/.exec(
        line,
      );
    if (trailingMatch?.[1] && trailingMatch[2]) {
      const startMs = parseTimestampToMs(trailingMatch[2]);
      const title = trailingMatch[1]
        .replace(/^[-–:|·•\s]+/, '')
        .replace(/[\s\-–:|]+$/, '')
        .trim();
      if (startMs !== null && title && !/^https?:\/\//i.test(title)) {
        found.push({ startMs, rawTitle: title });
      }
    }
  }

  // Deduplicate by startMs and ensure monotonic order
  const byStart = new Map<number, string>();
  for (const item of found) {
    if (!byStart.has(item.startMs)) {
      byStart.set(item.startMs, item.rawTitle);
    }
  }
  const sorted = Array.from(byStart.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([startMs, rawTitle]) => ({ startMs, rawTitle }));

  if (sorted.length < 2) return [];

  return sorted.map((item, idx) => {
    const next = sorted[idx + 1];
    let durationMs: number | undefined;
    if (next && next.startMs > item.startMs) {
      durationMs = next.startMs - item.startMs;
    } else if (totalDurationMs && totalDurationMs > item.startMs) {
      durationMs = totalDurationMs - item.startMs;
    }
    return {
      rawTitle: item.rawTitle,
      startMs: item.startMs,
      durationMs,
    };
  });
}

function stripAlbumNoise(text: string): string {
  return text
    .replace(/【[^】]*】/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\((?:full\s*album|live|concert|hd|4k|flac|hi-?res|无损|全专|整专|完整版|高清|演唱会)[^)]*\)/gi, ' ')
    .replace(/(?:全专|整专|完整专辑|合集|无损音质|Hi-?Res|FLAC|4K|1080P|60FPS|Full\s+Album|Live\s+Concert)/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function inferParentArtistAndAlbum(
  videoTitle: string,
  channelName?: string,
): { inferredArtist?: string; inferredAlbum?: string } {
  const cleaned = stripAlbumNoise(videoTitle);

  // Pattern 1: "Artist《Album》..."
  const bookMatch = /^([^《》\-–|]{1,40}?)\s*《([^《》]{1,60})》/.exec(cleaned);
  if (bookMatch?.[1] && bookMatch[2]) {
    return {
      inferredArtist: bookMatch[1].replace(/[·:：\s]+$/, '').trim() || undefined,
      inferredAlbum: bookMatch[2].trim() || undefined,
    };
  }

  // Pattern 2: "《Album》" only
  const albumOnlyMatch = /《([^《》]{1,60})》/.exec(cleaned);
  if (albumOnlyMatch?.[1]) {
    const fallbackArtist =
      channelName && !/music|record|official|音乐|唱片|私藏|网盘|频道|vevo/i.test(channelName)
        ? channelName.replace(/\s*-\s*Topic$/i, '').trim()
        : undefined;
    return {
      inferredArtist: fallbackArtist,
      inferredAlbum: albumOnlyMatch[1].trim(),
    };
  }

  // Pattern 3: "Artist - Album / Concert"
  const dashParts = cleaned.split(/\s+[-–—|]\s+/).map((p) => p.trim()).filter(Boolean);
  if (dashParts.length >= 2 && dashParts[0] && dashParts[1]) {
    return {
      inferredArtist: dashParts[0],
      inferredAlbum: dashParts[1],
    };
  }

  if (channelName && !/music|record|official|音乐|唱片|私藏|网盘|频道|vevo/i.test(channelName)) {
    return {
      inferredArtist: channelName.replace(/\s*-\s*Topic$/i, '').trim(),
      inferredAlbum: cleaned || undefined,
    };
  }

  return { inferredAlbum: cleaned || undefined };
}

function stripLeadingTrackNumber(raw: string): string {
  return raw
    .replace(/^(?:P\d{1,3}|EP\.?\s*\d{1,3}|Track\s*\d{1,3}|Disc\s*\d+\s*[-.]?\s*\d{1,3}|#?\d{1,3})\s*[.\-、:：)\]]+\s*/i, '')
    .replace(/^\d{1,2}\s+(?=\S)/, '')
    .trim();
}

function normalizeChapterTrack(
  rawTitle: string,
  index: number,
  platform: 'bilibili' | 'youtube',
  videoId: string,
  context: {
    inferredArtist?: string;
    inferredAlbum?: string;
    channelName?: string;
    partNumber?: number;
    startMs?: number;
    durationMs?: number;
  },
): VideoChapterTrackDto {
  const likelyNonMusic = isLikelyNonMusicChapter(rawTitle);
  const stripped = stripLeadingTrackNumber(rawTitle) || rawTitle.trim();

  const cleaned = cleanVideoTrackForMusicSync({
    platform,
    trackId: `${videoId}#${index + 1}`,
    title: stripped,
    artists: context.inferredArtist ? [context.inferredArtist] : [],
    album: context.inferredAlbum,
    durationMs: context.durationMs,
    channelName: context.channelName,
  });

  // If the cleaned artist still equals a generic uploader or is empty, prefer inferredArtist
  let artists = cleaned.artists.filter((a) => a.trim().length > 0);
  if (artists.length === 0 && context.inferredArtist) {
    artists = [context.inferredArtist];
  } else if (
    context.inferredArtist &&
    artists.length === 1 &&
    context.channelName &&
    artists[0]?.toLowerCase() === context.channelName.toLowerCase() &&
    context.inferredArtist.toLowerCase() !== context.channelName.toLowerCase()
  ) {
    artists = [context.inferredArtist];
  }

  let externalUrl: string;
  if (platform === 'bilibili') {
    externalUrl = context.partNumber
      ? `https://www.bilibili.com/video/${videoId}?p=${context.partNumber}`
      : context.startMs !== undefined
        ? `https://www.bilibili.com/video/${videoId}?t=${Math.floor(context.startMs / 1000)}`
        : `https://www.bilibili.com/video/${videoId}`;
  } else {
    externalUrl =
      context.startMs !== undefined
        ? `https://www.youtube.com/watch?v=${videoId}&t=${Math.floor(context.startMs / 1000)}s`
        : `https://www.youtube.com/watch?v=${videoId}`;
  }

  return {
    index,
    rawTitle: rawTitle.trim(),
    title: cleaned.title || stripped,
    artists,
    album: cleaned.album || context.inferredAlbum,
    partNumber: context.partNumber,
    startMs: context.startMs,
    durationMs: context.durationMs,
    likelyNonMusic,
    externalUrl,
  };
}

interface BiliViewPage {
  cid: number;
  page: number;
  part: string;
  duration: number;
}

interface BiliViewData {
  bvid: string;
  aid: number;
  title: string;
  desc?: string;
  pic?: string;
  duration?: number;
  owner?: { mid?: number; name?: string };
  pages?: BiliViewPage[];
}

function normalizeBiliPic(pic?: string): string | undefined {
  if (!pic) return undefined;
  const trimmed = pic.trim();
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (trimmed.startsWith('http://')) return `https://${trimmed.slice(7)}`;
  return trimmed;
}

async function resolveShortBilibiliUrl(rawUrl: string): Promise<string> {
  if (!/b23\.tv\//i.test(rawUrl)) return rawUrl;
  try {
    const res = await fetchWithRetry(
      rawUrl.trim(),
      {
        method: 'GET',
        redirect: 'follow',
        headers: { 'User-Agent': BILIBILI_UA },
      },
      { timeoutMs: 8_000, retries: 1 },
    );
    return res.url || rawUrl;
  } catch {
    return rawUrl;
  }
}

async function parseBilibiliVideoChapters(
  rawUrl: string,
  requestedMode: 'auto' | 'multi_part' | 'chapters',
  account?: AccountContext<BilibiliCredentials>,
): Promise<VideoChaptersParseResultDto> {
  const expanded = await resolveShortBilibiliUrl(rawUrl);
  const ref = extractBilibiliVideoRef(expanded);
  if (!ref) {
    throw new Error('未能识别 Bilibili 视频链接或 BV/av 号');
  }

  const queryParam = ref.bvid ? `bvid=${encodeURIComponent(ref.bvid)}` : `aid=${ref.aid}`;
  const headers: Record<string, string> = {
    'User-Agent': BILIBILI_UA,
    Referer: 'https://www.bilibili.com/',
    Accept: 'application/json',
  };
  if (account?.credentials.cookie?.trim()) {
    headers.Cookie = account.credentials.cookie.trim();
  }

  const res = await fetchWithRetry(
    `${getBilibiliApiBase()}/x/web-interface/view?${queryParam}`,
    { headers },
    { timeoutMs: 12_000, retries: 1 },
  );
  if (!res.ok) {
    throw new Error(`获取 Bilibili 视频详情失败 (HTTP ${res.status})`);
  }
  const envelope = (await res.json()) as { code: number; message?: string; data?: BiliViewData };
  if (envelope.code !== 0 || !envelope.data) {
    throw new Error(envelope.message || `获取 Bilibili 视频详情失败 (code ${envelope.code})`);
  }

  const data = envelope.data;
  const videoId = data.bvid || `av${data.aid}`;
  const channelName = data.owner?.name?.trim() || undefined;
  const channelId = data.owner?.mid ? String(data.owner.mid) : undefined;
  const totalDurationMs = data.duration ? Math.round(data.duration * 1000) : undefined;
  const { inferredArtist, inferredAlbum } = inferParentArtistAndAlbum(data.title, channelName);

  const pages = Array.isArray(data.pages) ? data.pages : [];
  const descChapters = parseChaptersFromDescription(data.desc || '', totalDurationMs);

  const availableModes: Array<'multi_part' | 'chapters'> = [];
  if (pages.length > 1) availableModes.push('multi_part');
  if (descChapters.length >= 2) availableModes.push('chapters');

  let mode: 'multi_part' | 'chapters';
  if (requestedMode === 'multi_part' && pages.length > 1) {
    mode = 'multi_part';
  } else if (requestedMode === 'chapters' && descChapters.length >= 2) {
    mode = 'chapters';
  } else if (pages.length > 1) {
    mode = 'multi_part';
  } else {
    mode = 'chapters';
  }

  const warnings: string[] = [];
  let entries: VideoChapterTrackDto[] = [];

  if (mode === 'multi_part') {
    entries = pages.map((p, idx) =>
      normalizeChapterTrack(p.part || `P${p.page}`, idx, 'bilibili', videoId, {
        inferredArtist,
        inferredAlbum,
        channelName,
        partNumber: p.page,
        durationMs: p.duration ? Math.round(p.duration * 1000) : undefined,
      }),
    );
  } else if (descChapters.length >= 2) {
    entries = descChapters.map((ch, idx) =>
      normalizeChapterTrack(ch.rawTitle, idx, 'bilibili', videoId, {
        inferredArtist,
        inferredAlbum,
        channelName,
        startMs: ch.startMs,
        durationMs: ch.durationMs,
      }),
    );
  } else {
    warnings.push('该 B 站视频为单 P 且简介中未检测到时间轴章节，已按单曲解析');
    entries = [
      normalizeChapterTrack(data.title, 0, 'bilibili', videoId, {
        inferredArtist,
        inferredAlbum,
        channelName,
        partNumber: 1,
        durationMs: totalDurationMs,
      }),
    ];
  }

  return {
    platform: 'bilibili',
    videoId,
    videoUrl: `https://www.bilibili.com/video/${videoId}`,
    videoTitle: data.title,
    channelName,
    channelId,
    coverUrl: normalizeBiliPic(data.pic),
    totalDurationMs,
    mode,
    availableModes,
    inferredArtist,
    inferredAlbum,
    entries,
    warnings,
  };
}

type JsonObj = Record<string, unknown>;

function isObj(v: unknown): v is JsonObj {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function getYtText(node: unknown): string {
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

function extractStructuredYouTubeChapters(
  nextPayload: JsonObj | null,
  totalDurationMs?: number,
): RawChapterEntry[] {
  if (!nextPayload) return [];
  const rawNodes: JsonObj[] = [];
  collectByKey(nextPayload, 'chapterRenderer', rawNodes);
  collectByKey(nextPayload, 'macroMarkersListItemRenderer', rawNodes);

  const byStart = new Map<number, string>();
  for (const node of rawNodes) {
    const title = getYtText(node.title);
    if (!title) continue;
    let startMs: number | null = null;
    if (typeof node.timeRangeStartMillis === 'number' && Number.isFinite(node.timeRangeStartMillis)) {
      startMs = Math.round(node.timeRangeStartMillis);
    } else {
      const timeDesc = getYtText(node.timeDescription);
      if (timeDesc) startMs = parseTimestampToMs(timeDesc);
    }
    if (startMs !== null && !byStart.has(startMs)) {
      byStart.set(startMs, title);
    }
  }

  const sorted = Array.from(byStart.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([startMs, rawTitle]) => ({ startMs, rawTitle }));

  if (sorted.length < 2) return [];
  return sorted.map((item, idx) => {
    const next = sorted[idx + 1];
    let durationMs: number | undefined;
    if (next && next.startMs > item.startMs) {
      durationMs = next.startMs - item.startMs;
    } else if (totalDurationMs && totalDurationMs > item.startMs) {
      durationMs = totalDurationMs - item.startMs;
    }
    return {
      rawTitle: item.rawTitle,
      startMs: item.startMs,
      durationMs,
    };
  });
}

async function parseYouTubeVideoChapters(rawUrl: string): Promise<VideoChaptersParseResultDto> {
  const videoId = extractYouTubeVideoId(rawUrl);
  if (!videoId) {
    throw new Error('未能识别 YouTube 视频链接或视频 ID');
  }

  const clientContext = {
    client: {
      clientName: 'WEB',
      clientVersion: '2.20260401.01.00',
      hl: 'en',
      gl: 'US',
    },
  };
  const headers: Record<string, string> = {
    'User-Agent': YT_UA,
    'Content-Type': 'application/json',
    Origin: 'https://www.youtube.com',
    Referer: `https://www.youtube.com/watch?v=${videoId}`,
  };

  const [playerRes, nextRes] = await Promise.all([
    fetchWithRetry(
      `${getYouTubeApiBase()}/player?prettyPrint=false`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ context: clientContext, videoId }),
      },
      { timeoutMs: 12_000, retries: 1 },
    ),
    fetchWithRetry(
      `${getYouTubeApiBase()}/next?prettyPrint=false`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ context: clientContext, videoId }),
      },
      { timeoutMs: 12_000, retries: 1 },
    ).catch(() => null),
  ]);

  if (!playerRes.ok) {
    throw new Error(`获取 YouTube 视频详情失败 (HTTP ${playerRes.status})`);
  }

  const playerJson = (await playerRes.json()) as JsonObj;
  const nextJson = nextRes && nextRes.ok ? ((await nextRes.json()) as JsonObj) : null;

  const details = isObj(playerJson.videoDetails) ? playerJson.videoDetails : null;
  if (!details) {
    throw new Error('未能获取 YouTube 视频元数据（可能为私享或已删除视频）');
  }

  const videoTitle = typeof details.title === 'string' ? details.title.trim() : videoId;
  const channelName = typeof details.author === 'string' ? details.author.trim() : undefined;
  const channelId = typeof details.channelId === 'string' ? details.channelId.trim() : undefined;
  const lengthSec = Number(details.lengthSeconds);
  const totalDurationMs = Number.isFinite(lengthSec) && lengthSec > 0 ? Math.round(lengthSec * 1000) : undefined;
  const shortDescription = typeof details.shortDescription === 'string' ? details.shortDescription : '';

  let coverUrl: string | undefined;
  if (isObj(details.thumbnail) && Array.isArray(details.thumbnail.thumbnails)) {
    const thumbs = details.thumbnail.thumbnails.filter(isObj);
    const best = thumbs[thumbs.length - 1];
    if (best && typeof best.url === 'string') coverUrl = best.url;
  }

  const { inferredArtist, inferredAlbum } = inferParentArtistAndAlbum(videoTitle, channelName);

  const structuredChapters = extractStructuredYouTubeChapters(nextJson, totalDurationMs);
  const descChapters = parseChaptersFromDescription(shortDescription, totalDurationMs);
  const bestChapters = structuredChapters.length >= descChapters.length ? structuredChapters : descChapters;

  const warnings: string[] = [];
  let entries: VideoChapterTrackDto[];
  if (bestChapters.length >= 2) {
    entries = bestChapters.map((ch, idx) =>
      normalizeChapterTrack(ch.rawTitle, idx, 'youtube', videoId, {
        inferredArtist,
        inferredAlbum,
        channelName,
        startMs: ch.startMs,
        durationMs: ch.durationMs,
      }),
    );
  } else {
    warnings.push('该 YouTube 视频未检测到时间轴章节（Chapters），已按单曲解析');
    entries = [
      normalizeChapterTrack(videoTitle, 0, 'youtube', videoId, {
        inferredArtist,
        inferredAlbum,
        channelName,
        durationMs: totalDurationMs,
      }),
    ];
  }

  return {
    platform: 'youtube',
    videoId,
    videoUrl: `https://www.youtube.com/watch?v=${videoId}`,
    videoTitle,
    channelName,
    channelId,
    coverUrl,
    totalDurationMs,
    mode: 'chapters',
    availableModes: bestChapters.length >= 2 ? ['chapters'] : [],
    inferredArtist,
    inferredAlbum,
    entries,
    warnings,
  };
}

export async function parseVideoChapters(
  url: string,
  options: {
    mode?: 'auto' | 'multi_part' | 'chapters';
    bilibiliAccount?: AccountContext<BilibiliCredentials>;
  } = {},
): Promise<VideoChaptersParseResultDto> {
  const trimmed = url.trim();
  const mode = options.mode ?? 'auto';

  if (
    /bilibili\.com|b23\.tv/i.test(trimmed) ||
    extractBilibiliVideoRef(trimmed) !== null
  ) {
    return parseBilibiliVideoChapters(trimmed, mode, options.bilibiliAccount);
  }

  if (
    /youtube\.com|youtu\.be/i.test(trimmed) ||
    extractYouTubeVideoId(trimmed) !== null
  ) {
    return parseYouTubeVideoChapters(trimmed);
  }

  throw new Error('仅支持 Bilibili（BV/av/视频链接）或 YouTube 视频链接的分 P 与章节拆解');
}
