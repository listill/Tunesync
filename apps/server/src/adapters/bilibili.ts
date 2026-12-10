import crypto from 'node:crypto';
import {
  resolveVideoContentPriorities,
  type BilibiliCreatorSearchResultDto,
  type CanonicalTrack,
  type PlaylistSummary,
} from '@tunesync/shared';
import {
  type AccountContext,
  type AuthHealth,
  type BilibiliCredentials,
  type MusicPlatformAdapter,
  type SearchQuery,
  type VideoQualityInspection,
  computeTrackListFingerprint,
  fetchWithRetry,
  RateLimitError,
} from './base.js';
import { isOfficialMusicChannel, matchesPreferredCreator } from '../core/video-matcher.js';
import { parseCreatorFeedPlaylistId } from '../core/video-creator-feed.js';

class AdapterError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = 'AdapterError';
  }
}

function extractCookieValue(cookieStr: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`(?:^|;\\s*)${escaped}=([^;]+)`).exec(cookieStr);
  return m?.[1]?.trim() ?? '';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const DEFAULT_BILIBILI_API_BASE = 'https://api.bilibili.com';
const BILIBILI_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

export const BILIBILI_TOVIEW_PLAYLIST_ID = 'toview';

// Official Bilibili WBI mixin permutation table
const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29,
  28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25,
  54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
];

function getBilibiliApiBase(): string {
  return (process.env.BILIBILI_API_BASE || DEFAULT_BILIBILI_API_BASE).replace(/\/+$/, '');
}

export function computeBilibiliMixinKey(imgKey: string, subKey: string): string {
  const orig = `${imgKey}${subKey}`;
  return MIXIN_KEY_ENC_TAB.map((i) => orig[i] ?? '')
    .join('')
    .slice(0, 32);
}

export function computeBilibiliTicketHexSign(tsSec: number): string {
  return crypto.createHmac('sha256', 'XgwSnGZ1p').update(`ts${tsSec}`).digest('hex');
}

