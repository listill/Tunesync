import crypto from 'node:crypto';
import type { CanonicalTrack, DeadTrackReason, PlaylistSummary } from '@tunesync/shared';
import { toSimplifiedChinese } from '../core/classifier/rules.js';
import {
  computeTrackListFingerprint,
  fetchWithRetry,
  MinIntervalLimiter,
  RateLimitError,
  type AccountContext,
  type AuthHealth,
  type MusicPlatformAdapter,
  type QQMusicCredentials,
  type SearchQuery,
} from './base.js';
import { syncEventBus } from '../core/events.js';

const QQ_USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const ZZC_PART_1_INDEXES = [23, 14, 6, 36, 16, 40, 7, 19];
const ZZC_PART_2_INDEXES = [16, 1, 32, 12, 19, 27, 8, 5];
const ZZC_SCRAMBLE_VALUES = [
  89, 39, 179, 150, 218, 82, 58, 252, 177, 52, 186, 123, 120, 64, 242, 133, 143, 161, 121, 179,
];

export function computeQQMusicZzcSign(body: string): string {
  const hash = crypto.createHash('sha1').update(body).digest('hex').toUpperCase();
  const part1 = ZZC_PART_1_INDEXES.filter((i) => i < hash.length)
    .map((i) => hash[i])
    .join('');
  const part2 = ZZC_PART_2_INDEXES.map((i) => hash[i]).join('');
  const scrambled = Buffer.alloc(20);
  for (let i = 0; i < 20; i++) {
    scrambled[i] = ZZC_SCRAMBLE_VALUES[i]! ^ parseInt(hash.slice(i * 2, i * 2 + 2), 16);
  }
  const b64Part = scrambled.toString('base64').replace(/[\\/+=]/g, '');
  return `zzc${part1}${b64Part}${part2}`.toLowerCase();
}

export function extractQQPlaylistId(input: string): string {
  const trimmed = input.trim();
  if (/^\d+$/.test(trimmed)) return trimmed;
  const match =
    trimmed.match(/playlist\/(\d+)/i) ??
    trimmed.match(/[?&](?:id|disstid|tid)=(\d+)/i) ??
    trimmed.match(/(\d{6,})/);
  return match?.[1] ?? trimmed;
}

function parseCookieField(cookie: string | undefined, key: string): string | undefined {
  if (!cookie) return undefined;
  const regex = new RegExp(`(?:^|;\\s*)${key}=([^;]+)`);
  const match = cookie.match(regex);
  return match?.[1]?.trim();
}

function computeGtk(cookie?: string): number {
  const token =
    parseCookieField(cookie, 'qqmusic_key') ??
    parseCookieField(cookie, 'qm_keyst') ??
    parseCookieField(cookie, 'p_skey') ??
    '';
  let hash = 5381;
  for (let i = 0; i < token.length; i++) {
    hash += (hash << 5) + token.charCodeAt(i);
  }
  return hash & 0x7fffffff;
}

function resolveUin(creds: QQMusicCredentials): string {
  if (creds.uin && /^\d+$/.test(creds.uin.trim())) return creds.uin.trim();
  const fromCookie =
    parseCookieField(creds.cookie, 'uin') ??
    parseCookieField(creds.cookie, 'wxuin') ??
    parseCookieField(creds.cookie, 'p_uin') ??
    '';
  return fromCookie.replace(/^[o0]+/i, '') || '0';
}

interface QQRawSinger {
  name?: string;
}

export interface QQRawSong {
  mid?: string;
  songmid?: string;
  id?: number | string;
  songid?: number | string;
  type?: number;
  songtype?: number;
  name?: string;
  songname?: string;
  title?: string;
  subtitle?: string;
  singer?: QQRawSinger[];
  album?: { name?: string; mid?: string };
  albumname?: string;
  albummid?: string;
  interval?: number;
  isrc?: string;
  time_public?: string;
  status?: number;
  action?: {
    switch?: number;
    msg?: number;
    alert?: number;
  };
  pay?: {
    payplay?: number;
    pay_play?: number;
  };
}

