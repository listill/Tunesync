import type { CanonicalTrack, DeadTrackReason, PlaylistSummary } from '@tunesync/shared';
import {
  chunkArray,
  computeTrackListFingerprint,
  fetchWithRetry,
  MinIntervalLimiter,
  RateLimitError,
  type AccountContext,
  type AppleMusicCredentials,
  type AuthHealth,
  type MusicPlatformAdapter,
  type SearchQuery,
} from './base.js';
import { syncEventBus } from '../core/events.js';

const AM_API_BASE = 'https://api.music.apple.com/v1';
const AM_AMP_API_BASE = 'https://amp-api.music.apple.com/v1';

/**
 * Apple Music returns HTTP 404 (code 40403 "No related resources found for tracks")
 * instead of 200 { data: [] } when reading an empty playlist!
 */
function isAppleEmptyResourceError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('HTTP 404') && (msg.includes('40403') || msg.includes('No related resources'));
}

export interface AmRawSong {
  id: string;
  type?: string;
  attributes?: {
    name?: string;
    artistName?: string;
    albumName?: string;
    releaseDate?: string;
    durationInMillis?: number;
    isrc?: string;
    contentRating?: string;
    url?: string;
    artwork?: { url?: string };
    previews?: Array<{ url?: string }>;
    playParams?: { catalogId?: string; id?: string };
  };
  relationships?: {
    catalog?: {
      data?: AmRawSong[];
    };
  };
}

function formatArtworkUrl(url?: string): string | undefined {
  if (!url) return undefined;
  return url.replace('{w}', '300').replace('{h}', '300');
}

export function mapAmSong(raw: AmRawSong, locale?: string): CanonicalTrack | null {
  const catalogEntry = raw.relationships?.catalog?.data?.[0];
  const attrs = catalogEntry?.attributes ?? raw.attributes;
  const catalogId = catalogEntry?.id ?? raw.attributes?.playParams?.catalogId;
  const isDeadLibrarySong =
    raw.type === 'library-songs' &&
    Boolean(raw.attributes?.name) &&
    !catalogEntry &&
    !raw.attributes?.playParams?.catalogId;

  const trackId = isDeadLibrarySong
    ? raw.id
    : catalogId ?? (raw.type === 'songs' ? raw.id : undefined);

  if (!trackId || !attrs?.name) return null;

  const artists = (attrs.artistName ?? 'Unknown Artist')
    .split(/\s*(?:&|,|、|\/|feat\.|ft\.)\s*/i)
    .map((s) => s.trim())
    .filter(Boolean);

  const localizedTitles: Record<string, string> | undefined = locale
    ? { [locale]: attrs.name.trim() }
    : undefined;

  let availability: 'AVAILABLE' | 'UNAVAILABLE' = 'AVAILABLE';
  let unavailableReason: DeadTrackReason | undefined;
  let unavailableDetail: string | undefined;

  if (isDeadLibrarySong) {
    availability = 'UNAVAILABLE';
    if (!raw.attributes?.playParams) {
      unavailableReason = 'COPYRIGHT_REMOVED';
      unavailableDetail = 'Apple Music 资料库曲目缺少播放参数 (playParams 缺失)';
    } else {
      unavailableReason = 'NO_CATALOG_MATCH';
      unavailableDetail = 'Apple Music 当前区域目录无对应版权曲目 (无 catalogId)';
    }
  }

  return {
    platform: 'apple_music',
    trackId,
    title: attrs.name.trim(),
    localizedTitles,
    artists: artists.length > 0 ? artists : ['Unknown Artist'],
    album: attrs.albumName?.trim() || undefined,
    releaseDate: attrs.releaseDate || undefined,
    durationMs: attrs.durationInMillis,
    isrc: attrs.isrc?.trim() || undefined,
    previewUrl: attrs.previews?.[0]?.url || undefined,
    coverUrl: formatArtworkUrl(attrs.artwork?.url),
    externalUrl: attrs.url || undefined,
    isExplicit: attrs.contentRating === 'explicit',
    availability,
    ...(unavailableReason ? { unavailableReason } : {}),
    ...(unavailableDetail ? { unavailableDetail } : {}),
  };
}