export function signBilibiliWbiParams(
  params: Record<string, string | number>,
  imgKey: string,
  subKey: string,
  wtsSec = Math.floor(Date.now() / 1000),
): URLSearchParams {
  const mixinKey = computeBilibiliMixinKey(imgKey, subKey);
  const allParams: Record<string, string> = {};
  for (const [k, v] of Object.entries(params)) {
    allParams[k] = String(v).replace(/[!'()*]/g, '');
  }
  allParams.wts = String(wtsSec);

  const sortedKeys = Object.keys(allParams).sort();
  const query = sortedKeys
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(allParams[k]!)}`)
    .join('&');
  const wRid = crypto.createHash('md5').update(`${query}${mixinKey}`).digest('hex');

  const out = new URLSearchParams();
  for (const k of sortedKeys) {
    out.set(k, allParams[k]!);
  }
  out.set('w_rid', wRid);
  return out;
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
  return s
    .replace(/\\'/g, "'")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .trim();
}

export function parseBilibiliCurlOrCookie(rawInput: string): {
  cookie: string;
  uid?: string;
  buvid3?: string;
} {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('请粘贴来自 bilibili.com 的 Cookie 或 Copy as cURL 内容');
  }

  let cookie = '';

  if (/^\s*curl\b/i.test(trimmed)) {
    const normalized = trimmed.replace(/\\\r?\n/g, ' ');
    const headerRegex =
      /(?:-H|--header)\s+(\$'(?:\\.|[^'])*'|'(?:[^']*)'|"(?:\\.|[^"])*")/gi;
    let m: RegExpExecArray | null;
    while ((m = headerRegex.exec(normalized)) !== null) {
      const headerLine = unquoteShellValue(m[1] ?? '');
      const colonIdx = headerLine.indexOf(':');
      if (colonIdx <= 0) continue;
      const name = headerLine.slice(0, colonIdx).trim().toLowerCase();
      const val = headerLine.slice(colonIdx + 1).trim();
      if (name === 'cookie' && val) {
        cookie = val;
        break;
      }
    }

    if (!cookie) {
      const cookieFlagRegex =
        /(?:-b|--cookie)\s+(\$'(?:\\.|[^'])*'|'(?:[^']*)'|"(?:\\.|[^"])*")/i;
      const cm = cookieFlagRegex.exec(normalized);
      if (cm?.[1]) {
        cookie = unquoteShellValue(cm[1]);
      }
    }

    if (!cookie) {
      throw new Error(
        '未能从 Copy as cURL 中提取 Cookie 字段，请确认复制的是已登录状态的 bilibili.com 请求（需包含 -b 或 Cookie 请求头）。',
      );
    }
  } else if (/^cookie\s*:/im.test(trimmed)) {
    for (const line of trimmed.split(/\r?\n/)) {
      const colonIdx = line.indexOf(':');
      if (colonIdx <= 0) continue;
      const name = line.slice(0, colonIdx).trim().toLowerCase();
      const val = line.slice(colonIdx + 1).trim();
      if (name === 'cookie' && val) {
        cookie = val;
        break;
      }
    }
  } else {
    cookie = trimmed.replace(/^cookie\s*:\s*/i, '');
  }

  // Strip any stray CR/LF or ASCII control chars so HTTP Headers never reject the Cookie value
  cookie = cookie.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim();

  if (!cookie || !extractCookieValue(cookie, 'SESSDATA')) {
    throw new Error(
      '未在 Cookie 中检测到 SESSDATA 字段。请先登录 bilibili.com，再复制包含完整 Cookie 的请求（Copy as cURL）或 Cookie 字符串。',
    );
  }

  const uid = extractCookieValue(cookie, 'DedeUserID') || undefined;
  const buvid3 = extractCookieValue(cookie, 'buvid3') || undefined;
  return { cookie, uid, buvid3 };
}

export function extractBilibiliPlaylistId(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  if (/^creator:/i.test(trimmed)) return trimmed;
  if (/^(toview|watchlater|稍后再看)$/i.test(trimmed)) {
    return BILIBILI_TOVIEW_PLAYLIST_ID;
  }
  const fidMatch = /[?&]fid=(\d+)/i.exec(trimmed);
  if (fidMatch?.[1]) return fidMatch[1];
  const mlMatch = /\/medialist\/detail\/ml(\d+)/i.exec(trimmed) || /^ml(\d+)$/i.exec(trimmed);
  if (mlMatch?.[1]) return mlMatch[1];
  if (/^\d+$/.test(trimmed)) return trimmed;
  return trimmed;
}

function stripHtmlTags(raw: string): string {
  return raw
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function parseDurationTextToMs(raw: string | number | undefined): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.round(raw * 1000);
  }
  if (typeof raw !== 'string') return undefined;
  const parts = raw
    .trim()
    .split(':')
    .map((p) => Number.parseInt(p, 10));
  if (parts.some((n) => !Number.isFinite(n))) return undefined;
  if (parts.length === 2) {
    return (parts[0]! * 60 + parts[1]!) * 1000;
  }
  if (parts.length === 3) {
    return (parts[0]! * 3600 + parts[1]! * 60 + parts[2]!) * 1000;
  }
  return undefined;
}

function normalizeBilibiliCoverUrl(raw?: string): string | undefined {
  if (!raw?.trim()) return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith('//')) return `https:${trimmed}`;
  if (trimmed.startsWith('http://')) return `https://${trimmed.slice(7)}`;
  return trimmed;
}

interface BiliApiEnvelope<T> {
  code: number;
  message?: string;
  data?: T;
}

interface BiliNavData {
  isLogin?: boolean;
  uname?: string;
  mid?: number;
  wbi_img?: {
    img_url?: string;
    sub_url?: string;
  };
}

interface BiliFavFolder {
  id: number;
  fid: number;
  mid: number;
  attr: number;
  title: string;
  media_count: number;
  cover?: string;
}

interface BiliFavMedia {
  id: number; // aid
  bvid?: string;
  title: string;
  cover?: string;
  intro?: string;
  page?: number;
  duration?: number;
  attr?: number; // 9 means invalid/deleted video
  cnt_info?: {
    play?: number;
  };
  upper?: {
    mid?: number;
    name?: string;
  };
}

interface BiliToViewItem {
  aid: number;
  bvid?: string;
  title: string;
  pic?: string;
  videos?: number;
  duration?: number;
  state?: number;
  tid?: number;
  tname?: string;
  stat?: {
    view?: number;
  };
  owner?: {
    mid?: number;
    name?: string;
  };
}

interface BiliSearchVideoItem {
  aid: number;
  bvid?: string;
  title: string;
  author?: string;
  mid?: number;
  pic?: string;
  duration?: string | number;
  play?: number | string;
  typeid?: string;
  typename?: string;
  tag?: string;
  description?: string;
}

interface BiliSpaceArcItem {
  aid: number;
  bvid?: string;
  title: string;
  author?: string;
  mid?: number;
  pic?: string;
  length?: string;
}

interface BiliUserSearchItem {
  mid: number;
  uname: string;
  upic?: string;
  fans?: number;
  official_verify?: {
    type?: number; // 0 = personal (yellow V), 1 = org (blue V), -1 = none
    desc?: string;
  };
}

export class BilibiliAdapter implements MusicPlatformAdapter<BilibiliCredentials> {
  readonly platform = 'bilibili' as const;

  private wbiCache: { imgKey: string; subKey: string; fetchedAt: number } | null = null;
  private buvidCache: { b3?: string; b4?: string } | null = null;
  private readonly biliTicketCache = new Map<string, { ticket: string; expiresAtMs: number }>();
  private readonly bvidToAidCache = new Map<string, number>();
  private readonly videoQualityCache = new Map<string, VideoQualityInspection>();
  private readonly searchCache = new Map<string, { items: CanonicalTrack[]; fetchedAt: number }>();
  private readonly searchCooldownUntil = new Map<string, number>();
  private readonly writeCooldownUntil = new Map<string, number>();
  private readonly searchCooldownStrikes = new Map<string, { count: number; lastAt: number }>();
  private readonly writeCooldownStrikes = new Map<string, { count: number; lastAt: number }>();
  private lastSearchAt = 0;
  private searchRequestCount = 0;
  private readonly lastWriteAt = new Map<string, number>();
  private readonly writeBurstCount = new Map<string, number>();
  private readonly inflightPlaylistReads = new Map<string, Promise<CanonicalTrack[]>>();
  private readonly toviewCache = new Map<string, { tracks: CanonicalTrack[]; fetchedAt: number }>();

  getChannelCooldownRemainingSec(accountId: string, channel: 'search' | 'write'): number {
    const map = channel === 'write' ? this.writeCooldownUntil : this.searchCooldownUntil;
    const until = map.get(accountId) ?? 0;
    const rem = Math.ceil((until - Date.now()) / 1000);
    return rem > 0 ? rem : 0;
  }

  getRateLimitRemainingSec(accountId: string): number {
    return Math.max(
      this.getChannelCooldownRemainingSec(accountId, 'search'),
      this.getChannelCooldownRemainingSec(accountId, 'write'),
    );
  }

  private recordChannelRateLimit(accountId: string, channel: 'search' | 'write'): number {
    const strikeMap =
      channel === 'write' ? this.writeCooldownStrikes : this.searchCooldownStrikes;
    const cooldownMap = channel === 'write' ? this.writeCooldownUntil : this.searchCooldownUntil;
    const now = Date.now();
    const prev = strikeMap.get(accountId);
    const strikes = prev && now - prev.lastAt < 5 * 60_000 ? prev.count + 1 : 1;
    strikeMap.set(accountId, { count: strikes, lastAt: now });

    // Progressive backoff: 35s -> 65s -> 95s (capped at 95s)
    const cooldownSec = strikes === 1 ? 35 : strikes === 2 ? 65 : 95;
    cooldownMap.set(accountId, now + cooldownSec * 1000);
    return cooldownSec;
  }

  private clearChannelRateLimitStrikes(accountId: string, channel: 'search' | 'write'): void {
    const strikeMap =
      channel === 'write' ? this.writeCooldownStrikes : this.searchCooldownStrikes;
    strikeMap.delete(accountId);
  }

  private upsertCookieField(cookie: string, key: string, value: string): string {
    const trimmed = cookie.trim();
    if (!value) return trimmed;
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(`(^|;\\s*)${escaped}=[^;]*`);
    if (regex.test(trimmed)) {
      return trimmed.replace(regex, `$1${key}=${value}`);
    }
    return trimmed ? `${trimmed}; ${key}=${value}` : `${key}=${value}`;
  }

  private async ensureBuvidCookies(cookie: string): Promise<string> {
    let out = cookie.trim();
    const hasB3 = Boolean(extractCookieValue(out, 'buvid3'));
    const hasB4 = Boolean(extractCookieValue(out, 'buvid4'));
    if (hasB3 && hasB4) return out;

    if (!this.buvidCache) {
      try {
        const res = await fetchWithRetry(
          `${getBilibiliApiBase()}/x/frontend/finger/spi`,
          {
            headers: {
              'User-Agent': BILIBILI_UA,
              Referer: 'https://www.bilibili.com/',
              'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
            },
          },
          { timeoutMs: 8_000, retries: 1 },
        );
        if (res.ok) {
          const json = (await res.json()) as BiliApiEnvelope<{ b_3?: string; b_4?: string }>;
          if (json.code === 0 && (json.data?.b_3 || json.data?.b_4)) {
            this.buvidCache = {
              b3: json.data.b_3?.trim() || undefined,
              b4: json.data.b_4?.trim() || undefined,
            };
          }
        }
      } catch {
        // Non-fatal fallback
      }
    }

    if (!hasB3 && this.buvidCache?.b3) {
      out = this.upsertCookieField(out, 'buvid3', this.buvidCache.b3);
    }
    if (!hasB4 && this.buvidCache?.b4) {
      out = this.upsertCookieField(out, 'buvid4', this.buvidCache.b4);
    }
    return out;
  }

  private async ensureBiliTicket(
    accountId: string,
    cookie: string,
  ): Promise<string> {
    let out = cookie.trim();
    if (process.env.VITEST) return out;

    const nowSec = Math.floor(Date.now() / 1000);
    const existingTicket = extractCookieValue(out, 'bili_ticket');
    const existingExp = Number.parseInt(extractCookieValue(out, 'bili_ticket_expires'), 10);
    // Keep existing ticket if present and either no expiry cookie or > 1 hour left
    if (existingTicket && (!Number.isFinite(existingExp) || existingExp > nowSec + 3600)) {
      return out;
    }

    const cached = this.biliTicketCache.get(accountId);
    if (cached && cached.expiresAtMs > Date.now() + 3600_000) {
      return this.upsertCookieField(out, 'bili_ticket', cached.ticket);
    }

    try {
      const csrf = extractCookieValue(out, 'bili_jct');
      const hexsign = computeBilibiliTicketHexSign(nowSec);
      const qs = new URLSearchParams({
        key_id: 'ec02',
        hexsign,
        'context[ts]': String(nowSec),
        csrf,
      });
      const res = await fetchWithRetry(
        `${getBilibiliApiBase()}/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket?${qs.toString()}`,
        {
          method: 'POST',
          headers: {
            'User-Agent': BILIBILI_UA,
            Referer: 'https://www.bilibili.com/',
            Origin: 'https://www.bilibili.com',
            'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
          },
        },
        { timeoutMs: 8_000, retries: 0 },
      );
      if (res.ok) {
        const json = (await res.json()) as BiliApiEnvelope<{
          ticket?: string;
          ttl?: number;
          nav?: { img?: string; sub?: string };
        }>;
        const ticket = json.code === 0 ? json.data?.ticket?.trim() : '';
        if (ticket) {
          const ttlSec = Math.min(json.data?.ttl ?? 86_400, 86_400);
          this.biliTicketCache.set(accountId, {
            ticket,
            expiresAtMs: Date.now() + ttlSec * 1000,
          });
          out = this.upsertCookieField(out, 'bili_ticket', ticket);
          out = this.upsertCookieField(
            out,
            'bili_ticket_expires',
            String(nowSec + ttlSec),
          );
          // Bonus: GenWebTicket also returns WBI nav keys
          if (json.data?.nav?.img && json.data?.nav?.sub && !this.wbiCache) {
            const extractKey = (u: string) =>
              u.slice(u.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
            const imgKey = extractKey(json.data.nav.img);
            const subKey = extractKey(json.data.nav.sub);
            if (imgKey && subKey) {
              this.wbiCache = { imgKey, subKey, fetchedAt: Date.now() };
            }
          }
        }
      }
    } catch {
      // Non-fatal fallback
    }
    return out;
  }

  private buildHeaders(
    cookie: string,
    referer = 'https://www.bilibili.com/',
  ): Record<string, string> {
    let origin = 'https://www.bilibili.com';
    try {
      origin = new URL(referer).origin;
    } catch {
      // keep default origin
    }
    const headers: Record<string, string> = {
      'User-Agent': BILIBILI_UA,
      Referer: referer,
      Origin: origin,
      Accept: 'application/json, text/plain, */*',
      'Accept-Language': 'zh-CN,zh;q=0.9,en-US;q=0.8,en;q=0.7',
      'Sec-Fetch-Site': 'same-site',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
    };
    if (cookie.trim()) {
      headers.Cookie = cookie.trim();
    }
    return headers;
  }

  private async biliGet<T>(
    account: AccountContext<BilibiliCredentials>,
    pathAndQuery: string,
    options:
      | boolean
      | { requireBuvid3?: boolean; channel?: 'read' | 'search'; referer?: string } = false,
  ): Promise<T> {
    const opts =
      typeof options === 'boolean'
        ? { requireBuvid3: options, channel: 'read' as const }
        : {
            requireBuvid3: options.requireBuvid3 ?? false,
            channel: options.channel ?? ('read' as const),
            referer: options.referer,
          };

    // Only enforce search cooldown on search endpoints; never block normal playlist/library browsing!
    if (opts.channel === 'search') {
      const rem = this.getChannelCooldownRemainingSec(account.id, 'search');
      if (rem > 0) {
        throw new RateLimitError(
          'bilibili',
          rem,
          `Bilibili 搜索风控限流冷却中，请 ${rem} 秒后重试`,
        );
      }
    }

    let cookie = account.credentials.cookie?.trim() || '';
    if (opts.requireBuvid3) {
      cookie = await this.ensureBuvidCookies(cookie);
    }
    if (opts.channel === 'search') {
      cookie = await this.ensureBiliTicket(account.id, cookie);
    }

    const res = await fetchWithRetry(
      `${getBilibiliApiBase()}${pathAndQuery}`,
      {
        method: 'GET',
        headers: this.buildHeaders(cookie, opts.referer),
      },
      { timeoutMs: 12_000, retries: 1 },
    );

    if (res.status === 412 || res.status === 429) {
      const cooldownSec =
        opts.channel === 'search' ? this.recordChannelRateLimit(account.id, 'search') : 25;
      throw new RateLimitError(
        'bilibili',
        cooldownSec,
        `Bilibili 触发反爬/限流 (HTTP ${res.status})，需等待约 ${cooldownSec} 秒安全冷却`,
      );
    }
    if (!res.ok) {
      throw new AdapterError(`Bilibili API HTTP ${res.status}`, res.status, res.status >= 500);
    }

    const json = (await res.json()) as BiliApiEnvelope<T>;
    if (json.code === -799 || json.code === -412) {
      const cooldownSec =
        opts.channel === 'search' ? this.recordChannelRateLimit(account.id, 'search') : 25;
      throw new RateLimitError(
        'bilibili',
        cooldownSec,
        `Bilibili 请求过于频繁 (${json.code}: ${json.message || 'rate limited'})`,
      );
    }
    if (json.code === -101) {
      throw new AdapterError('Bilibili 登录凭证已过期，请更新 Cookie', 401, false);
    }
    if (json.code !== 0) {
      throw new AdapterError(
        `Bilibili API 错误 (${json.code}): ${json.message || '未知错误'}`,
        400,
        false,
      );
    }
    const dataObj =
      json.data && typeof json.data === 'object'
        ? (json.data as Record<string, unknown>)
        : null;
    if (dataObj && typeof dataObj.v_voucher === 'string' && dataObj.v_voucher.trim()) {
      const cooldownSec =
        opts.channel === 'search' ? this.recordChannelRateLimit(account.id, 'search') : 35;
      throw new RateLimitError(
        'bilibili',
        cooldownSec,
        `Bilibili 触发静默风控/人机校验 (v_voucher)，已进入 ${cooldownSec} 秒安全冷却，防止误判未找到`,
      );
    }
    if (opts.channel === 'search') {
      this.clearChannelRateLimitStrikes(account.id, 'search');
    }
    return json.data as T;
  }

  private async biliPostForm<T>(
    account: AccountContext<BilibiliCredentials>,
    endpoint: string,
    formFields: Record<string, string | number>,
    options?: { referer?: string },
  ): Promise<T> {
    const rem = this.getChannelCooldownRemainingSec(account.id, 'write');
    if (rem > 0) {
      throw new RateLimitError('bilibili', rem, `Bilibili 写入限流冷却中，请 ${rem} 秒后重试`);
    }

    let cookie = account.credentials.cookie?.trim() || '';
    const csrf = extractCookieValue(cookie, 'bili_jct');
    if (!cookie || !csrf) {
      throw new AdapterError(
        'Bilibili 写操作需要完整登录 Cookie（需包含 SESSDATA 与 bili_jct）',
        401,
        false,
      );
    }
    cookie = await this.ensureBuvidCookies(cookie);
    cookie = await this.ensureBiliTicket(account.id, cookie);

    const body = new URLSearchParams();
    for (const [k, v] of Object.entries(formFields)) {
      body.set(k, String(v));
    }
    body.set('csrf', csrf);

    const res = await fetchWithRetry(
      `${getBilibiliApiBase()}${endpoint}`,
      {
        method: 'POST',
        headers: {
          ...this.buildHeaders(cookie, options?.referer),
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
        body: body.toString(),
      },
      { timeoutMs: 12_000, retries: 1 },
    );

    if (res.status === 412 || res.status === 429) {
      const cooldownSec = this.recordChannelRateLimit(account.id, 'write');
      throw new RateLimitError(
        'bilibili',
        cooldownSec,
        `Bilibili 写入触发限流 (HTTP ${res.status})，需等待约 ${cooldownSec} 秒安全冷却`,
      );
    }
    if (!res.ok) {
      throw new AdapterError(`Bilibili POST HTTP ${res.status}`, res.status, res.status >= 500);
    }

    const json = (await res.json()) as BiliApiEnvelope<T>;
    if (json.code === -101 || json.code === -111) {
      throw new AdapterError('Bilibili Cookie 或 bili_jct (CSRF) 已失效，请重新导入', 401, false);
    }
    if (json.code === 11012 || json.code === 90001) {
      throw new AdapterError(
        `Bilibili 收藏夹或稍后再看已达容量上限 (${json.code}: ${json.message || 'limit reached'})`,
        400,
        false,
      );
    }
    if (json.code === -799 || json.code === -412) {
      const cooldownSec = this.recordChannelRateLimit(account.id, 'write');
      throw new RateLimitError('bilibili', cooldownSec, `Bilibili 写入限流 (${json.code})`);
    }
    if (json.code !== 0) {
      throw new AdapterError(
        `Bilibili 操作失败 (${json.code}): ${json.message || '未知错误'}`,
        400,
        false,
      );
    }
    this.clearChannelRateLimitStrikes(account.id, 'write');
    return json.data as T;
  }

  private async ensureWbiKeys(
    account: AccountContext<BilibiliCredentials>,
  ): Promise<{ imgKey: string; subKey: string }> {
    if (this.wbiCache && Date.now() - this.wbiCache.fetchedAt < 30 * 60_000) {
      return { imgKey: this.wbiCache.imgKey, subKey: this.wbiCache.subKey };
    }
    const nav = await this.biliGet<BiliNavData>(account, '/x/web-interface/nav', false);
    const imgUrl = nav?.wbi_img?.img_url || '';
    const subUrl = nav?.wbi_img?.sub_url || '';
    const extractKey = (u: string) => u.slice(u.lastIndexOf('/') + 1).replace(/\.[^.]+$/, '');
    const imgKey = extractKey(imgUrl) || '7cd084941338484aae1ad9425b84077c';
    const subKey = extractKey(subUrl) || '4932caff0ff746eab6f01bf08b70ac45';
    this.wbiCache = { imgKey, subKey, fetchedAt: Date.now() };
    return { imgKey, subKey };
  }

  private async biliWbiGet<T>(
    account: AccountContext<BilibiliCredentials>,
    endpoint: string,
    params: Record<string, string | number>,
    channel: 'read' | 'search' = 'search',
  ): Promise<T> {
    const { imgKey, subKey } = await this.ensureWbiKeys(account);
    const signed = signBilibiliWbiParams(params, imgKey, subKey);
    return this.biliGet<T>(account, `${endpoint}?${signed.toString()}`, {
      requireBuvid3: true,
      channel,
      referer: channel === 'search' ? 'https://search.bilibili.com/' : 'https://www.bilibili.com/',
    });
  }

  private async throttleSearch(): Promise<void> {
    if (process.env.VITEST) return;
    this.searchRequestCount += 1;
    // Gentle cadence (900-1400ms) + brief breather every 25 searches to stay under Gaia WAF sliding window
    const isBreather = this.searchRequestCount % 25 === 0;
    const minIntervalMs = isBreather
      ? 2500 + Math.floor(Math.random() * 1500)
      : 900 + Math.floor(Math.random() * 500);
    const elapsed = Date.now() - this.lastSearchAt;
    if (elapsed < minIntervalMs) {
      await sleep(minIntervalMs - elapsed);
    }
    this.lastSearchAt = Date.now();
  }

  private async throttleWrite(accountId: string): Promise<void> {
    if (process.env.VITEST) return;
    const prevCount = this.writeBurstCount.get(accountId) ?? 0;
    const nextCount = prevCount + 1;
    this.writeBurstCount.set(accountId, nextCount);

    // Human-like write pacing (1.8-2.6s) + 9-12s breather every 18 writes to avoid 60s fav WAF cliff
    const isBreather = nextCount > 1 && nextCount % 18 === 0;
    const minIntervalMs = isBreather
      ? 9000 + Math.floor(Math.random() * 3000)
      : 1800 + Math.floor(Math.random() * 800);
    const lastAt = this.lastWriteAt.get(accountId) ?? 0;
    const elapsed = Date.now() - lastAt;
    if (lastAt > 0 && elapsed < minIntervalMs) {
      await sleep(minIntervalMs - elapsed);
    }
    this.lastWriteAt.set(accountId, Date.now());
  }

  async checkAuthHealth(account: AccountContext<BilibiliCredentials>): Promise<AuthHealth> {
    try {
      if (account.credentials.mode === 'public_only') {
        await this.biliGet<BiliNavData>(account, '/x/web-interface/nav', false);
        return {
          status: 'ACTIVE',
          message: '公开模式可用（仅支持读取公开收藏夹与搜索）',
        };
      }
      const nav = await this.biliGet<BiliNavData>(account, '/x/web-interface/nav', false);
      if (!nav?.isLogin) {
        return {
          status: 'EXPIRED',
          message: 'Bilibili Cookie 未登录或已过期，请重新复制浏览器 Cookie',
        };
      }
      const csrf = extractCookieValue(account.credentials.cookie || '', 'bili_jct');
      if (nav.mid && account.credentials.uid !== String(nav.mid) && account.onCredentialsUpdated) {
        await account.onCredentialsUpdated({
          ...account.credentials,
          uid: String(nav.mid),
        });
      }
      return {
        status: 'ACTIVE',
        message: csrf
          ? `已登录 Bilibili：${nav.uname || nav.mid}`
          : `已登录（${nav.uname || nav.mid}），缺少 bili_jct，写入可能受限`,
      };
    } catch (err) {
      if (err instanceof RateLimitError) {
        return { status: 'RATE_LIMITED', message: err.message };
      }
      if (err instanceof AdapterError && err.statusCode === 401) {
        return { status: 'EXPIRED', message: err.message };
      }
      if (err instanceof AdapterError && (err.statusCode === 412 || err.statusCode === 429)) {
        return { status: 'RATE_LIMITED', message: err.message };
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg =
        /Headers\.append|invalid header|SESSDATA=|bili_jct=/i.test(rawMsg)
          ? 'Bilibili Cookie 格式无效（包含非法换行或未正确提取），请点击「更新凭证」重新粘贴 Cookie 或 Copy as cURL'
          : rawMsg;
      return {
        status: 'EXPIRED',
        message: safeMsg,
      };
    }
  }

  private async resolveUid(account: AccountContext<BilibiliCredentials>): Promise<string> {
    const fromCred =
      account.credentials.uid?.trim() ||
      extractCookieValue(account.credentials.cookie || '', 'DedeUserID');
    if (fromCred) return fromCred;
    const nav = await this.biliGet<BiliNavData>(account, '/x/web-interface/nav', false);
    if (nav?.mid) return String(nav.mid);
    throw new AdapterError('无法获取 Bilibili 用户 UID，请提供登录 Cookie 或填写 UID', 400, false);
  }

  private mapToViewItems(list: BiliToViewItem[]): CanonicalTrack[] {
    return list.map((item) => {
      const bvid = item.bvid?.trim() || `av${item.aid}`;
      if (item.aid && item.bvid) this.bvidToAidCache.set(item.bvid, item.aid);
      const channelName = item.owner?.name?.trim() || 'Bilibili UP';
      const isDead =
        (typeof item.state === 'number' && item.state < 0) ||
        item.title === '已失效视频' ||
        item.title === '已删除视频';
      return {
        platform: 'bilibili',
        trackId: bvid,
        title: stripHtmlTags(item.title || bvid),
        artists: [channelName],
        durationMs: parseDurationTextToMs(item.duration),
        coverUrl: normalizeBilibiliCoverUrl(item.pic),
        externalUrl: `https://www.bilibili.com/video/${bvid}`,
        channelName,
        channelId: item.owner?.mid ? String(item.owner.mid) : undefined,
        isOfficialChannel: isOfficialMusicChannel(channelName),
        videoPartsCount: item.videos,
        videoZone: item.tname?.trim() || undefined,
        videoViewCount: typeof item.stat?.view === 'number' ? item.stat.view : undefined,
        availability: isDead ? 'UNAVAILABLE' : 'AVAILABLE',
        unavailableReason: isDead ? 'DELETED_OR_PRIVATE' : undefined,
        unavailableDetail: isDead ? 'Bilibili 视频已失效或已删除' : undefined,
      };
    });
  }

  private mapFavMedias(medias: BiliFavMedia[]): CanonicalTrack[] {
    return medias.map((m) => {
      const bvid = m.bvid?.trim() || `av${m.id}`;
      if (m.id && m.bvid) this.bvidToAidCache.set(m.bvid, m.id);
      const channelName = m.upper?.name?.trim() || 'Bilibili UP';
      const isDead =
        m.attr === 9 ||
        m.title === '已失效视频' ||
        m.title === '已删除视频';
      return {
        platform: 'bilibili',
        trackId: bvid,
        title: stripHtmlTags(m.title || bvid),
        artists: [channelName],
        durationMs: parseDurationTextToMs(m.duration),
        coverUrl: normalizeBilibiliCoverUrl(m.cover),
        externalUrl: `https://www.bilibili.com/video/${bvid}`,
        channelName,
        channelId: m.upper?.mid ? String(m.upper.mid) : undefined,
        isOfficialChannel: isOfficialMusicChannel(channelName),
        videoPartsCount: m.page,
        videoViewCount: typeof m.cnt_info?.play === 'number' ? m.cnt_info.play : undefined,
        availability: isDead ? 'UNAVAILABLE' : 'AVAILABLE',
        unavailableReason: isDead ? 'DELETED_OR_PRIVATE' : undefined,
        unavailableDetail: isDead ? 'Bilibili 收藏夹中该视频已失效 (attr=9)' : undefined,
      };
    });
  }

  async listUserPlaylists(account: AccountContext<BilibiliCredentials>): Promise<PlaylistSummary[]> {
    const playlists: PlaylistSummary[] = [];
    const hasCookie = account.credentials.mode === 'cookie' && Boolean(account.credentials.cookie?.trim());

    // Fetch Watch Later (toview) and created favorite folders in parallel to cut latency in half.
    // Also warm the 30s toviewCache so opening Watch Later right after listing folders is instant.
    const toviewPromise = hasCookie
      ? this.biliGet<{ count?: number; list?: BiliToViewItem[] }>(
          account,
          '/x/v2/history/toview/web',
          false,
        )
          .then((tv) => {
            if (Array.isArray(tv?.list)) {
              this.toviewCache.set(account.id, {
                tracks: this.mapToViewItems(tv.list),
                fetchedAt: Date.now(),
              });
            }
            return typeof tv?.count === 'number' ? tv.count : undefined;
          })
          .catch(() => undefined)
      : Promise.resolve(undefined);

    const foldersPromise = (async () => {
      const uid = await this.resolveUid(account);
      const data = await this.biliGet<{ count?: number; list?: BiliFavFolder[] }>(
        account,
        `/x/v3/fav/folder/created/list-all?up_mid=${encodeURIComponent(uid)}`,
        false,
      );
      return Array.isArray(data?.list) ? data.list : [];
    })();

    const [toviewCount, folders] = await Promise.all([toviewPromise, foldersPromise]);

    if (hasCookie) {
      playlists.push({
        id: BILIBILI_TOVIEW_PLAYLIST_ID,
        name: '稍后再看 (Watch Later)',
        description: 'Bilibili 内置稍后再看列表（适合随手加入音乐视频播放）',
        trackCount: toviewCount,
        isPublic: false,
        editable: true,
      });
    }

    for (const f of folders) {
      playlists.push({
        id: String(f.id),
        name: f.title,
        trackCount: f.media_count,
        coverUrl: normalizeBilibiliCoverUrl(f.cover),
        isPublic: (f.attr & 1) === 0,
        editable: account.credentials.mode === 'cookie',
      });
    }
    return playlists;
  }

  async getPlaylistFingerprint(
    account: AccountContext<BilibiliCredentials>,
    playlistId: string,
  ): Promise<string | null> {
    const tracks = await this.getPlaylistTracks(account, playlistId);
    return computeTrackListFingerprint(tracks.map((t) => t.trackId));
  }

  async getCreatorCard(
    account: AccountContext<BilibiliCredentials>,
    mid: string,
  ): Promise<{ name: string; avatarUrl?: string; fans?: number; isOfficial: boolean } | null> {
    try {
      const data = await this.biliGet<{
        card?: {
          name?: string;
          face?: string;
          fans?: number;
          Official?: { type?: number; title?: string };
        };
      }>(account, `/x/web-interface/card?mid=${encodeURIComponent(mid)}`, false);
      const card = data?.card;
      if (!card?.name) return null;
      const officialType = card.Official?.type ?? -1;
      return {
        name: card.name.trim(),
        avatarUrl: normalizeBilibiliCoverUrl(card.face),
        fans: typeof card.fans === 'number' ? card.fans : undefined,
        isOfficial: officialType >= 0 || isOfficialMusicChannel(card.name),
      };
    } catch {
      return null;
    }
  }

  async getCreatorUploads(
    account: AccountContext<BilibiliCredentials>,
    mid: string,
    options: { musicOnly?: boolean; limit?: number } = {},
  ): Promise<CanonicalTrack[]> {
    const limit = Math.max(1, Math.min(50, Math.round(options.limit ?? 20)));
    const fetchPage = async (tid?: number): Promise<BiliSpaceArcItem[]> => {
      const params: Record<string, string | number> = {
        mid,
        ps: Math.min(limit, 30),
        pn: 1,
        order: 'pubdate',
      };
      if (tid !== undefined) params.tid = tid;
      const data = await this.biliWbiGet<{ list?: { vlist?: BiliSpaceArcItem[] } }>(
        account,
        '/x/space/wbi/arc/search',
        params,
        'read',
      );
      return Array.isArray(data?.list?.vlist) ? data.list.vlist : [];
    };

    let vlist = await fetchPage(options.musicOnly === false ? undefined : 3);
    if (vlist.length === 0 && options.musicOnly !== false) {
      vlist = await fetchPage(undefined);
    }

    return vlist.slice(0, limit).map((v) => {
      const bvid = v.bvid?.trim() || `av${v.aid}`;
      if (v.aid && v.bvid) this.bvidToAidCache.set(v.bvid, v.aid);
      const author = v.author?.trim() || `UID:${mid}`;
      return {
        platform: 'bilibili',
        trackId: bvid,
        title: stripHtmlTags(v.title || bvid),
        artists: [author],
        durationMs: parseDurationTextToMs(v.length),
        coverUrl: normalizeBilibiliCoverUrl(v.pic),
        externalUrl: `https://www.bilibili.com/video/${bvid}`,
        channelName: author,
        channelId: String(v.mid ?? mid),
        isOfficialChannel: isOfficialMusicChannel(author),
        availability: 'AVAILABLE',
      };
    });
  }

  async getPlaylistTracks(
    account: AccountContext<BilibiliCredentials>,
    playlistId: string,
  ): Promise<CanonicalTrack[]> {
    const creatorFeed = parseCreatorFeedPlaylistId(playlistId);
    if (creatorFeed && creatorFeed.platform === 'bilibili') {
      return this.getCreatorUploads(account, creatorFeed.creatorId, {
        musicOnly: creatorFeed.musicOnly,
        limit: creatorFeed.limit,
      });
    }

    const normId = extractBilibiliPlaylistId(playlistId);
    const inflightKey = `${account.id}:${normId}`;
    const existing = this.inflightPlaylistReads.get(inflightKey);
    if (existing) {
      return existing;
    }

    const work = (async (): Promise<CanonicalTrack[]> => {
      if (normId === BILIBILI_TOVIEW_PLAYLIST_ID) {
        const cachedTv = this.toviewCache.get(account.id);
        if (cachedTv && Date.now() - cachedTv.fetchedAt < 30_000) {
          return cachedTv.tracks;
        }
        const data = await this.biliGet<{ list?: BiliToViewItem[] }>(
          account,
          '/x/v2/history/toview/web',
          false,
        );
        const tracks = this.mapToViewItems(Array.isArray(data?.list) ? data.list : []);
        this.toviewCache.set(account.id, { tracks, fetchedAt: Date.now() });
        return tracks;
      }

      type FavPageResp = {
        info?: { media_count?: number };
        has_more?: boolean;
        medias?: BiliFavMedia[] | null;
      };

      const fetchFavPage = (pageNum: number) =>
        this.biliGet<FavPageResp>(
          account,
          `/x/v3/fav/resource/list?media_id=${encodeURIComponent(normId)}&pn=${pageNum}&ps=20&platform=web`,
          false,
        );

      // Fetch Page 1 first to discover exact total media_count & has_more
      const firstPage = await fetchFavPage(1);
      const firstMedias = Array.isArray(firstPage?.medias) ? firstPage.medias : [];
      const page1Tracks = this.mapFavMedias(firstMedias);
      if (!firstPage?.has_more || firstMedias.length === 0) {
        return page1Tracks;
      }

      const declaredTotal =
        typeof firstPage.info?.media_count === 'number' && firstPage.info.media_count > 0
          ? firstPage.info.media_count
          : 0;

      // Fast path: when Bilibili returns info.media_count, fetch remaining pages concurrently (6 workers)
      // so 500-1,000 video folders load ~5-6x faster while preserving exact folder order!
      if (declaredTotal > firstMedias.length) {
        const pageSize = Math.max(firstMedias.length, 20);
        const totalPages = Math.min(250, Math.ceil(declaredTotal / pageSize));
        const pageResults = new Map<number, CanonicalTrack[]>([[1, page1Tracks]]);
        const pendingPages: number[] = [];
        for (let p = 2; p <= totalPages; p++) pendingPages.push(p);

        const CONCURRENCY = 6;
        let stopEarly = false;
        let cursor = 0;

        const worker = async () => {
          while (!stopEarly && cursor < pendingPages.length) {
            const pageNum = pendingPages[cursor++]!;
            const resp = await fetchFavPage(pageNum);
            const medias = Array.isArray(resp?.medias) ? resp.medias : [];
            if (medias.length === 0) {
              if (!resp?.has_more) {
                stopEarly = true;
              }
              continue;
            }
            pageResults.set(pageNum, this.mapFavMedias(medias));
          }
        };

        await Promise.all(
          Array.from({ length: Math.min(CONCURRENCY, pendingPages.length) }, () => worker()),
        );

        const merged: CanonicalTrack[] = [];
        for (let p = 1; p <= totalPages; p++) {
          const chunk = pageResults.get(p);
          if (chunk) merged.push(...chunk);
        }
        return merged;
      }

      // Fallback when info.media_count is absent: sequential pagination
      const tracks: CanonicalTrack[] = [...page1Tracks];
      let page = 2;
      let hasMore = true;
      while (hasMore && page <= 250) {
        const data = await fetchFavPage(page);
        const medias = Array.isArray(data?.medias) ? data.medias : [];
        tracks.push(...this.mapFavMedias(medias));
        hasMore = Boolean(data?.has_more && medias.length > 0);
        page += 1;
      }

      return tracks;
    })();

    this.inflightPlaylistReads.set(inflightKey, work);
    try {
      return await work;
    } finally {
      this.inflightPlaylistReads.delete(inflightKey);
    }
  }

  async searchByIsrc(): Promise<Map<string, CanonicalTrack[]>> {
    // Bilibili does not index music ISRCs
    return new Map();
  }

  private async searchCreatorSpace(
    account: AccountContext<BilibiliCredentials>,
    mid: string,
    keyword: string,
    limit: number,
  ): Promise<CanonicalTrack[]> {
    await this.throttleSearch();
    try {
      const data = await this.biliWbiGet<{ list?: { vlist?: BiliSpaceArcItem[] } }>(
        account,
        '/x/space/wbi/arc/search',
        {
          mid,
          keyword,
          ps: Math.min(Math.max(limit, 1), 15),
          pn: 1,
          order: 'pubdate',
        },
      );
      const vlist = Array.isArray(data?.list?.vlist) ? data.list.vlist : [];
      return vlist.map((v) => {
        const bvid = v.bvid?.trim() || `av${v.aid}`;
        if (v.aid && v.bvid) this.bvidToAidCache.set(v.bvid, v.aid);
        const author = v.author?.trim() || `UID:${mid}`;
        return {
          platform: 'bilibili',
          trackId: bvid,
          title: stripHtmlTags(v.title),
          artists: [author],
          durationMs: parseDurationTextToMs(v.length),
          coverUrl: normalizeBilibiliCoverUrl(v.pic),
          externalUrl: `https://www.bilibili.com/video/${bvid}`,
          channelName: author,
          channelId: String(v.mid ?? mid),
          isOfficialChannel: isOfficialMusicChannel(author),
        };
      });
    } catch {
      return [];
    }
  }

  async searchCreators(
    account: AccountContext<BilibiliCredentials>,
    keyword: string,
    limit = 8,
  ): Promise<BilibiliCreatorSearchResultDto[]> {
    const trimmed = keyword.trim();
    if (!trimmed) return [];
    const data = await this.biliWbiGet<{ result?: BiliUserSearchItem[] }>(
      account,
      '/x/web-interface/wbi/search/type',
      {
        search_type: 'bili_user',
        keyword: trimmed,
        page: 1,
        page_size: Math.min(Math.max(limit, 1), 15),
      },
    );
    let rows = Array.isArray(data?.result) ? data.result : [];
    // Bilibili's search_type=bili_user occasionally returns empty for official enterprise labels;
    // fall back to search/all/v2's bili_user bucket so official labels always resolve cleanly.
    if (rows.length === 0) {
      try {
        const allData = await this.biliWbiGet<{
          result?: Array<{ result_type?: string; data?: BiliUserSearchItem[] }>;
        }>(account, '/x/web-interface/wbi/search/all/v2', { keyword: trimmed });
        const userBucket = (allData?.result ?? []).find((b) => b.result_type === 'bili_user');
        if (Array.isArray(userBucket?.data)) {
          rows = userBucket.data.slice(0, Math.min(Math.max(limit, 1), 15));
        }
      } catch {
        // ignore fallback failure
      }
    }
    return rows.map((u) => {
      const officialDesc = u.official_verify?.desc?.trim() || undefined;
      const verifiedFlag =
        (typeof u.official_verify?.type === 'number' && u.official_verify.type >= 0) ||
        isOfficialMusicChannel(u.uname, officialDesc);
      return {
        mid: String(u.mid),
        name: stripHtmlTags(u.uname),
        avatarUrl: normalizeBilibiliCoverUrl(u.upic),
        fans: u.fans,
        officialTitle: officialDesc,
        isOfficial: verifiedFlag,
      };
    });
  }

  private async runVideoSearch(
    account: AccountContext<BilibiliCredentials>,
    keyword: string,
    limit: number,
    musicZoneOnly: boolean,
  ): Promise<CanonicalTrack[]> {
    const cacheKey = `${musicZoneOnly ? 'mz' : 'all'}:${keyword.trim().toLowerCase()}`;
    const cached = this.searchCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < 10 * 60_000) {
      return cached.items.slice(0, Math.max(limit, 5));
    }

    await this.throttleSearch();
    const params: Record<string, string | number> = {
      search_type: 'video',
      keyword,
      page: 1,
      page_size: Math.min(Math.max(limit, 12), 20),
    };
    if (musicZoneOnly) {
      params.tids = 3; // Bilibili Music Zone (音乐区)
    }
    const data = await this.biliWbiGet<{ result?: BiliSearchVideoItem[] }>(
      account,
      '/x/web-interface/wbi/search/type',
      params,
      'search',
    );
    const rows = Array.isArray(data?.result) ? data.result : [];
    const items = rows.map((v) => {
      const bvid = v.bvid?.trim() || `av${v.aid}`;
      if (v.aid && v.bvid) this.bvidToAidCache.set(v.bvid, v.aid);
      const author = stripHtmlTags(v.author || 'Bilibili UP');
      const rawPlay =
        typeof v.play === 'number'
          ? v.play
          : typeof v.play === 'string'
            ? Number(v.play.replace(/,/g, ''))
            : NaN;
      const videoViewCount =
        Number.isFinite(rawPlay) && rawPlay >= 0 ? Math.round(rawPlay) : undefined;
      const videoTags =
        typeof v.tag === 'string' && v.tag.trim()
          ? v.tag
              .split(/[,，]/)
              .map((t) => t.trim())
              .filter(Boolean)
          : undefined;
      const videoZone = typeof v.typename === 'string' && v.typename.trim() ? v.typename.trim() : undefined;
      return {
        platform: 'bilibili' as const,
        trackId: bvid,
        title: stripHtmlTags(v.title),
        artists: [author],
        durationMs: parseDurationTextToMs(v.duration),
        coverUrl: normalizeBilibiliCoverUrl(v.pic),
        externalUrl: `https://www.bilibili.com/video/${bvid}`,
        channelName: author,
        channelId: v.mid ? String(v.mid) : undefined,
        isOfficialChannel: isOfficialMusicChannel(author),
        ...(videoViewCount !== undefined ? { videoViewCount } : {}),
        ...(videoTags && videoTags.length > 0 ? { videoTags } : {}),
        ...(videoZone ? { videoZone } : {}),
      };
    });

    // Bounded 10-minute in-memory search cache (never cache empty results so transient WAF blips aren't sticky)
    if (items.length > 0) {
      if (this.searchCache.size >= 400) {
        const oldestKey = this.searchCache.keys().next().value;
        if (oldestKey) this.searchCache.delete(oldestKey);
      }
      this.searchCache.set(cacheKey, { items, fetchedAt: Date.now() });
    }
    return items;
  }

  async searchTracks(
    account: AccountContext<BilibiliCredentials>,
    query: SearchQuery,
  ): Promise<CanonicalTrack[]> {
    const baseKeyword = (
      query.rawQuery ||
      [query.title, query.artists[0]].filter(Boolean).join(' ')
    ).trim();
    if (!baseKeyword) return [];

    const limit = query.limit ?? 10;
    const videoOpts = query.videoOptions;
    const seen = new Set<string>();
    const results: CanonicalTrack[] = [];

    const pushUnique = (items: CanonicalTrack[]) => {
      for (const item of items) {
        if (seen.has(item.trackId)) continue;
        seen.add(item.trackId);
        results.push(item);
      }
    };

    // 1) Fast primary search via /x/web-interface/wbi/search/type?search_type=video (Music Zone tids=3)
    // Note: Bilibili's /x/space/wbi/arc/search strictly WAF-blocks automated queries with HTTP 412,
    // whereas search/type?search_type=video reliably returns 20 results with full UP mid & name.
    const preferred = (videoOpts?.preferredCreators ?? []).filter(
      (c) => !c.platform || c.platform === 'bilibili',
    );

    const priorities = resolveVideoContentPriorities(videoOpts);
    let searchKeyword = baseKeyword;
    if (
      priorities.length === 1 &&
      priorities[0] === 'OFFICIAL_MV' &&
      !/\bmv\b/i.test(searchKeyword)
    ) {
      searchKeyword = `${baseKeyword} MV`;
    } else if (
      priorities[0] === 'LIVE_PERFORMANCE' &&
      !/\blive\b|现场/i.test(searchKeyword)
    ) {
      searchKeyword = `${baseKeyword} Live`;
    }

    if (!(videoOpts?.strictCreatorsOnly && preferred.length > 0)) {
      const musicZoneHits = await this.runVideoSearch(
        account,
        searchKeyword,
        Math.max(limit, 15),
        true,
      );
      pushUnique(musicZoneHits);
    }

    // 2) Targeted video search for top preferred creators ONLY when needed to conserve WAF quota:
    // - Skip if Pass 1 already hit any preferred creator
    // - In non-strict mode, if Pass 1 already found an official label hit with title match AND top
    //   preferred creator is also an official label, skip redundant search; otherwise cap at 1 search
    //   when Pass 1 already returned strong music-zone candidates (>= 5).
    const hasPreferredHit =
      preferred.length > 0 && results.some((r) => Boolean(matchesPreferredCreator(r, preferred)));
    const normTitleToken = (query.title || '').trim().toLowerCase();
    const hasStrongOfficialHit =
      normTitleToken.length > 0 &&
      results.some(
        (r) =>
          Boolean(r.isOfficialChannel) && r.title.toLowerCase().includes(normTitleToken),
      );
    const skipForOfficialHit =
      !videoOpts?.strictCreatorsOnly &&
      videoOpts?.preferOfficialLabels !== false &&
      hasStrongOfficialHit &&
      Boolean(preferred[0]?.isOfficial);

    if (
      preferred.length > 0 &&
      !skipForOfficialHit &&
      (videoOpts?.strictCreatorsOnly || (results.length > 0 && !hasPreferredHit))
    ) {
      const targetCreators = videoOpts?.strictCreatorsOnly
        ? preferred.slice(0, 3)
        : preferred.slice(0, 1);
      for (const creator of targetCreators) {
        const targeted = await this.runVideoSearch(
          account,
          `${query.title || baseKeyword} ${creator.name}`.trim(),
          6,
          false,
        );
        pushUnique(targeted);
        if (results.some((r) => Boolean(matchesPreferredCreator(r, [creator])))) {
          break;
        }
      }
    }

    if (videoOpts?.strictCreatorsOnly && preferred.length > 0) {
      return results.slice(0, limit);
    }

    // 3) Fallback to all zones if Music Zone returned too few results
    if (results.length < 3) {
      const allZoneHits = await this.runVideoSearch(account, baseKeyword, limit, false);
      pushUnique(allZoneHits);
    }

    return results.slice(0, Math.max(limit, 12));
  }

  async inspectVideoQuality(
    account: AccountContext<BilibiliCredentials>,
    trackId: string,
  ): Promise<VideoQualityInspection | null> {
    const trimmed = trackId.trim();
    if (!trimmed) return null;
    const cached = this.videoQualityCache.get(trimmed);
    if (cached) return cached;

    try {
      const queryParam = /^BV/i.test(trimmed)
        ? `bvid=${encodeURIComponent(trimmed)}`
        : /^av(\d+)$/i.test(trimmed)
          ? `aid=${encodeURIComponent(trimmed.slice(2))}`
          : /^\d+$/.test(trimmed)
            ? `aid=${encodeURIComponent(trimmed)}`
            : `bvid=${encodeURIComponent(trimmed)}`;

      const view = await this.biliGet<{
        aid?: number;
        bvid?: string;
        videos?: number;
        dimension?: { width?: number; height?: number };
        pages?: Array<{ dimension?: { width?: number; height?: number } }>;
        rights?: { hd5?: number };
      }>(account, `/x/web-interface/view?${queryParam}`, false);

      if (view?.aid && (view.bvid || /^BV/i.test(trimmed))) {
        this.bvidToAidCache.set(view.bvid || trimmed, view.aid);
      }

      const dim = view?.dimension ?? view?.pages?.[0]?.dimension;
      const width =
        typeof dim?.width === 'number' && Number.isFinite(dim.width) && dim.width > 0
          ? Math.round(dim.width)
          : undefined;
      const height =
        typeof dim?.height === 'number' && Number.isFinite(dim.height) && dim.height > 0
          ? Math.round(dim.height)
          : undefined;
      const hasHd = typeof view?.rights?.hd5 === 'number' ? view.rights.hd5 === 1 : undefined;
      const partsCount =
        typeof view?.videos === 'number' && Number.isFinite(view.videos) && view.videos > 0
          ? Math.round(view.videos)
          : undefined;

      if (width === undefined && height === undefined && hasHd === undefined && partsCount === undefined) {
        return null;
      }

      const result: VideoQualityInspection = { width, height, hasHd, partsCount };
      if (this.videoQualityCache.size >= 1500) {
        const oldestKey = this.videoQualityCache.keys().next().value;
        if (oldestKey) this.videoQualityCache.delete(oldestKey);
      }
      this.videoQualityCache.set(trimmed, result);
      return result;
    } catch {
      return null;
    }
  }

  private async resolveAid(
    account: AccountContext<BilibiliCredentials>,
    trackId: string,
  ): Promise<number> {
    const trimmed = trackId.trim();
    if (/^\d+$/.test(trimmed)) return Number.parseInt(trimmed, 10);
    if (/^av(\d+)$/i.test(trimmed)) return Number.parseInt(trimmed.slice(2), 10);
    const cached = this.bvidToAidCache.get(trimmed);
    if (cached) return cached;

    const view = await this.biliGet<{ aid?: number }>(
      account,
      `/x/web-interface/view?bvid=${encodeURIComponent(trimmed)}`,
      false,
    );
    if (!view?.aid) {
      throw new AdapterError(`无法将 Bilibili BV 号 ${trimmed} 转换为 aid`, 400, false);
    }
    this.bvidToAidCache.set(trimmed, view.aid);
    return view.aid;
  }

  async addTracks(
    account: AccountContext<BilibiliCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const normId = extractBilibiliPlaylistId(playlistId);

    for (const id of trackIds) {
      await this.throttleWrite(account.id);
      const trimmedId = id.trim();
      const isBv = /^BV/i.test(trimmedId);
      const videoReferer = isBv
        ? `https://www.bilibili.com/video/${encodeURIComponent(trimmedId)}/`
        : 'https://www.bilibili.com/';

      if (normId === BILIBILI_TOVIEW_PLAYLIST_ID) {
        await this.biliPostForm(
          account,
          '/x/v2/history/toview/add',
          isBv ? { bvid: trimmedId } : { aid: await this.resolveAid(account, trimmedId) },
          { referer: videoReferer },
        );
        this.toviewCache.delete(account.id);
      } else {
        const aid = await this.resolveAid(account, trimmedId);
        await this.biliPostForm(
          account,
          '/x/v3/fav/resource/deal',
          {
            rid: aid,
            type: 2,
            add_media_ids: normId,
            del_media_ids: '',
          },
          { referer: videoReferer },
        );
      }
    }
  }

  async removeTracks(
    account: AccountContext<BilibiliCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;
    const normId = extractBilibiliPlaylistId(playlistId);

    for (const id of trackIds) {
      await this.throttleWrite(account.id);
      const trimmedId = id.trim();
      const aid = await this.resolveAid(account, trimmedId);
      const videoReferer = /^BV/i.test(trimmedId)
        ? `https://www.bilibili.com/video/${encodeURIComponent(trimmedId)}/`
        : 'https://www.bilibili.com/';
      if (normId === BILIBILI_TOVIEW_PLAYLIST_ID) {
        await this.biliPostForm(account, '/x/v2/history/toview/del', { aid }, { referer: videoReferer });
        this.toviewCache.delete(account.id);
      } else {
        await this.biliPostForm(
          account,
          '/x/v3/fav/resource/deal',
          {
            rid: aid,
            type: 2,
            add_media_ids: '',
            del_media_ids: normId,
          },
          { referer: videoReferer },
        );
      }
    }
  }

  async createPlaylist(
    account: AccountContext<BilibiliCredentials>,
    params: { name: string; description?: string; isPublic?: boolean; initialTrackIds?: string[] },
  ): Promise<PlaylistSummary> {
    const created = await this.biliPostForm<{ id: number; title?: string }>(
      account,
      '/x/v3/fav/folder/add',
      {
        title: params.name.trim().slice(0, 20),
        intro: (params.description ?? '').trim().slice(0, 200),
        privacy: params.isPublic ? 0 : 1,
      },
    );
    const id = String(created.id);
    if (params.initialTrackIds?.length) {
      await this.addTracks(account, id, params.initialTrackIds);
    }
    return {
      id,
      name: created.title || params.name.trim(),
      description: params.description,
      trackCount: params.initialTrackIds?.length ?? 0,
      isPublic: Boolean(params.isPublic),
      editable: true,
    };
  }
}