export function mapQQSong(raw: QQRawSong): CanonicalTrack | null {
  const trackId = String(raw.mid ?? raw.songmid ?? raw.id ?? raw.songid ?? '').trim();
  const title = (raw.title ?? raw.name ?? raw.songname ?? '').trim();
  if (!trackId || !title) return null;

  const artists = (raw.singer ?? [])
    .map((s) => s.name?.trim())
    .filter((v): v is string => Boolean(v));
  const albumMid = raw.album?.mid ?? raw.albummid;

  const actionSwitch = raw.action?.switch;
  const actionMsg = raw.action?.msg;
  const payPlay = raw.pay?.payplay ?? raw.pay?.pay_play;

  let availability: 'AVAILABLE' | 'UNAVAILABLE' = 'AVAILABLE';
  let unavailableReason: DeadTrackReason | undefined;
  let unavailableDetail: string | undefined;

  if (actionSwitch === 0) {
    availability = 'UNAVAILABLE';
    unavailableReason = 'COPYRIGHT_REMOVED';
    unavailableDetail = 'QQ 音乐版权下架 (action.switch=0)';
  } else if (actionMsg === 3) {
    availability = 'UNAVAILABLE';
    unavailableReason = 'COPYRIGHT_REMOVED';
    unavailableDetail = 'QQ 音乐版权受限无法播放 (action.msg=3)';
  } else if (actionMsg === 13) {
    availability = 'UNAVAILABLE';
    unavailableReason = 'REGION_RESTRICTED';
    unavailableDetail = 'QQ 音乐地区/版权受限 (action.msg=13)';
  } else if (raw.status === 2) {
    availability = 'UNAVAILABLE';
    unavailableReason = 'COPYRIGHT_REMOVED';
    unavailableDetail = 'QQ 音乐歌曲已下架 (status=2)';
  } else if (typeof actionSwitch === 'number' && (actionSwitch & 1) === 0 && payPlay !== 1) {
    availability = 'UNAVAILABLE';
    unavailableReason = 'COPYRIGHT_REMOVED';
    unavailableDetail = `QQ 音乐当前无播放权限 (action.switch=${actionSwitch})`;
  }

  return {
    platform: 'qqmusic',
    trackId,
    title,
    subtitle: raw.subtitle?.trim() || undefined,
    artists: artists.length > 0 ? artists : ['Unknown Artist'],
    album: raw.album?.name?.trim() || raw.albumname?.trim() || undefined,
    releaseDate: raw.time_public?.trim() || undefined,
    durationMs: typeof raw.interval === 'number' && raw.interval > 0 ? raw.interval * 1000 : undefined,
    isrc: raw.isrc?.trim() || undefined,
    coverUrl: albumMid
      ? `https://y.gtimg.cn/music/photo_new/T002R300x300M000${albumMid}.jpg`
      : undefined,
    externalUrl: `https://y.qq.com/n/ryqq/songDetail/${trackId}`,
    availability,
    ...(unavailableReason ? { unavailableReason } : {}),
    ...(unavailableDetail ? { unavailableDetail } : {}),
  };
}

export class QQMusicAdapter implements MusicPlatformAdapter<QQMusicCredentials> {
  readonly platform = 'qqmusic' as const;
  private readonly limiter = new MinIntervalLimiter(
    process.env.VITEST ? 0 : 1200,
    process.env.VITEST ? 0 : 600,
  );
  private readonly songMetaByMid = new Map<string, { songId: number; songType: number }>();
  private readonly dirIdByTid = new Map<string, number>();
  private readonly expectedCountByTid = new Map<string, number>();

  private cacheRawSongs(songs: QQRawSong[]): void {
    for (const raw of songs) {
      const mid = String(raw.mid ?? raw.songmid ?? '').trim();
      const rawId = Number(raw.id ?? raw.songid ?? 0);
      if (mid && Number.isFinite(rawId) && rawId > 0) {
        const songType = Number(raw.type ?? raw.songtype ?? 0) || 0;
        this.songMetaByMid.set(mid, { songId: rawId, songType });
      }
    }
  }

  private buildHeaders(creds: QQMusicCredentials): Record<string, string> {
    const headers: Record<string, string> = {
      'User-Agent': QQ_USER_AGENT,
      Referer: 'https://y.qq.com/',
      Origin: 'https://y.qq.com',
      Accept: 'application/json, text/plain, */*',
    };
    if (creds.mode === 'cookie' && creds.cookie) {
      headers.Cookie = creds.cookie;
    }
    return headers;
  }

