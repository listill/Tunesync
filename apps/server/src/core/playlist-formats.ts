import type {
  ParsedTransferTrack,
  Platform,
  TransferFileFormat,
  TransferTextOrder,
} from '@tunesync/shared';

export interface ParsedPlaylistResult {
  playlistName: string;
  tracks: ParsedTransferTrack[];
  availablePlaylists?: Array<{ name: string; trackCount: number }>;
  warnings: string[];
}

const AUDIO_EXTENSIONS_RE = /\.(?:mp3|flac|wav|m4a|aac|ogg|ape|alac|wma|opus|aiff|dsf|dff)$/i;

function stripBom(content: string): string {
  return content.replace(/^\uFEFF/, '');
}

function derivePlaylistNameFromFileName(fileName?: string): string {
  if (!fileName) return '';
  const base = fileName.replace(/^.*[\\/]/, '').trim();
  return base.replace(/\.[^.]+$/, '').trim();
}

export function splitArtistNames(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[;/,、；]/)
    .map((part) => part.trim())
    .filter(Boolean);
}

export function parseDurationToMs(
  raw: string | undefined,
  headerIsMs = false,
): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  const hmsMatch = trimmed.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})(?:\.(\d+))?$/);
  if (hmsMatch) {
    const hours = hmsMatch[1] ? Number(hmsMatch[1]) : 0;
    const mins = Number(hmsMatch[2]);
    const secs = Number(hmsMatch[3]);
    const frac = hmsMatch[4] ? Number(`0.${hmsMatch[4]}`) : 0;
    if (Number.isFinite(hours) && Number.isFinite(mins) && Number.isFinite(secs)) {
      return Math.round(((hours * 60 + mins) * 60 + secs + frac) * 1000);
    }
    return undefined;
  }

  const num = Number(trimmed);
  if (!Number.isFinite(num) || num <= 0) return undefined;
  if (headerIsMs || num >= 10_000) {
    return Math.round(num);
  }
  return Math.round(num * 1000);
}

function splitTitleAndArtist(
  text: string,
  order: TransferTextOrder,
): { title: string; artists: string[] } {
  const trimmed = text.trim();
  if (!trimmed) {
    return { title: '', artists: [] };
  }

  // Unambiguous Chinese book-title format: 《歌名》 歌手 or 《歌名》 - 歌手
  const bookMatch = trimmed.match(/^《([^》]+)》\s*(?:[-–|/·•]\s*)?(.*)$/);
  if (bookMatch?.[1]) {
    return {
      title: bookMatch[1].trim(),
      artists: splitArtistNames(bookMatch[2]),
    };
  }

  // Delimiters in priority order: tab, spaced dash/en-dash, spaced pipe
  const separators = ['\t', ' - ', ' – ', ' | '];
  for (const sep of separators) {
    const idx = order === 'artist_title' ? trimmed.indexOf(sep) : trimmed.lastIndexOf(sep);
    if (idx > 0 && idx < trimmed.length - sep.length) {
      const left = trimmed.slice(0, idx).trim();
      const right = trimmed.slice(idx + sep.length).trim();
      if (left && right) {
        return order === 'artist_title'
          ? { title: right, artists: splitArtistNames(left) }
          : { title: left, artists: splitArtistNames(right) };
      }
    }
  }

  return { title: trimmed, artists: [] };
}