export class AppleMusicAdapter implements MusicPlatformAdapter<AppleMusicCredentials> {
  readonly platform = 'apple_music' as const;
  private readonly limiter = new MinIntervalLimiter(
    process.env.VITEST ? 10 : 1200,
    process.env.VITEST ? 5 : 400,
  );
  private readonly itunesSearchLimiter = new MinIntervalLimiter(
    process.env.VITEST ? 10 : 1600,
    process.env.VITEST ? 5 : 400,
  );
  private catalogSearchCooldownUntil = 0;

  private async request<T>(
    account: AccountContext<AppleMusicCredentials>,
    pathOrUrl: string,
    init: RequestInit = {},
    retries = 3,
    attempt = 0,
  ): Promise<T> {
    await this.limiter.wait();
    const { developerToken, mediaUserToken } = account.credentials;
    const cleanDevToken = developerToken.replace(/^Bearer\s+/i, '').trim();
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${AM_API_BASE}${pathOrUrl}`;

    const method = (init.method ?? 'GET').toUpperCase();
    const isMutating = method !== 'GET' && method !== 'HEAD';

    const res = await fetchWithRetry(
      url,
      {
        ...init,
        headers: {
          Authorization: `Bearer ${cleanDevToken}`,
          'Music-User-Token': mediaUserToken.trim(),
          'Media-User-Token': mediaUserToken.trim(),
          Origin: 'https://music.apple.com',
          Referer: 'https://music.apple.com/',
          'Content-Type': 'application/json',
          ...(init.headers ?? {}),
        },
      },
      { retryOn5xx: !isMutating },
    );

    if (res.status === 429) {
      const retryAfterHeader = Number(res.headers.get('Retry-After') ?? '');
      const retryAfterSec =
        Number.isFinite(retryAfterHeader) && retryAfterHeader > 0
          ? retryAfterHeader
          : Math.min(3 * Math.pow(2, attempt), 20);
      if (retries > 0 && retryAfterSec <= 30) {
        if (!process.env.VITEST) {
          syncEventBus.emit({
            type: 'track_processed',
            message: `Apple Music 触发限流 (HTTP 429)，等待 ${retryAfterSec} 秒后自动重试...`,
            timestamp: Date.now(),
          });
        }
        await new Promise((r) => setTimeout(r, process.env.VITEST ? 20 : retryAfterSec * 1000));
        return this.request<T>(account, pathOrUrl, init, retries - 1, attempt + 1);
      }
      this.catalogSearchCooldownUntil = Date.now() + 90_000;
      throw new RateLimitError(
        'apple_music',
        Math.max(retryAfterSec, 30),
        `Apple Music API 触发限流 (HTTP 429 / 42900)，请稍候约 ${Math.max(retryAfterSec, 30)} 秒后继续`,
      );
    }

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Apple Music API HTTP ${res.status}: ${text.slice(0, 240)}`);
    }

    if (res.status === 204 || res.status === 202) return undefined as T;
    const text = await res.text();
    if (!text.trim()) return undefined as T;
    return JSON.parse(text) as T;
  }

  /**
   * Fallback catalog search via Apple's separate public iTunes Search API.
   * Only valid for storefronts that have an iTunes Store (NOT Mainland China 'cn',
   * because cross-region hk/tw catalog IDs are rejected with HTTP 500 when added to cn playlists).
   */
  private async searchTracksViaItunesFallback(
    term: string,
    storefront: string,
    limit: number,
  ): Promise<CanonicalTrack[]> {
    const sf = storefront.toLowerCase();
    if (sf === 'cn') return [];

    await this.itunesSearchLimiter.wait();
    const params = new URLSearchParams({
      term,
      country: sf,
      media: 'music',
      entity: 'song',
      limit: String(Math.min(limit, 15)),
    });
    const res = await fetchWithRetry(`https://itunes.apple.com/search?${params.toString()}`, {
      headers: { Accept: 'application/json' },
    });
    if (res.status === 429 || res.status === 403) {
      throw new RateLimitError('apple_music', 60, 'Apple Music / iTunes 搜索均触发限流，请稍后继续');
    }
    if (!res.ok) return [];

    const json = (await res.json()) as {
      results?: Array<{
        trackId?: number;
        trackName?: string;
        artistName?: string;
        collectionName?: string;
        releaseDate?: string;
        trackTimeMillis?: number;
        previewUrl?: string;
        artworkUrl100?: string;
        trackViewUrl?: string;
        trackExplicitness?: string;
      }>;
    };
    const tracks: CanonicalTrack[] = [];
    for (const item of json.results ?? []) {
      if (!item.trackId || !item.trackName) continue;
      const artists = (item.artistName ?? 'Unknown Artist')
        .split(/\s*(?:&|,|、|\/|feat\.|ft\.)\s*/i)
        .map((s) => s.trim())
        .filter(Boolean);
      tracks.push({
        platform: 'apple_music',
        trackId: String(item.trackId),
        title: item.trackName.trim(),
        artists: artists.length > 0 ? artists : ['Unknown Artist'],
        album: item.collectionName?.trim() || undefined,
        releaseDate: item.releaseDate?.slice(0, 10) || undefined,
        durationMs: item.trackTimeMillis,
        previewUrl: item.previewUrl || undefined,
        coverUrl: item.artworkUrl100?.replace('100x100bb', '300x300bb') || undefined,
        externalUrl: item.trackViewUrl || undefined,
        isExplicit: item.trackExplicitness === 'explicit',
      });
    }
    return tracks;
  }

  /**
   * Resolve track IDs against the user's own storefront via filter[equivalents].
   * Maps cross-region IDs to playable local storefront IDs and strips songs unavailable in this region.
   */
  private async resolveStorefrontEquivalentIds(
    account: AccountContext<AppleMusicCredentials>,
    storefront: string,
    trackIds: string[],
  ): Promise<string[] | null> {
    if (trackIds.length === 0) return [];
    try {
      const res = await this.request<{ data?: Array<{ id?: string }> }>(
        account,
        `/catalog/${encodeURIComponent(storefront)}/songs?filter[equivalents]=${encodeURIComponent(trackIds.join(','))}`,
        {},
        0,
      );
      const validIds = new Set<string>();
      for (const item of res.data ?? []) {
        if (item.id) validIds.add(item.id);
      }
      return [...validIds];
    } catch {
      return null;
    }
  }

  async checkAuthHealth(account: AccountContext<AppleMusicCredentials>): Promise<AuthHealth> {
    try {
      const res = await this.request<{
        data?: Array<{ id: string; attributes?: { name?: string; defaultLanguageTag?: string } }>;
      }>(account, '/me/storefront');

      const sf = res.data?.[0];
      const detectedStorefront = sf?.id || account.credentials.storefront || 'cn';
      if (detectedStorefront !== account.credentials.storefront) {
        account.credentials = { ...account.credentials, storefront: detectedStorefront };
        if (account.onCredentialsUpdated) {
          await account.onCredentialsUpdated(account.credentials);
        }
      }

      return {
        status: 'ACTIVE',
        storefront: detectedStorefront,
        message: `Web Token 有效（区域: ${sf?.attributes?.name ?? detectedStorefront} / ${detectedStorefront}）`,
      };
    } catch (err) {
      return {
        status: 'EXPIRED',
        message: `Apple Music Token 校验失败：${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  async listUserPlaylists(account: AccountContext<AppleMusicCredentials>): Promise<PlaylistSummary[]> {
    const playlists: PlaylistSummary[] = [];
    let nextPath: string | null = '/me/library/playlists?limit=100';

    while (nextPath) {
      const res: {
        data?: Array<{
          id: string;
          attributes?: {
            name?: string;
            description?: { standard?: string };
            canEdit?: boolean;
            isPublic?: boolean;
            artwork?: { url?: string };
          };
        }>;
        next?: string;
      } = await this.request(
        account,
        nextPath.startsWith('/v1/') ? `https://api.music.apple.com${nextPath}` : nextPath,
      );

      for (const item of res.data ?? []) {
        playlists.push({
          id: item.id,
          name: item.attributes?.name ?? `Playlist ${item.id}`,
          description: item.attributes?.description?.standard,
          coverUrl: formatArtworkUrl(item.attributes?.artwork?.url),
          isPublic: item.attributes?.isPublic,
          editable: item.attributes?.canEdit ?? true,
        });
      }
      nextPath = res.next ?? null;
    }

    return playlists;
  }

  async listEphemeralPlaylists(
    account: AccountContext<AppleMusicCredentials>,
  ): Promise<PlaylistSummary[]> {
    const locale = account.credentials.preferredLocale || 'zh-Hans-CN';
    const playlists: PlaylistSummary[] = [];
    const seen = new Set<string>();

    try {
      const res = await this.request<{
        data?: Array<{
          id?: string;
          type?: string;
          attributes?: {
            title?: { stringForDisplay?: string };
            isGroupRecommendation?: boolean;
          };
          relationships?: {
            contents?: {
              data?: Array<{
                id?: string;
                type?: string;
                attributes?: {
                  name?: string;
                  description?: { standard?: string; short?: string };
                  artwork?: { url?: string };
                  curatorName?: string;
                  playlistType?: string;
                };
              }>;
            };
          };
        }>;
      }>(account, `/me/recommendations?limit=25&l=${encodeURIComponent(locale)}`);

      for (const group of res.data ?? []) {
        const groupTitle = group.attributes?.title?.stringForDisplay ?? '';
        for (const item of group.relationships?.contents?.data ?? []) {
          if (item.type !== 'playlists' || !item.id || seen.has(item.id)) continue;
          const name = item.attributes?.name?.trim() || '';
          const playlistType = item.attributes?.playlistType ?? '';
          // Personal mixes have IDs starting with pl.pm- or playlistType personal-mix, or match known rotating mix titles
          const isPersonalMix =
            item.id.startsWith('pl.pm-') ||
            playlistType === 'personal-mix' ||
            /mix|精选|精选集|新歌|最爱|放松|活力|重度|朋友|discovery|station|made for you|为你推荐/i.test(
              `${name} ${groupTitle}`,
            );
          if (!isPersonalMix) continue;
          seen.add(item.id);
          playlists.push({
            id: item.id,
            name: name || item.id,
            description:
              item.attributes?.description?.short ||
              item.attributes?.description?.standard ||
              groupTitle ||
              undefined,
            coverUrl: formatArtworkUrl(item.attributes?.artwork?.url),
            ownerName: item.attributes?.curatorName || 'Apple Music',
            editable: false,
          });
        }
      }
    } catch {
      // Best-effort discovery; ignore if storefront/token restricts /me/recommendations
    }

    return playlists;
  }

  async getPlaylistFingerprint(
    account: AccountContext<AppleMusicCredentials>,
    playlistId: string,
  ): Promise<string | null> {
    const tracks = await this.getPlaylistTracks(account, playlistId);
    return computeTrackListFingerprint(tracks.map((t) => t.trackId));
  }

  async getPlaylistTracks(
    account: AccountContext<AppleMusicCredentials>,
    playlistId: string,
  ): Promise<CanonicalTrack[]> {
    const locale = account.credentials.preferredLocale || 'zh-Hans-CN';
    const storefront = account.credentials.storefront || 'us';
    const tracks: CanonicalTrack[] = [];
    const isPersonalLibraryPlaylist = playlistId.startsWith('p.');
    let nextPath: string | null = isPersonalLibraryPlaylist
      ? `/me/library/playlists/${encodeURIComponent(playlistId)}/tracks?limit=100&include=catalog&l=${encodeURIComponent(locale)}`
      : `/catalog/${encodeURIComponent(storefront)}/playlists/${encodeURIComponent(playlistId)}/tracks?limit=100&l=${encodeURIComponent(locale)}`;

    while (nextPath) {
      const url = nextPath.startsWith('/v1/')
        ? `https://api.music.apple.com${nextPath}`
        : nextPath;
      let res: { data?: AmRawSong[]; next?: string };
      try {
        res = await this.request(account, url);
      } catch (err) {
        if (isAppleEmptyResourceError(err)) {
          break;
        }
        throw err;
      }
      for (const raw of res.data ?? []) {
        const mapped = mapAmSong(raw, locale);
        if (mapped) tracks.push(mapped);
      }
      nextPath = res.next ?? null;
    }

    // If storefront is non-CN (e.g. us/jp) and user tracks are localized, enrich Chinese titles via catalog batch lookup
    if (storefront !== 'cn' && tracks.length > 0 && locale.startsWith('zh')) {
      const catalogIds = tracks.map((t) => t.trackId).filter((id) => /^\d+$/.test(id));
      for (const batch of chunkArray(catalogIds, 100)) {
        try {
          const zhRes = await this.request<{ data?: AmRawSong[] }>(
            account,
            `/catalog/${storefront}/songs?ids=${batch.join(',')}&l=zh-Hans-CN`,
          );
          const zhMap = new Map<string, string>();
          for (const song of zhRes.data ?? []) {
            if (song.id && song.attributes?.name) {
              zhMap.set(song.id, song.attributes.name.trim());
            }
          }
          for (const t of tracks) {
            const zhTitle = zhMap.get(t.trackId);
            if (zhTitle && zhTitle !== t.title) {
              t.localizedTitles = { ...(t.localizedTitles ?? {}), 'zh-Hans-CN': zhTitle };
            }
          }
        } catch {
          // Best-effort enrichment
        }
      }
    }

    return tracks;
  }

  /**
   * Apple Music supports up to 25 comma-separated ISRCs in a single call!
   */
  async searchByIsrc(
    account: AccountContext<AppleMusicCredentials>,
    isrcs: string[],
  ): Promise<Map<string, CanonicalTrack[]>> {
    const storefront = account.credentials.storefront || 'cn';
    const locale = account.credentials.preferredLocale || 'zh-Hans-CN';
    const result = new Map<string, CanonicalTrack[]>();
    const unique = [...new Set(isrcs.map((s) => s.trim()).filter(Boolean))];

    for (const batch of chunkArray(unique, 25)) {
      const params = new URLSearchParams({
        'filter[isrc]': batch.join(','),
        l: locale,
      });
      try {
        const res = await this.request<{ data?: AmRawSong[] }>(
          account,
          `/catalog/${storefront}/songs?${params.toString()}`,
        );
        for (const raw of res.data ?? []) {
          const mapped = mapAmSong(raw, locale);
          if (mapped?.isrc) {
            const key = mapped.isrc.toUpperCase();
            const existing = result.get(key) ?? [];
            existing.push(mapped);
            result.set(key, existing);
          }
        }
      } catch {
        // Fall back to text search for missed batch
      }
    }

    return result;
  }

  /**
   * Multi-locale retrieval to counter Apple Music's aggressive storefront title translation.
   */
  async searchTracks(
    account: AccountContext<AppleMusicCredentials>,
    query: SearchQuery,
  ): Promise<CanonicalTrack[]> {
    const storefront = account.credentials.storefront || 'cn';
    const term =
      query.rawQuery?.trim() || `${query.title} ${query.artists.slice(0, 2).join(' ')}`.trim();
    const limit = Math.min(query.limit ?? 10, 25);

    const canUseItunesFallback = storefront.toLowerCase() !== 'cn';

    // If api.music.apple.com recently hit HTTP 429 on a non-cn storefront, route catalog searches
    // through that storefront's iTunes Search API during cooldown at zero api.music.apple.com quota cost!
    if (canUseItunesFallback && Date.now() < this.catalogSearchCooldownUntil) {
      return this.searchTracksViaItunesFallback(term, storefront, limit);
    }

    const locales = new Set<string>([
      account.credentials.preferredLocale || 'zh-Hans-CN',
      ...(query.localeHints ?? []),
    ]);
    if (/[\u3040-\u30ff]/.test(term)) {
      locales.add('ja-JP');
    } else if (/[\uac00-\ud7af]/.test(term)) {
      locales.add('ko-KR');
    }
    // For overseas storefronts searching Chinese songs, also try default en-US if first pass is sparse
    if (storefront !== 'cn') {
      locales.add('en-US');
    }

    const dedup = new Map<string, CanonicalTrack>();
    let lastError: unknown = null;
    let succeededLocales = 0;
    for (const locale of locales) {
      const params = new URLSearchParams({
        term,
        types: 'songs',
        limit: String(limit),
        l: locale,
      });
      try {
        const res = await this.request<{
          results?: { songs?: { data?: AmRawSong[] } };
        }>(account, `/catalog/${storefront}/search?${params.toString()}`, {}, 1);
        succeededLocales++;

        for (const raw of res.results?.songs?.data ?? []) {
          const mapped = mapAmSong(raw, locale);
          if (!mapped) continue;
          const prev = dedup.get(mapped.trackId);
          if (prev) {
            prev.localizedTitles = {
              ...(prev.localizedTitles ?? {}),
              ...(mapped.localizedTitles ?? {}),
            };
          } else {
            dedup.set(mapped.trackId, mapped);
          }
        }
      } catch (err) {
        if (err instanceof RateLimitError) {
          if (dedup.size > 0) return [...dedup.values()];
          // Seamless fallback to same-storefront iTunes Search API on 429 (non-cn storefronts only).
          // For cn accounts, propagate RateLimitError instead of returning unplayable hk/tw IDs!
          if (canUseItunesFallback) {
            return this.searchTracksViaItunesFallback(term, storefront, limit);
          }
          throw err;
        }
        lastError = err;
      }
      // Stop after first locale as soon as we already got enough candidates (halves AM API calls!)
      if (dedup.size >= 3) break;
    }

    if (succeededLocales === 0 && lastError) {
      throw lastError;
    }

    return [...dedup.values()];
  }

  async addTracks(
    account: AccountContext<AppleMusicCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;

    const storefront = (account.credentials.storefront || account.storefront || 'cn').toLowerCase();

    for (const batch of chunkArray(trackIds, 25)) {
      try {
        await this.request(account, `/me/library/playlists/${encodeURIComponent(playlistId)}/tracks`, {
          method: 'POST',
          body: JSON.stringify({
            data: batch.map((id) => ({ id, type: 'songs' })),
          }),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/HTTP (400|404|500)/.test(msg)) {
          throw err;
        }
        // Apple Music returns HTTP 500/400/404 when a catalog song ID is unavailable in the user's storefront.
        // Check filter[equivalents] to either remap to local storefront IDs or surface a clear copyright error.
        const resolvedIds = await this.resolveStorefrontEquivalentIds(account, storefront, batch);
        if (resolvedIds === null) {
          throw err;
        }
        if (resolvedIds.length === 0) {
          throw new Error(
            batch.length === 1
              ? `该曲目在当前 Apple Music 账号区域（${storefront}）无版权或已下架，无法写入歌单`
              : `待写入的 ${batch.length} 首曲目在当前 Apple Music 账号区域（${storefront}）均无版权或已下架，无法写入歌单`,
          );
        }
        const sameSet =
          resolvedIds.length === batch.length &&
          resolvedIds.every((id, idx) => id === batch[idx]);
        if (sameSet) {
          throw err;
        }
        await this.request(account, `/me/library/playlists/${encodeURIComponent(playlistId)}/tracks`, {
          method: 'POST',
          body: JSON.stringify({
            data: resolvedIds.map((id) => ({ id, type: 'songs' })),
          }),
        });
      }
    }
  }

  /**
   * Remove tracks from a specific Apple Music library playlist ONLY (never deletes from library)
   * using the Apple Music Web Player internal endpoint:
   * DELETE https://amp-api.music.apple.com/v1/me/library/playlists/{playlistId}/tracks?ids[library-songs]={libId}&mode=all&art[url]=f
   */
  async removeTracks(
    account: AccountContext<AppleMusicCredentials>,
    playlistId: string,
    trackIds: string[],
  ): Promise<void> {
    if (trackIds.length === 0) return;

    const wanted = new Set(trackIds);
    const librarySongIds = new Set<string>();

    // Collect any IDs that are already library-song IDs (i.xxxxx)
    for (const id of trackIds) {
      if (id.startsWith('i.')) {
        librarySongIds.add(id);
      }
    }

    // Resolve Catalog Song IDs -> Playlist Library Song IDs (i.xxxxx) by scanning playlist entries
    let nextPath: string | null =
      `/me/library/playlists/${encodeURIComponent(playlistId)}/tracks?limit=100&include=catalog`;
    while (nextPath) {
      const url = nextPath.startsWith('/v1/')
        ? `https://api.music.apple.com${nextPath}`
        : nextPath;
      let res: { data?: AmRawSong[]; next?: string };
      try {
        res = await this.request(account, url);
      } catch (err) {
        if (isAppleEmptyResourceError(err)) {
          break;
        }
        throw err;
      }
      for (const raw of res.data ?? []) {
        const libId = raw.id;
        const catalogId =
          raw.relationships?.catalog?.data?.[0]?.id ??
          raw.attributes?.playParams?.catalogId;
        if (libId && (wanted.has(libId) || (catalogId && wanted.has(catalogId)))) {
          librarySongIds.add(libId);
        }
      }
      nextPath = res.next ?? null;
    }

    if (librarySongIds.size === 0) return;

    const idsList = [...librarySongIds];
    for (const batch of chunkArray(idsList, 10)) {
      const deleteUrl = `${AM_AMP_API_BASE}/me/library/playlists/${encodeURIComponent(
        playlistId,
      )}/tracks?ids[library-songs]=${encodeURIComponent(batch.join(','))}&mode=all&art%5Burl%5D=f`;
      try {
        await this.request(account, deleteUrl, { method: 'DELETE' });
      } catch (err) {
        if (batch.length === 1) throw err;
        // Fallback to single-track DELETE if batch comma-separated IDs are rejected
        for (const singleId of batch) {
          const singleUrl = `${AM_AMP_API_BASE}/me/library/playlists/${encodeURIComponent(
            playlistId,
          )}/tracks?ids[library-songs]=${encodeURIComponent(singleId)}&mode=all&art%5Burl%5D=f`;
          await this.request(account, singleUrl, { method: 'DELETE' });
        }
      }
    }
  }

  async createPlaylist(
    account: AccountContext<AppleMusicCredentials>,
    params: { name: string; description?: string },
  ): Promise<PlaylistSummary> {
    const data = await this.request<{
      data?: Array<{ id: string; attributes?: { name?: string; description?: { standard?: string } } }>;
    }>(account, '/me/library/playlists', {
      method: 'POST',
      body: JSON.stringify({
        attributes: {
          name: params.name.trim(),
          description: params.description?.trim() || 'Synced by Tunesync',
        },
      }),
    });

    const created = data.data?.[0];
    if (!created?.id) {
      throw new Error('Apple Music 创建歌单失败：接口未返回歌单 ID');
    }
    return {
      id: created.id,
      name: created.attributes?.name ?? params.name.trim(),
      description: created.attributes?.description?.standard,
      trackCount: 0,
      editable: true,
    };
  }
}