  private async postMusicu<T>(
    creds: QQMusicCredentials,
    payload: Record<string, unknown>,
    signed = false,
    rateLimitAttempt = 0,
    commOverrides?: Record<string, unknown>,
  ): Promise<T> {
    await this.limiter.wait();
    const authst =
      parseCookieField(creds.cookie, 'qm_keyst') ??
      parseCookieField(creds.cookie, 'qqmusic_key') ??
      '';
    const rawLoginType = parseCookieField(creds.cookie, 'tmeLoginType');
    const tmeLoginType =
      rawLoginType && /^\d+$/.test(rawLoginType) ? Number(rawLoginType) : undefined;
    const body = JSON.stringify({
      comm: {
        ct: 24,
        cv: 4747474,
        uin: resolveUin(creds),
        ...(authst ? { authst } : {}),
        ...(tmeLoginType ? { tmeLoginType } : {}),
        g_tk: computeGtk(creds.cookie),
        format: 'json',
        ...(commOverrides ?? {}),
      },
      ...payload,
    });
    const url = signed
      ? `https://u6.y.qq.com/cgi-bin/musics.fcg?sign=${computeQQMusicZzcSign(body)}`
      : 'https://u.y.qq.com/cgi-bin/musicu.fcg';
    const res = await fetchWithRetry(url, {
      method: 'POST',
      headers: {
        ...this.buildHeaders(creds),
        'Content-Type': 'application/json;charset=utf-8',
      },
      body,
    });

    if (res.status === 429) {
      const retryHeader = Number(res.headers.get('retry-after') ?? '');
      const sec =
        Number.isFinite(retryHeader) && retryHeader > 0
          ? retryHeader
          : Math.min(4 * Math.pow(2, rateLimitAttempt), 20);
      if (rateLimitAttempt < 2 && sec <= 30) {
        if (!process.env.VITEST) {
          syncEventBus.emit({
            type: 'track_processed',
            message: `QQ 音乐触发限流 (HTTP 429)，等待 ${sec} 秒后自动重试...`,
            timestamp: Date.now(),
          });
        }
        await new Promise((r) => setTimeout(r, process.env.VITEST ? 20 : sec * 1000));
        return this.postMusicu<T>(creds, payload, signed, rateLimitAttempt + 1);
      }
      throw new RateLimitError('qqmusic', sec, `QQ 音乐触发限流 (HTTP 429)，需等待约 ${sec} 秒`);
    }

    if (!res.ok) {
      throw new Error(`QQ Music API HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  private async resolveDirId(creds: QQMusicCredentials, playlistId: string): Promise<number> {
    const dissid = extractQQPlaylistId(playlistId);
    const uin = resolveUin(creds);
    const cacheKey = `${uin}:${dissid}`;
    const cached = this.dirIdByTid.get(cacheKey);
    if (cached !== undefined) return cached;

    // Fetch user's created playlists (including "我喜欢" dirid=201) to map 10-digit tid -> numeric dirid
    const gtk = computeGtk(creds.cookie);
    await this.limiter.wait();
    const url = new URL('https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss');
    url.searchParams.set('hostuin', uin);
    url.searchParams.set('sin', '0');
    url.searchParams.set('size', '100');
    url.searchParams.set('r', String(Date.now()));
    url.searchParams.set('g_tk', String(gtk));
    url.searchParams.set('format', 'json');
    url.searchParams.set('inCharset', 'utf8');
    url.searchParams.set('outCharset', 'utf-8');

    const res = await fetchWithRetry(url, { headers: this.buildHeaders(creds) });
    if (!res.ok) {
      throw new Error(`查询 QQ 音乐歌单目录 dirId 失败 HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      code?: number;
      data?: {
        disslist?: Array<{ tid?: number | string; dirid?: number | string }>;
      };
    };
    if (json.code && json.code !== 0) {
      throw new Error(`QQ 音乐目录查询返回错误码 ${json.code}，Cookie 可能已过期`);
    }

    for (const item of json.data?.disslist ?? []) {
      const tid = String(item.tid ?? '').trim();
      const dirid = Number(item.dirid);
      if (tid && tid !== '0' && Number.isFinite(dirid) && dirid > 0) {
        this.dirIdByTid.set(`${uin}:${tid}`, dirid);
      }
    }

    const resolved = this.dirIdByTid.get(cacheKey);
    if (resolved !== undefined) return resolved;

    // Allow passing small integer dirId directly (e.g. 201)
    const numeric = Number(dissid);
    if (Number.isFinite(numeric) && numeric > 0 && numeric <= 10_000) {
      return numeric;
    }

    throw new Error(
      `未在当前 QQ 音乐账号的自建歌单中找到歌单 ${dissid} 的 dirId（仅支持写入本人「我喜欢」或自建歌单）`,
    );
  }

  private async resolveSongInfos(
    creds: QQMusicCredentials,
    trackIds: string[],
  ): Promise<Array<{ songType: number; songId: number }>> {
    const result: Array<{ songType: number; songId: number }> = [];
    for (const rawId of trackIds) {
      const key = rawId.trim();
      if (!key) continue;
      if (/^\d+$/.test(key)) {
        result.push({ songType: 0, songId: Number(key) });
        continue;
      }
      const cached = this.songMetaByMid.get(key);
      if (cached) {
        result.push(cached);
        continue;
      }
      // Look up numeric songId from songMid via get_song_detail_yqq
      const detail = await this.postMusicu<{
        req_0?: {
          code?: number;
          data?: { track_info?: { id?: number; type?: number } };
        };
      }>(creds, {
        req_0: {
          module: 'music.pf_song_detail_svr',
          method: 'get_song_detail_yqq',
          param: { song_mid: key, song_type: 0 },
        },
      });
      const songId = Number(detail.req_0?.data?.track_info?.id ?? 0);
      const songType = Number(detail.req_0?.data?.track_info?.type ?? 0) || 0;
      if (Number.isFinite(songId) && songId > 0) {
        const meta = { songId, songType };
        this.songMetaByMid.set(key, meta);
        result.push(meta);
      }
    }
    return result;
  }

  async checkAuthHealth(account: AccountContext<QQMusicCredentials>): Promise<AuthHealth> {
    const creds = account.credentials;
    if (creds.mode === 'public_only') {
      return {
        status: 'ACTIVE',
        message: '公开歌单模式已就绪（无需 Cookie，仅支持读取公开歌单）',
      };
    }

    if (!creds.cookie?.trim()) {
      return { status: 'EXPIRED', message: '未提供 QQ 音乐 Cookie' };
    }

    const uin = resolveUin(creds);
    if (uin === '0') {
      return {
        status: 'EXPIRED',
        message: '未能从 Cookie 中解析出 uin / wxuin，请确认复制了完整 Cookie',
      };
    }

    try {
      const playlists = await this.listUserPlaylists(account);
      return {
        status: 'ACTIVE',
        message: `Cookie 有效（uin: ${uin}，可读取 ${playlists.length} 个自建歌单）`,
      };
    } catch (err) {
      return {
        status: 'EXPIRED',
        message: `QQ 音乐凭证校验失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async listUserPlaylists(account: AccountContext<QQMusicCredentials>): Promise<PlaylistSummary[]> {
    const creds = account.credentials;
    if (creds.mode === 'public_only') {
      return [];
    }

    const uin = resolveUin(creds);
    const gtk = computeGtk(creds.cookie);
    await this.limiter.wait();

    const url = new URL('https://c.y.qq.com/rsc/fcgi-bin/fcg_user_created_diss');
    url.searchParams.set('hostuin', uin);
    url.searchParams.set('sin', '0');
    url.searchParams.set('size', '100');
    url.searchParams.set('r', String(Date.now()));
    url.searchParams.set('g_tk', String(gtk));
    url.searchParams.set('format', 'json');
    url.searchParams.set('inCharset', 'utf8');
    url.searchParams.set('outCharset', 'utf-8');

    const res = await fetchWithRetry(url, { headers: this.buildHeaders(creds) });
    if (!res.ok) {
      throw new Error(`获取 QQ 音乐歌单列表失败 HTTP ${res.status}`);
    }
    const json = (await res.json()) as {
      code?: number;
      data?: {
        disslist?: Array<{
          tid?: number | string;
          diss_name?: string;
          song_cnt?: number;
          diss_cover?: string;
        }>;
      };
    };

    if (json.code && json.code !== 0) {
      throw new Error(`QQ 音乐返回错误码 ${json.code}，Cookie 可能已过期`);
    }

    const list = json.data?.disslist ?? [];
    for (const item of list) {
      const tid = String(item.tid ?? '').trim();
      const dirid = Number((item as { dirid?: number | string }).dirid);
      if (tid && tid !== '0' && Number.isFinite(dirid) && dirid > 0) {
        this.dirIdByTid.set(`${uin}:${tid}`, dirid);
      }
      if (tid && tid !== '0' && typeof item.song_cnt === 'number' && item.song_cnt > 0) {
        this.expectedCountByTid.set(`${uin}:${tid}`, item.song_cnt);
      }
    }
    return list
      .filter((item) => item.tid && String(item.tid) !== '0')
      .map((item) => ({
        id: String(item.tid),
        name: item.diss_name ?? `歌单 ${item.tid}`,
        trackCount: item.song_cnt ?? 0,
        coverUrl: item.diss_cover || undefined,
        editable: true,
      }));
  }

  async listEphemeralPlaylists(
    account: AccountContext<QQMusicCredentials>,
  ): Promise<PlaylistSummary[]> {
    const creds = account.credentials;
    if (creds.mode === 'public_only') return [];

    const uin = resolveUin(creds);
    const gtk = computeGtk(creds.cookie);
    const results: PlaylistSummary[] = [];
    const seen = new Set<string>();

    // Check user's collected/subscribed playlists (fcg_user_fav_diss) for subscribed official daily/radar playlists
    try {
      await this.limiter.wait();
      const url = new URL('https://c.y.qq.com/fav/fcgi-bin/fcg_get_profile_order_asset.fcg');
      url.searchParams.set('format', 'json');
      url.searchParams.set('inCharset', 'utf8');
      url.searchParams.set('outCharset', 'utf-8');
      url.searchParams.set('ct', '20');
      url.searchParams.set('cid', '205360956');
      url.searchParams.set('userid', uin);
      url.searchParams.set('reqtype', '3');
      url.searchParams.set('sin', '0');
      url.searchParams.set('ein', '50');
      url.searchParams.set('g_tk', String(gtk));

      const res = await fetchWithRetry(url, { headers: this.buildHeaders(creds) });
      if (res.ok) {
        const json = (await res.json()) as {
          code?: number;
          data?: {
            cdlist?: Array<{
              dissid?: number | string;
              dissname?: string;
              songnum?: number;
              logo?: string;
              nickname?: string;
            }>;
          };
        };
        for (const item of json.data?.cdlist ?? []) {
          const id = String(item.dissid ?? '').trim();
          const name = item.dissname?.trim() || '';
          if (!id || id === '0' || !name || seen.has(id)) continue;
          if (
            /每日\s*30|每日推荐|猜你喜欢|新歌雷达|私人雷达|每周推荐|雷达|周推|日推|discovery|radar/i.test(
              name,
            )
          ) {
            seen.add(id);
            results.push({
              id,
              name,
              trackCount: typeof item.songnum === 'number' ? item.songnum : undefined,
              coverUrl: item.logo || undefined,
              ownerName: item.nickname || 'QQ音乐',
              editable: false,
            });
          }
        }
      }
    } catch {
      // Best-effort discovery
    }

    return results;
  }

  async getPlaylistFingerprint(
    account: AccountContext<QQMusicCredentials>,
    playlistId: string,
  ): Promise<string | null> {
    const tracks = await this.getPlaylistTracks(account, playlistId);
    return computeTrackListFingerprint(tracks.map((t) => t.trackId));
  }

  private async fetchTracksBySongIds(
    creds: QQMusicCredentials,
    entries: Array<{ id: number; type: number }>,
  ): Promise<QQRawSong[]> {
    const out: QQRawSong[] = [];
    const batchSize = 100;
    for (let i = 0; i < entries.length; i += batchSize) {
      const chunk = entries.slice(i, i + batchSize);
      const res = await this.postMusicu<{
        req_0?: {
          code?: number;
          data?: { tracks?: QQRawSong[] };
        };
      }>(creds, {
        req_0: {
          module: 'music.trackInfo.UniformRuleCtrl',
          method: 'CgiGetTrackInfo',
          param: {
            ids: chunk.map((e) => e.id),
            types: chunk.map((e) => e.type),
          },
        },
      });
      const tracks = res.req_0?.data?.tracks;
      if (Array.isArray(tracks) && tracks.length > 0) {
        out.push(...tracks);
      }
    }
    return out;
  }

  async getPlaylistTracks(
    account: AccountContext<QQMusicCredentials>,
    playlistId: string,
  ): Promise<CanonicalTrack[]> {
    const dissid = extractQQPlaylistId(playlistId);
    const creds = account.credentials;
    const uin = resolveUin(creds);
    const pageSize = 500;
    const maxPages = 100;
    const expectedCountHint = this.expectedCountByTid.get(`${uin}:${dissid}`) ?? 0;

    const allRawSongs: QQRawSong[] = [];
    const seenKeys = new Set<string>();
    const seenNumericIds = new Set<number>();

    const pushSong = (s: QQRawSong): boolean => {
      const dedupKey = String(s.mid || s.songmid || s.id || s.songid || '').trim();
      const numericId = Number(s.id ?? s.songid ?? 0);
      if (dedupKey && seenKeys.has(dedupKey)) return false;
      if (Number.isFinite(numericId) && numericId > 0 && seenNumericIds.has(numericId)) {
        return false;
      }
      if (dedupKey) seenKeys.add(dedupKey);
      if (Number.isFinite(numericId) && numericId > 0) seenNumericIds.add(numericId);
      allRawSongs.push(s);
      return true;
    };

    let totalSongNum = expectedCountHint;
    let resolvedDirId = this.dirIdByTid.get(`${uin}:${dissid}`) ?? 0;
    let stage1Error: unknown = null;

    // 1. Try modern musicu endpoint with full pagination (supports >1,000 tracks cleanly)
    try {
      let songBegin = 0;

      for (let page = 0; page < maxPages; page++) {
        const musicuRes = await this.postMusicu<{
          req_0?: {
            code?: number;
            data?: {
              total_song_num?: number;
              hasmore?: number;
              dirinfo?: { songnum?: number; dirid?: number };
              songlist?: QQRawSong[];
            };
          };
        }>(creds, {
          req_0: {
            module: 'music.srfDissInfo.aiDissInfo',
            method: 'uniform_get_Dissinfo',
            param: {
              disstid: Number(dissid),
              enc_host_uin: '',
              tag: 1,
              userinfo: 1,
              onlysonglist: page > 0 ? 1 : 0,
              orderlist: 1,
              song_begin: songBegin,
              song_num: pageSize,
            },
          },
        });

        const data = musicuRes.req_0?.data;
        const reportedTotal = Math.max(
          Number(data?.total_song_num ?? 0) || 0,
          Number(data?.dirinfo?.songnum ?? 0) || 0,
        );
        if (reportedTotal > totalSongNum) {
          totalSongNum = reportedTotal;
        }
        const dirIdFromResp = Number(data?.dirinfo?.dirid ?? 0);
        if (Number.isFinite(dirIdFromResp) && dirIdFromResp > 0) {
          resolvedDirId = dirIdFromResp;
        }

        const pageSongs = data?.songlist;
        if (!Array.isArray(pageSongs) || pageSongs.length === 0) {
          break;
        }

        let addedThisPage = 0;
        for (const s of pageSongs) {
          if (pushSong(s)) addedThisPage += 1;
        }

        songBegin += pageSongs.length;

        // Guard against servers ignoring song_begin and repeating identical songs
        if (addedThisPage === 0) {
          break;
        }
        const hasMore = data?.hasmore === 1;
        if (!hasMore) {
          if (totalSongNum > 0) {
            if (songBegin >= totalSongNum) break;
          } else if (pageSongs.length < pageSize) {
            break;
          }
        }
      }
    } catch (err) {
      stage1Error = err;
    }

    // 2. Truncation rescue & classic fallback:
    // Some QQ Music personal playlists (e.g. "我喜欢" / dirid=201 with >1,000 songs) may truncate
    // uniform_get_Dissinfo at 1,000 tracks. Whenever Stage 1 returned 0 songs, fewer than reported/hinted
    // total, or stopped right on the suspicious 1,000 boundary, consult fcg_ucc_getcdinfo_byids_cp.fcg
    // (which exposes the complete `songids` + `songtypes` list) and hydrate any missing tracks via
    // CgiGetTrackInfo, with CgiGetDiss as an additional continuation fallback.
    const needsRescue =
      allRawSongs.length === 0 ||
      (totalSongNum > 0 && allRawSongs.length < totalSongNum) ||
      allRawSongs.length === 1000;

    if (needsRescue) {
      try {
        let fbBegin = 0;
        let fbTotal = totalSongNum;
        let allSongIdEntries: Array<{ id: number; type: number }> = [];
        const probeOnlyFirstCall = allRawSongs.length > 0;

        for (let page = 0; page < maxPages; page++) {
          await this.limiter.wait();
          const url = new URL('https://c.y.qq.com/qzone/fcg-bin/fcg_ucc_getcdinfo_byids_cp.fcg');
          url.searchParams.set('type', '1');
          url.searchParams.set('json', '1');
          url.searchParams.set('utf8', '1');
          url.searchParams.set('onlysong', '0');
          url.searchParams.set('disstid', dissid);
          url.searchParams.set('song_begin', String(fbBegin));
          url.searchParams.set('song_num', String(probeOnlyFirstCall ? 1 : pageSize));
          url.searchParams.set('format', 'json');
          url.searchParams.set('inCharset', 'utf8');
          url.searchParams.set('outCharset', 'utf-8');

          const res = await fetchWithRetry(url, { headers: this.buildHeaders(creds) });
          if (!res.ok) {
            if (allRawSongs.length > 0) break;
            throw new Error(`拉取 QQ 音乐歌单 ${dissid} 失败 HTTP ${res.status}`);
          }
          const json = (await res.json()) as {
            code?: number;
            cdlist?: Array<{
              total_song_num?: number;
              songnum?: number;
              songids?: string;
              songtypes?: string;
              songlist?: QQRawSong[];
            }>;
          };
          if (json.code && json.code !== 0) {
            if (allRawSongs.length > 0) break;
            throw new Error(`QQ 音乐歌单接口返回错误码 ${json.code}`);
          }

          const cd = json.cdlist?.[0];
          const reportedTotal = Math.max(
            Number(cd?.total_song_num ?? 0) || 0,
            Number(cd?.songnum ?? 0) || 0,
          );
          if (reportedTotal > fbTotal) {
            fbTotal = reportedTotal;
            totalSongNum = Math.max(totalSongNum, reportedTotal);
          }

          if (page === 0 && typeof cd?.songids === 'string' && cd.songids.trim()) {
            const rawIds = cd.songids
              .split(',')
              .map((v) => Number(v.trim()))
              .filter((n) => Number.isFinite(n) && n > 0);
            const rawTypes =
              typeof cd.songtypes === 'string'
                ? cd.songtypes.split(',').map((v) => Number(v.trim()) || 0)
                : [];
            allSongIdEntries = rawIds.map((id, idx) => ({
              id,
              type: rawTypes[idx] ?? 0,
            }));
            if (allSongIdEntries.length > totalSongNum) {
              totalSongNum = allSongIdEntries.length;
              fbTotal = Math.max(fbTotal, allSongIdEntries.length);
            }
          }

          const pageSongs = cd?.songlist ?? [];
          let addedThisPage = 0;
          for (const s of pageSongs) {
            if (pushSong(s)) addedThisPage += 1;
          }

          if (probeOnlyFirstCall) {
            break;
          }
          if (pageSongs.length === 0) break;
          fbBegin += pageSongs.length;
          if (addedThisPage === 0) break;
          if (fbTotal > 0) {
            if (fbBegin >= fbTotal) break;
          } else if (pageSongs.length < pageSize) {
            break;
          }
        }

        // Hydrate any songids beyond what songlist returned (bypasses any 1,000-track songlist cap)
        if (allSongIdEntries.length > 0) {
          const missingEntries = allSongIdEntries.filter((e) => !seenNumericIds.has(e.id));
          if (missingEntries.length > 0) {
            const hydrated = await this.fetchTracksBySongIds(creds, missingEntries);
            for (const s of hydrated) {
              pushSong(s);
            }
          }
        }
      } catch (err) {
        if (allRawSongs.length === 0) {
          throw err;
        }
      }

      // 3. Final continuation fallback via music.srfDissInfo.DissInfo / CgiGetDiss (supports dirid=201)
      if (totalSongNum > 0 && allRawSongs.length < totalSongNum) {
        try {
          let cgiBegin = allRawSongs.length;
          for (let page = 0; page < maxPages; page++) {
            const res = await this.postMusicu<{
              req_0?: {
                code?: number;
                data?: {
                  total_song_num?: number;
                  hasmore?: number;
                  dirinfo?: { songnum?: number };
                  songlist?: QQRawSong[];
                };
              };
            }>(creds, {
              req_0: {
                module: 'music.srfDissInfo.DissInfo',
                method: 'CgiGetDiss',
                param: {
                  disstid: Number(dissid),
                  ...(resolvedDirId > 0 ? { dirid: resolvedDirId } : {}),
                  song_begin: cgiBegin,
                  song_num: 300,
                  tag: true,
                  userinfo: true,
                },
              },
            });
            const data = res.req_0?.data;
            const pageSongs = data?.songlist;
            if (!Array.isArray(pageSongs) || pageSongs.length === 0) break;

            let addedThisPage = 0;
            for (const s of pageSongs) {
              if (pushSong(s)) addedThisPage += 1;
            }
            cgiBegin += pageSongs.length;
            if (addedThisPage === 0) break;
            if (cgiBegin >= totalSongNum && data?.hasmore !== 1) break;
          }
        } catch {
          // Best-effort continuation; preserve already-collected tracks
        }
      }
    }

    if (allRawSongs.length === 0 && stage1Error) {
      throw stage1Error;
    }

    this.cacheRawSongs(allRawSongs);
    return allRawSongs.map(mapQQSong).filter((t): t is CanonicalTrack => t !== null);
  }

  async searchByIsrc(
    _account: AccountContext<QQMusicCredentials>,
    _isrcs: string[],
  ): Promise<Map<string, CanonicalTrack[]>> {
    // QQ Music public search does not reliably expose an ISRC filter
    return new Map();
  }

  async searchTracks(
    account: AccountContext<QQMusicCredentials>,
    query: SearchQuery,
  ): Promise<CanonicalTrack[]> {
    const rawKeyword =
      query.rawQuery?.trim() || `${query.title} ${query.artists.slice(0, 2).join(' ')}`.trim();
    const keyword = toSimplifiedChinese(rawKeyword);
    const limit = Math.min(query.limit ?? 10, 20);

    const res = await this.postMusicu<{
      req_0?: {
        data?: {
          body?: {
            song?: {
              list?: QQRawSong[];
            };
          };
        };
      };
    }>(
      account.credentials,
      {
        req_0: {
          module: 'music.search.SearchCgiService',
          method: 'DoSearchForQQMusicDesktop',
          param: {
            num_per_page: limit,
            page_num: 1,
            query: keyword,
            search_type: 0,
          },
        },
      },
      false,
      0,
      { ct: 19, cv: 1859 },
    );

    const list = res.req_0?.data?.body?.song?.list ?? [];
    this.cacheRawSongs(list);
    return list.map(mapQQSong).filter((t): t is CanonicalTrack => t !== null);
  }

  async addTracks(
    account: AccountContext<QQMusicCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    const creds = account.credentials;
    if (creds.mode !== 'cookie' || !creds.cookie) {
      throw new Error('向 QQ 音乐写入歌单需要登录 Cookie，当前账号为仅公开只读模式');
    }
    if (trackIds.length === 0) return;

    const dirId = await this.resolveDirId(creds, playlistId);
    const songInfos = await this.resolveSongInfos(creds, trackIds);
    if (songInfos.length === 0) {
      throw new Error('未能解析出有效的 QQ 音乐数字歌曲 ID，无法写入歌单');
    }

    for (let i = 0; i < songInfos.length; i += 50) {
      const chunk = songInfos.slice(i, i + 50);
      const res = await this.postMusicu<{
        code?: number;
        req_0?: { code?: number; msg?: string; data?: { retCode?: number; msg?: string } };
      }>(
        creds,
        {
          req_0: {
            module: 'music.musicasset.PlaylistDetailWrite',
            method: 'AddSonglist',
            param: {
              dirId,
              v_songInfo: chunk,
            },
          },
        },
        true,
      );

      const outerCode = res.code ?? 0;
      const reqCode = res.req_0?.code ?? 0;
      const retCode = res.req_0?.data?.retCode ?? 0;
      if (outerCode === 1000 || reqCode === 1000 || retCode === 1000) {
        throw new Error(
          'QQ 音乐登录态已过期 (code=1000)，当前 Cookie 仅能读取公开歌单，无法写入歌单。请前往「账号管理」重新更新 QQ 音乐 Cookie 后重试。',
        );
      }
      if (outerCode !== 0 || reqCode !== 0 || retCode !== 0) {
        const msg = res.req_0?.data?.msg || res.req_0?.msg || '请检查 QQ 音乐 Cookie 是否过期';
        throw new Error(
          `QQ 音乐写入歌单失败 (code=${outerCode || reqCode}, retCode=${retCode}): ${msg}`,
        );
      }
    }
  }

  async removeTracks(
    account: AccountContext<QQMusicCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    const creds = account.credentials;
    if (creds.mode !== 'cookie' || !creds.cookie) {
      throw new Error('从 QQ 音乐移除曲目需要登录 Cookie，当前账号为仅公开只读模式');
    }
    if (trackIds.length === 0) return;

    const dirId = await this.resolveDirId(creds, playlistId);
    const songInfos = await this.resolveSongInfos(creds, trackIds);
    if (songInfos.length === 0) return;

    for (let i = 0; i < songInfos.length; i += 50) {
      const chunk = songInfos.slice(i, i + 50);
      const res = await this.postMusicu<{
        code?: number;
        req_0?: { code?: number; msg?: string; data?: { retCode?: number; msg?: string } };
      }>(
        creds,
        {
          req_0: {
            module: 'music.musicasset.PlaylistDetailWrite',
            method: 'DelSonglist',
            param: {
              dirId,
              v_songInfo: chunk,
            },
          },
        },
        true,
      );

      const outerCode = res.code ?? 0;
      const reqCode = res.req_0?.code ?? 0;
      const retCode = res.req_0?.data?.retCode ?? 0;
      if (outerCode === 1000 || reqCode === 1000 || retCode === 1000) {
        throw new Error(
          'QQ 音乐登录态已过期 (code=1000)，当前 Cookie 仅能读取公开歌单，无法修改歌单。请前往「账号管理」重新更新 QQ 音乐 Cookie 后重试。',
        );
      }
      if (outerCode !== 0 || reqCode !== 0 || retCode !== 0) {
        const msg = res.req_0?.data?.msg || res.req_0?.msg || '请检查 QQ 音乐 Cookie 是否过期';
        throw new Error(
          `QQ 音乐移除歌单曲目失败 (code=${outerCode || reqCode}, retCode=${retCode}): ${msg}`,
        );
      }
    }
  }

  async createPlaylist(
    account: AccountContext<QQMusicCredentials>,
    params: { name: string; description?: string; isPublic?: boolean },
  ): Promise<PlaylistSummary> {
    const creds = account.credentials;
    if (creds.mode !== 'cookie' || !creds.cookie) {
      throw new Error('创建 QQ 音乐歌单需要登录 Cookie，当前账号为仅公开只读模式');
    }

    const dirName = params.name.trim();
    const dirDesc = params.description?.trim();
    const payload = {
      req_0: {
        module: 'music.musicasset.PlaylistBaseWrite',
        method: 'AddPlaylist',
        param: {
          bFmtUtf8: true,
          dirName,
        },
      },
    };

    type CreateResultFields = {
      dirId?: number;
      dirid?: number;
      tid?: number | string;
    };

    type CreateRes = {
      code?: number;
      req_0?: {
        code?: number;
        msg?: string;
        data?: {
          retCode?: number;
          msg?: string;
          dirId?: number;
          dirid?: number;
          tid?: number | string;
          result?: CreateResultFields;
        };
      };
    };

    const parseCreateRes = (r: CreateRes) => {
      const resultObj = r.req_0?.data?.result;
      const dirId = Number(
        resultObj?.dirId ??
          resultObj?.dirid ??
          r.req_0?.data?.dirId ??
          r.req_0?.data?.dirid ??
          0,
      );
      const tid = String(resultObj?.tid ?? r.req_0?.data?.tid ?? '').trim();
      return {
        outerCode: r.code ?? 0,
        reqCode: r.req_0?.code ?? 0,
        retCode: r.req_0?.data?.retCode ?? 0,
        dirId,
        tid,
      };
    };

    let res = await this.postMusicu<CreateRes>(creds, payload, false);
    let parsed = parseCreateRes(res);

    if (
      parsed.outerCode === 0 &&
      parsed.reqCode !== 0 &&
      parsed.reqCode !== 1000 &&
      parsed.reqCode !== 80081 &&
      !parsed.tid &&
      !parsed.dirId
    ) {
      res = await this.postMusicu<CreateRes>(creds, payload, true);
      parsed = parseCreateRes(res);
    }

    if (parsed.outerCode === 1000 || parsed.reqCode === 1000 || parsed.retCode === 1000) {
      throw new Error(
        'QQ 音乐登录态已过期 (code=1000)，当前 Cookie 仅能读取公开歌单，无法创建或写入歌单。请前往「账号管理」重新更新 QQ 音乐 Cookie 后重试。',
      );
    }

    const uin = resolveUin(creds);

    // code=80081 means a playlist with the exact same name already exists (and QQ returns its dirId/tid in data.result).
    // Safely reuse it ONLY if it is currently empty (0 tracks, e.g. from an earlier retry); otherwise refuse to avoid overwriting user data.
    if (parsed.reqCode === 80081) {
      const existingId =
        (parsed.tid && parsed.tid !== '0' ? parsed.tid : '') ||
        (Number.isFinite(parsed.dirId) && parsed.dirId > 0 ? String(parsed.dirId) : '');
      let existingSongCount: number | null = null;
      try {
        const listRes = await this.postMusicu<{
          req_0?: {
            code?: number;
            data?: {
              v_playlist?: Array<{
                dirId?: number;
                tid?: number | string;
                dirName?: string;
                songNum?: number;
              }>;
            };
          };
        }>(creds, {
          req_0: {
            module: 'music.musicasset.PlaylistBaseRead',
            method: 'GetPlaylistByUin',
            param: { uin },
          },
        });
        const match = (listRes.req_0?.data?.v_playlist ?? []).find(
          (p) =>
            (existingId && (String(p.tid ?? '') === existingId || String(p.dirId ?? '') === existingId)) ||
            p.dirName === dirName,
        );
        if (match && typeof match.songNum === 'number') {
          existingSongCount = match.songNum;
        }
      } catch {
        // If verification lookup fails, do not assume it's empty
      }

      if (existingId && existingSongCount === 0) {
        if (parsed.tid && parsed.tid !== '0' && Number.isFinite(parsed.dirId) && parsed.dirId > 0) {
          this.dirIdByTid.set(`${uin}:${parsed.tid}`, parsed.dirId);
        }
        return {
          id: existingId,
          name: dirName,
          description: dirDesc,
          trackCount: 0,
          editable: true,
        };
      }

      const countHint =
        existingSongCount !== null && existingSongCount > 0
          ? `（内含 ${existingSongCount} 首歌）`
          : '';
      throw new Error(
        `QQ 音乐已存在同名歌单「${dirName}」${countHint} (code=80081)，请更换歌单名称，或改用下方「绑定已有歌单」。`,
      );
    }

    const id =
      (parsed.tid && parsed.tid !== '0' ? parsed.tid : '') ||
      (Number.isFinite(parsed.dirId) && parsed.dirId > 0 ? String(parsed.dirId) : '');
    if (parsed.outerCode !== 0 || parsed.reqCode !== 0 || parsed.retCode !== 0 || !id) {
      const detail =
        res.req_0?.data?.msg || res.req_0?.msg || '请检查 QQ 音乐 Cookie 是否有效或稍后重试';
      throw new Error(
        `QQ 音乐创建歌单失败 (code=${parsed.outerCode || parsed.reqCode || parsed.retCode}): ${detail}`,
      );
    }

    if (parsed.tid && parsed.tid !== '0' && Number.isFinite(parsed.dirId) && parsed.dirId > 0) {
      this.dirIdByTid.set(`${uin}:${parsed.tid}`, parsed.dirId);
    }

    return {
      id,
      name: dirName,
      description: dirDesc,
      trackCount: 0,
      editable: true,
    };
  }
}