function inferSourceFromUrl(url: string | undefined): {
  sourcePlatform?: Platform;
  sourceTrackId?: string;
} {
  if (!url) return {};
  const trimmed = url.trim();
  const spotifyUri = trimmed.match(/^spotify:track:([A-Za-z0-9]+)$/i);
  if (spotifyUri?.[1]) {
    return { sourcePlatform: 'spotify', sourceTrackId: spotifyUri[1] };
  }
  const spotifyUrl = trimmed.match(/open\.spotify\.com\/track\/([A-Za-z0-9]+)/i);
  if (spotifyUrl?.[1]) {
    return { sourcePlatform: 'spotify', sourceTrackId: spotifyUrl[1] };
  }
  const neteaseUrl = trimmed.match(/music\.163\.com\/(?:#\/)?song\?id=(\d+)/i);
  if (neteaseUrl?.[1]) {
    return { sourcePlatform: 'netease', sourceTrackId: neteaseUrl[1] };
  }
  const qqUrl = trimmed.match(/y\.qq\.com\/.*songDetail\/([A-Za-z0-9]+)/i);
  if (qqUrl?.[1]) {
    return { sourcePlatform: 'qqmusic', sourceTrackId: qqUrl[1] };
  }
  const ytmUrl = trimmed.match(/(?:music\.)?youtube\.com\/watch\?.*v=([A-Za-z0-9_-]+)/i);
  if (ytmUrl?.[1]) {
    return { sourcePlatform: 'youtube_music', sourceTrackId: ytmUrl[1] };
  }
  return {};
}

const TITLE_HEADERS = new Set([
  'title',
  'track name',
  'track',
  'song',
  'song name',
  'name',
  '歌名',
  '曲名',
  '歌曲',
  '歌曲名',
  '标题',
]);

const ARTIST_HEADERS = new Set([
  'artist',
  'artists',
  'artist name',
  'artist name(s)',
  'singer',
  '歌手',
  '艺人',
  '艺术家',
]);

const ALBUM_HEADERS = new Set(['album', 'album name', '专辑', '专辑名']);
const ISRC_HEADERS = new Set(['isrc']);
const DURATION_HEADERS = new Set([
  'duration',
  'duration_ms',
  'duration (ms)',
  'duration(ms)',
  'durationms',
  'length',
  '时长',
]);
const URL_HEADERS = new Set([
  'url',
  'external_url',
  'externalurl',
  'track uri',
  'uri',
  'link',
  '链接',
]);

function normalizeHeaderName(cell: string): string {
  return cell.trim().toLowerCase().replace(/\s+/g, ' ');
}

function detectCsvDelimiter(firstLine: string): ',' | '\t' | ';' {
  let commas = 0;
  let tabs = 0;
  let semicolons = 0;
  let inQuotes = false;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (!inQuotes) {
      if (ch === ',') commas++;
      else if (ch === '\t') tabs++;
      else if (ch === ';') semicolons++;
    }
  }
  if (tabs > 0 && tabs >= commas) return '\t';
  if (commas > 0) return ',';
  if (semicolons > 0) return ';';
  return ',';
}

function extractFirstNonEmptyLine(text: string): string {
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf('\n', start);
    const end = nl === -1 ? text.length : nl;
    const line = text.slice(start, end).replace(/\r$/, '').trim();
    if (line.length > 0) return line;
    if (nl === -1) break;
    start = nl + 1;
  }
  return '';
}

function parseRfc4180Rows(content: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let i = 0;

  while (i < content.length) {
    const ch = content[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          i++;
        }
      } else {
        field += ch;
        i++;
      }
    } else {
      if (ch === '"' && field.trim().length === 0) {
        field = '';
        inQuotes = true;
        i++;
      } else if (ch === delimiter) {
        row.push(field);
        field = '';
        i++;
      } else if (ch === '\r') {
        if (content[i + 1] === '\n') {
          i += 2;
        } else {
          i++;
        }
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else if (ch === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
        i++;
      } else {
        field += ch;
        i++;
      }
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

export function detectFormat(content: string, fileName?: string): 'm3u8' | 'csv' | 'txt' | 'xml' {
  const cleaned = stripBom(content);
  const trimmed = cleaned.trim();
  const ext = fileName?.trim().toLowerCase().match(/\.([^.]+)$/)?.[1] ?? '';

  if (
    ext === 'xml' ||
    ext === 'plist' ||
    /^<\?xml\b/i.test(trimmed) ||
    /<plist\b/i.test(trimmed.slice(0, 600))
  ) {
    return 'xml';
  }
  if (trimmed.startsWith('#EXTM3U') || /^#EXTINF:/im.test(trimmed)) {
    return 'm3u8';
  }
  if (ext === 'm3u8' || ext === 'm3u') {
    return 'm3u8';
  }
  if (ext === 'csv' || ext === 'tsv') {
    return 'csv';
  }

  const firstLine = extractFirstNonEmptyLine(cleaned);
  if (firstLine) {
    const delimiter = detectCsvDelimiter(firstLine);
    const headerRow = parseRfc4180Rows(firstLine, delimiter)[0] ?? [];
    if (headerRow.length >= 2) {
      const normalized = headerRow.map(normalizeHeaderName);
      const hasKnownHeader = normalized.some(
        (h) =>
          TITLE_HEADERS.has(h) ||
          ARTIST_HEADERS.has(h) ||
          ALBUM_HEADERS.has(h) ||
          ISRC_HEADERS.has(h),
      );
      if (hasKnownHeader) {
        return 'csv';
      }
    }
  }

  return 'txt';
}

export function parseM3u8(
  content: string,
  textOrder: TransferTextOrder = 'artist_title',
): ParsedPlaylistResult {
  const cleaned = stripBom(content);
  const lines = cleaned.split(/\r?\n/);
  const tracks: ParsedTransferTrack[] = [];
  const warnings: string[] = [];
  let playlistName = '';

  let pending: {
    title?: string;
    artists?: string[];
    album?: string;
    durationMs?: number;
    rawLine?: string;
  } | null = null;

  const flushPending = (locationLine?: string) => {
    if (!pending) return;
    const title = pending.title?.trim();
    if (title) {
      const isUrl = Boolean(locationLine && /^https?:\/\//i.test(locationLine));
      const inferred = isUrl ? inferSourceFromUrl(locationLine) : {};
      tracks.push({
        index: tracks.length,
        title,
        artists: pending.artists ?? [],
        ...(pending.album ? { album: pending.album } : {}),
        ...(pending.durationMs ? { durationMs: pending.durationMs } : {}),
        ...(inferred.sourcePlatform ? { sourcePlatform: inferred.sourcePlatform } : {}),
        ...(inferred.sourceTrackId ? { sourceTrackId: inferred.sourceTrackId } : {}),
        ...(isUrl && locationLine ? { externalUrl: locationLine } : {}),
        rawLine: pending.rawLine ?? locationLine,
      });
    }
    pending = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.startsWith('#')) {
      if (/^#EXTM3U\b/i.test(line)) {
        continue;
      }
      const playlistMatch = line.match(/^#PLAYLIST\s*:(.*)$/i);
      if (playlistMatch) {
        const name = playlistMatch[1]?.trim();
        if (name) playlistName = name;
        continue;
      }
      const extinfMatch = line.match(/^#EXTINF\s*:\s*([^,]*),(.*)$/i);
      if (extinfMatch) {
        // If a previous #EXTINF had no location line, flush it before starting a new entry
        if (pending?.title) {
          flushPending();
        }
        const prevPending: {
          title?: string;
          artists?: string[];
          album?: string;
          durationMs?: number;
          rawLine?: string;
        } = pending ?? {};
        const secToken = extinfMatch[1]?.trim().match(/^(-?\d+(?:\.\d+)?)/)?.[1] ?? '';
        const secNum = secToken ? Number(secToken) : Number.NaN;
        const durationMs =
          Number.isFinite(secNum) && secNum > 0 ? Math.round(secNum * 1000) : undefined;
        const displayText = extinfMatch[2]?.trim() ?? '';
        const parsed = splitTitleAndArtist(displayText, textOrder);
        pending = {
          ...prevPending,
          title: parsed.title || displayText,
          artists: parsed.artists.length > 0 ? parsed.artists : prevPending.artists ?? [],
          ...(durationMs ? { durationMs } : {}),
          rawLine: line,
        };
        continue;
      }
      const extalbMatch = line.match(/^#EXTALB\s*:(.*)$/i);
      if (extalbMatch) {
        const album = extalbMatch[1]?.trim();
        if (album) {
          pending = { ...(pending ?? {}), album };
        }
        continue;
      }
      const extartMatch = line.match(/^#EXTART\s*:(.*)$/i);
      if (extartMatch) {
        const artists = splitArtistNames(extartMatch[1]);
        if (artists.length > 0) {
          pending = { ...(pending ?? {}), artists };
        }
        continue;
      }
      continue;
    }

    if (pending?.title) {
      flushPending(line);
      continue;
    }

    // Filename / URL fallback when #EXTINF is missing
    const isUrl = /^https?:\/\//i.test(line);
    const inferred = isUrl ? inferSourceFromUrl(line) : {};
    const strippedQuery = isUrl ? line.split(/[?#]/)[0] ?? line : line;
    const baseRaw = strippedQuery.replace(/^.*[\\/]/, '').trim();
    let decoded = baseRaw;
    try {
      decoded = decodeURIComponent(baseRaw);
    } catch {
      decoded = baseRaw;
    }
    const withoutExt = decoded.replace(AUDIO_EXTENSIONS_RE, '').trim();
    const withoutTrackNum = withoutExt
      .replace(/^\d{1,3}\s*[\.\)）、]\s+(?=\S)/, '')
      .trim();
    const parsed = splitTitleAndArtist(withoutTrackNum, textOrder);

    if (parsed.title) {
      tracks.push({
        index: tracks.length,
        title: parsed.title,
        artists:
          parsed.artists.length > 0 ? parsed.artists : pending?.artists ?? [],
        ...(pending?.album ? { album: pending.album } : {}),
        ...(inferred.sourcePlatform ? { sourcePlatform: inferred.sourcePlatform } : {}),
        ...(inferred.sourceTrackId ? { sourceTrackId: inferred.sourceTrackId } : {}),
        ...(isUrl ? { externalUrl: line } : {}),
        rawLine: line,
      });
    } else {
      warnings.push(`无法解析 M3U8 条目: ${line}`);
    }
    pending = null;
  }

  if (pending?.title) {
    flushPending();
  }

  return {
    playlistName: playlistName || '导入的 M3U8 歌单',
    tracks,
    warnings,
  };
}

export function parseCsv(content: string): ParsedPlaylistResult {
  const cleaned = stripBom(content).trim();
  const warnings: string[] = [];
  if (!cleaned) {
    return { playlistName: '导入的 CSV 歌单', tracks: [], warnings: ['CSV 内容为空'] };
  }

  const firstLine = extractFirstNonEmptyLine(cleaned);
  const delimiter = detectCsvDelimiter(firstLine);
  const rows = parseRfc4180Rows(cleaned, delimiter);
  if (rows.length === 0) {
    return { playlistName: '导入的 CSV 歌单', tracks: [], warnings: ['CSV 未包含有效行'] };
  }

  const headerCells = rows[0]!.map(normalizeHeaderName);
  let titleIdx = headerCells.findIndex((h) => TITLE_HEADERS.has(h));
  let artistIdx = headerCells.findIndex((h) => ARTIST_HEADERS.has(h));
  let albumIdx = headerCells.findIndex((h) => ALBUM_HEADERS.has(h));
  let isrcIdx = headerCells.findIndex((h) => ISRC_HEADERS.has(h));
  let durationIdx = headerCells.findIndex((h) => DURATION_HEADERS.has(h));
  let urlIdx = headerCells.findIndex((h) => URL_HEADERS.has(h));
  const playlistIdx = headerCells.findIndex(
    (h) => h === 'playlist' || h === 'playlist name' || h === '歌单',
  );

  let dataStartRow = 1;
  const durationHeaderIsMs =
    durationIdx >= 0 && (headerCells[durationIdx]?.includes('ms') ?? false);

  if (titleIdx < 0) {
    const anyKnownHeader =
      artistIdx >= 0 || albumIdx >= 0 || isrcIdx >= 0 || durationIdx >= 0 || urlIdx >= 0;
    if (!anyKnownHeader) {
      warnings.push('未检测到标准 CSV 表头，已默认按第 1 列为歌名、第 2 列为歌手解析');
      titleIdx = 0;
      artistIdx = rows[0]!.length > 1 ? 1 : -1;
      albumIdx = rows[0]!.length > 2 ? 2 : -1;
      dataStartRow = 0;
    } else {
      titleIdx = 0;
      warnings.push('CSV 表头缺少明确的歌名列，已使用第 1 列作为歌名');
    }
  }

  let playlistName = '';
  const tracks: ParsedTransferTrack[] = [];

  for (let r = dataStartRow; r < rows.length; r++) {
    const row = rows[r]!;
    const title = (row[titleIdx] ?? '').trim();
    if (!title) {
      warnings.push(`第 ${r + 1} 行缺少歌名，已跳过`);
      continue;
    }

    if (!playlistName && playlistIdx >= 0) {
      const candidateName = (row[playlistIdx] ?? '').trim();
      if (candidateName) playlistName = candidateName;
    }

    const artists = artistIdx >= 0 ? splitArtistNames(row[artistIdx]) : [];
    const album = albumIdx >= 0 ? (row[albumIdx] ?? '').trim() || undefined : undefined;
    const isrcRaw = isrcIdx >= 0 ? (row[isrcIdx] ?? '').trim().toUpperCase() : '';
    const isrc = isrcRaw || undefined;
    const durationMs =
      durationIdx >= 0 ? parseDurationToMs(row[durationIdx], durationHeaderIsMs) : undefined;
    const externalUrl = urlIdx >= 0 ? (row[urlIdx] ?? '').trim() || undefined : undefined;
    const inferred = inferSourceFromUrl(externalUrl);

    tracks.push({
      index: tracks.length,
      title,
      artists,
      ...(album ? { album } : {}),
      ...(durationMs ? { durationMs } : {}),
      ...(isrc ? { isrc } : {}),
      ...(inferred.sourcePlatform ? { sourcePlatform: inferred.sourcePlatform } : {}),
      ...(inferred.sourceTrackId ? { sourceTrackId: inferred.sourceTrackId } : {}),
      ...(externalUrl ? { externalUrl } : {}),
      rawLine: row.join(delimiter),
    });
  }

  return {
    playlistName: playlistName || '导入的 CSV 歌单',
    tracks,
    warnings,
  };
}

export function parsePlainText(
  content: string,
  textOrder: TransferTextOrder = 'title_artist',
): ParsedPlaylistResult {
  const cleaned = stripBom(content);
  const lines = cleaned.split(/\r?\n/);
  const tracks: ParsedTransferTrack[] = [];
  const warnings: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#') || trimmed.startsWith('//')) continue;

    // Strip leading numbering or list bullets: "1. ", "02、", "[3] ", "1) ", "- "
    const stripped = trimmed
      .replace(/^\s*(?:\[\d+\]\s*|\(\d+\)\s*|\d+\s*[、\)）]\s*|\d+\.\s+(?=\S)|[-*•]\s+)/, '')
      .trim();
    if (!stripped) continue;

    const parsed = splitTitleAndArtist(stripped, textOrder);
    if (!parsed.title) {
      warnings.push(`无法解析文本行: ${trimmed}`);
      continue;
    }

    tracks.push({
      index: tracks.length,
      title: parsed.title,
      artists: parsed.artists,
      rawLine: trimmed,
    });
  }

  return {
    playlistName: '导入的文本歌单',
    tracks,
    warnings,
  };
}

type PlistValue =
  | string
  | number
  | boolean
  | null
  | PlistValue[]
  | { [key: string]: PlistValue };

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    })
    .replace(/&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function escapeXmlText(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Lightweight, zero-dependency recursive Apple Plist XML parser for Apple Music / iTunes Library.xml.
 */
function parseApplePlistXml(xml: string): PlistValue {
  const cleaned = stripBom(xml)
    .replace(/<\?xml[\s\S]*?\?>/gi, '')
    .replace(/<!DOCTYPE[\s\S]*?>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  const plistOpen = cleaned.match(/<plist\b[^>]*>/i);
  let pos = plistOpen ? (plistOpen.index ?? 0) + plistOpen[0].length : 0;
  const len = cleaned.length;

  const skipWs = () => {
    while (pos < len && /\s/.test(cleaned[pos]!)) pos += 1;
  };

  const readTag = (): { name: string; closing: boolean; selfClosing: boolean } | null => {
    skipWs();
    if (pos >= len || cleaned[pos] !== '<') return null;
    const end = cleaned.indexOf('>', pos);
    if (end < 0) return null;
    const inside = cleaned.slice(pos + 1, end).trim();
    pos = end + 1;
    if (inside.startsWith('/')) {
      return { name: inside.slice(1).trim().toLowerCase(), closing: true, selfClosing: false };
    }
    const selfClosing = inside.endsWith('/');
    const tagBody = selfClosing ? inside.slice(0, -1).trim() : inside;
    const name = (tagBody.split(/\s+/)[0] ?? '').toLowerCase();
    return { name, closing: false, selfClosing };
  };

  const readTextUntilClosing = (tagName: string): string => {
    const closeTag = `</${tagName}>`;
    const idx = cleaned.indexOf(closeTag, pos);
    if (idx < 0) {
      const rest = cleaned.slice(pos);
      pos = len;
      return decodeXmlEntities(rest);
    }
    const text = cleaned.slice(pos, idx);
    pos = idx + closeTag.length;
    return decodeXmlEntities(text);
  };

  const parseValue = (): PlistValue => {
    const tag = readTag();
    if (!tag || tag.closing) return null;
    if (tag.name === 'true') return true;
    if (tag.name === 'false') return false;
    if (tag.name === 'string' || tag.name === 'date' || tag.name === 'data') {
      return tag.selfClosing ? '' : readTextUntilClosing(tag.name);
    }
    if (tag.name === 'integer' || tag.name === 'real') {
      if (tag.selfClosing) return 0;
      const raw = readTextUntilClosing(tag.name).trim();
      const num = Number(raw);
      return Number.isFinite(num) ? num : raw;
    }
    if (tag.name === 'dict') {
      if (tag.selfClosing) return {};
      const obj: Record<string, PlistValue> = {};
      while (pos < len) {
        skipWs();
        if (cleaned.startsWith('</dict>', pos)) {
          pos += '</dict>'.length;
          break;
        }
        const keyTag = readTag();
        if (!keyTag || keyTag.closing) break;
        if (keyTag.name !== 'key') continue;
        const key = keyTag.selfClosing ? '' : readTextUntilClosing('key');
        obj[key] = parseValue();
      }
      return obj;
    }
    if (tag.name === 'array') {
      if (tag.selfClosing) return [];
      const arr: PlistValue[] = [];
      while (pos < len) {
        skipWs();
        if (cleaned.startsWith('</array>', pos)) {
          pos += '</array>'.length;
          break;
        }
        const before = pos;
        const val = parseValue();
        if (pos === before) break;
        arr.push(val);
      }
      return arr;
    }
    return null;
  };

  return parseValue();
}

const ALL_XML_TRACKS_SENTINEL = '__ALL_LIBRARY_TRACKS__';

export function parseAppleMusicXml(
  content: string,
  xmlPlaylistName?: string,
): ParsedPlaylistResult {
  const warnings: string[] = [];
  const root = parseApplePlistXml(content);
  if (!root || typeof root !== 'object' || Array.isArray(root)) {
    warnings.push('无法解析 Apple Music / iTunes XML Plist 结构，请确认导出的是标准 .xml 文件');
    return { playlistName: 'Apple Music XML', tracks: [], warnings };
  }

  const rootDict = root as Record<string, PlistValue>;
  const tracksDict =
    rootDict.Tracks && typeof rootDict.Tracks === 'object' && !Array.isArray(rootDict.Tracks)
      ? (rootDict.Tracks as Record<string, PlistValue>)
      : {};

  const trackById = new Map<string, ParsedTransferTrack>();
  const allTrackIds: string[] = [];

  for (const [keyId, rawVal] of Object.entries(tracksDict)) {
    if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
    const item = rawVal as Record<string, PlistValue>;
    const title = typeof item.Name === 'string' ? item.Name.trim() : '';
    if (!title) continue;
    const artistRaw =
      typeof item.Artist === 'string' && item.Artist.trim()
        ? item.Artist
        : typeof item['Album Artist'] === 'string'
          ? item['Album Artist']
          : '';
    const album = typeof item.Album === 'string' && item.Album.trim() ? item.Album.trim() : undefined;
    const totalTime =
      typeof item['Total Time'] === 'number' && Number.isFinite(item['Total Time']) && item['Total Time'] > 0
        ? Math.round(item['Total Time'])
        : undefined;
    const comments = typeof item.Comments === 'string' ? item.Comments : '';
    const isrcMatch = comments.match(/\b([A-Z]{2}[A-Z0-9]{3}\d{7})\b/i);
    const trackId =
      typeof item['Track ID'] === 'number' || typeof item['Track ID'] === 'string'
        ? String(item['Track ID'])
        : keyId;

    allTrackIds.push(trackId);
    trackById.set(trackId, {
      index: allTrackIds.length - 1,
      title,
      artists: splitArtistNames(artistRaw),
      ...(album ? { album } : {}),
      ...(totalTime ? { durationMs: totalTime } : {}),
      ...(isrcMatch?.[1] ? { isrc: isrcMatch[1].toUpperCase() } : {}),
      sourcePlatform: 'apple_music',
      sourceTrackId: trackId,
    });
  }

  // Extract playlists from XML if present
  const rawPlaylists = Array.isArray(rootDict.Playlists) ? rootDict.Playlists : [];
  const parsedPlaylists: Array<{
    name: string;
    isSystem: boolean;
    trackIds: string[];
  }> = [];

  for (const plVal of rawPlaylists) {
    if (!plVal || typeof plVal !== 'object' || Array.isArray(plVal)) continue;
    const pl = plVal as Record<string, PlistValue>;
    const name = typeof pl.Name === 'string' ? pl.Name.trim() : '';
    if (!name) continue;
    const itemsArr = Array.isArray(pl['Playlist Items']) ? pl['Playlist Items'] : [];
    const tids: string[] = [];
    for (const entry of itemsArr) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const tid = (entry as Record<string, PlistValue>)['Track ID'];
      if (tid !== undefined && tid !== null) {
        const key = String(tid);
        if (trackById.has(key)) tids.push(key);
      }
    }
    if (tids.length === 0) continue;
    const isSystem = Boolean(pl.Master) || pl['Distinguished Kind'] !== undefined;
    parsedPlaylists.push({ name, isSystem, trackIds: tids });
  }

  const userPlaylists = parsedPlaylists.filter((p) => !p.isSystem);
  const selectable = userPlaylists.length > 0 ? userPlaylists : parsedPlaylists;

  const availablePlaylists: Array<{ name: string; trackCount: number }> = selectable.map((p) => ({
    name: p.name,
    trackCount: p.trackIds.length,
  }));
  if (allTrackIds.length > 0 && availablePlaylists.length > 1) {
    availablePlaylists.push({
      name: ALL_XML_TRACKS_SENTINEL,
      trackCount: allTrackIds.length,
    });
  }

  let chosenName = 'Apple Music Library XML';
  let chosenTrackIds: string[] = allTrackIds;

  if (xmlPlaylistName && xmlPlaylistName !== ALL_XML_TRACKS_SENTINEL) {
    const found = parsedPlaylists.find((p) => p.name === xmlPlaylistName);
    if (found) {
      chosenName = found.name;
      chosenTrackIds = found.trackIds;
    }
  } else if (!xmlPlaylistName && selectable.length > 0) {
    chosenName = selectable[0]!.name;
    chosenTrackIds = selectable[0]!.trackIds;
  }

  const tracks: ParsedTransferTrack[] = chosenTrackIds
    .map((id, idx) => {
      const t = trackById.get(id);
      return t ? { ...t, index: idx } : null;
    })
    .filter((t): t is ParsedTransferTrack => t !== null);

  if (selectable.length > 1) {
    warnings.push(
      `检测到 Apple Music XML 中包含 ${selectable.length} 个歌单，当前已加载「${chosenName}」（${tracks.length} 首），可在上方切换其他歌单`,
    );
  }

  return {
    playlistName: chosenName,
    tracks,
    ...(availablePlaylists.length > 0 ? { availablePlaylists } : {}),
    warnings,
  };
}

export function serializeToAppleMusicXml(
  tracks: ParsedTransferTrack[],
  playlistName = 'Tunesync Export',
): string {
  const nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple Computer//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '\t<key>Major Version</key><integer>1</integer>',
    '\t<key>Minor Version</key><integer>1</integer>',
    `\t<key>Date</key><date>${nowIso}</date>`,
    '\t<key>Application Version</key><string>Tunesync</string>',
    '\t<key>Tracks</key>',
    '\t<dict>',
  ];

  tracks.forEach((track, idx) => {
    const id = idx + 1;
    lines.push(`\t\t<key>${id}</key>`);
    lines.push('\t\t<dict>');
    lines.push(`\t\t\t<key>Track ID</key><integer>${id}</integer>`);
    lines.push(`\t\t\t<key>Name</key><string>${escapeXmlText(track.title)}</string>`);
    if (track.artists.length > 0) {
      lines.push(
        `\t\t\t<key>Artist</key><string>${escapeXmlText(track.artists.join(', '))}</string>`,
      );
    }
    if (track.album?.trim()) {
      lines.push(`\t\t\t<key>Album</key><string>${escapeXmlText(track.album.trim())}</string>`);
    }
    if (typeof track.durationMs === 'number' && track.durationMs > 0) {
      lines.push(`\t\t\t<key>Total Time</key><integer>${Math.round(track.durationMs)}</integer>`);
    }
    if (track.isrc?.trim()) {
      lines.push(
        `\t\t\t<key>Comments</key><string>${escapeXmlText(`ISRC:${track.isrc.trim()}`)}</string>`,
      );
    }
    lines.push('\t\t\t<key>Kind</key><string>MPEG audio file</string>');
    lines.push('\t\t</dict>');
  });

  lines.push('\t</dict>');
  lines.push('\t<key>Playlists</key>');
  lines.push('\t<array>');
  lines.push('\t\t<dict>');
  lines.push(`\t\t\t<key>Name</key><string>${escapeXmlText(playlistName.trim() || 'Tunesync Export')}</string>`);
  lines.push('\t\t\t<key>Playlist ID</key><integer>1000</integer>');
  lines.push('\t\t\t<key>All Items</key><true/>');
  lines.push('\t\t\t<key>Playlist Items</key>');
  lines.push('\t\t\t<array>');
  tracks.forEach((_track, idx) => {
    lines.push('\t\t\t\t<dict>');
    lines.push(`\t\t\t\t\t<key>Track ID</key><integer>${idx + 1}</integer>`);
    lines.push('\t\t\t\t</dict>');
  });
  lines.push('\t\t\t</array>');
  lines.push('\t\t</dict>');
  lines.push('\t</array>');
  lines.push('</dict>');
  lines.push('</plist>');
  return `${lines.join('\n')}\n`;
}

export function parsePlaylistContent(params: {
  content: string;
  fileName?: string;
  format?: TransferFileFormat;
  textOrder?: TransferTextOrder;
  xmlPlaylistName?: string;
}): ParsedPlaylistResult & { detectedFormat: 'm3u8' | 'csv' | 'txt' | 'xml' } {
  const detectedFormat =
    params.format && params.format !== 'auto'
      ? params.format
      : detectFormat(params.content, params.fileName);

  const result =
    detectedFormat === 'xml'
      ? parseAppleMusicXml(params.content, params.xmlPlaylistName)
      : detectedFormat === 'm3u8'
        ? parseM3u8(params.content, params.textOrder ?? 'artist_title')
        : detectedFormat === 'csv'
          ? parseCsv(params.content)
          : parsePlainText(params.content, params.textOrder ?? 'title_artist');

  const nameFromFile = derivePlaylistNameFromFileName(params.fileName);
  const playlistName =
    (detectedFormat === 'xml' && result.playlistName !== 'Apple Music Library XML') ||
    (detectedFormat === 'm3u8' && result.playlistName !== '导入的 M3U8 歌单')
      ? result.playlistName
      : nameFromFile || result.playlistName;

  return {
    ...result,
    playlistName,
    detectedFormat,
  };
}

export function serializeToM3u8(
  tracks: ParsedTransferTrack[],
  playlistName = 'Tunesync Export',
): string {
  const lines: string[] = ['#EXTM3U'];
  if (playlistName.trim()) {
    lines.push(`#PLAYLIST:${playlistName.trim()}`);
  }
  for (const track of tracks) {
    const durationSec =
      typeof track.durationMs === 'number' && track.durationMs > 0
        ? Math.round(track.durationMs / 1000)
        : -1;
    const artistPart = track.artists.join(', ');
    const display = artistPart ? `${artistPart} - ${track.title}` : track.title;
    lines.push(`#EXTINF:${durationSec},${display}`);
    if (track.album?.trim()) {
      lines.push(`#EXTALB:${track.album.trim()}`);
    }
    const location = track.externalUrl?.trim() || `${display}.mp3`;
    lines.push(location);
  }
  return `${lines.join('\n')}\n`;
}

function escapeCsvCell(value: string): string {
  if (/[",\r\n]/.test(value)) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function serializeToCsv(tracks: ParsedTransferTrack[]): string {
  const header = ['Title', 'Artists', 'Album', 'Duration(ms)', 'ISRC', 'Platform', 'URL'];
  const rows: string[] = [header.join(',')];
  for (const track of tracks) {
    const cols = [
      track.title,
      track.artists.join('; '),
      track.album ?? '',
      typeof track.durationMs === 'number' && track.durationMs > 0 ? String(track.durationMs) : '',
      track.isrc ?? '',
      track.sourcePlatform ?? '',
      track.externalUrl ?? '',
    ];
    rows.push(cols.map(escapeCsvCell).join(','));
  }
  return `\uFEFF${rows.join('\n')}\n`;
}

export function serializeToPlainText(
  tracks: ParsedTransferTrack[],
  textOrder: TransferTextOrder = 'title_artist',
): string {
  const lines: string[] = [];
  for (const track of tracks) {
    const artistPart = track.artists.join(' / ');
    if (artistPart) {
      lines.push(
        textOrder === 'artist_title'
          ? `${artistPart} - ${track.title}`
          : `${track.title} - ${artistPart}`,
      );
    } else {
      lines.push(track.title);
    }
  }
  return `${lines.join('\n')}\n`;
}
