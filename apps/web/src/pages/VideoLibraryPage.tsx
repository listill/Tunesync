import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  BadgeCheck,
  Ban,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Link2,
  ListVideo,
  Music2,
  Play,
  Radio,
  RefreshCw,
  Search,
  Sparkles,
  Video,
} from 'lucide-react';
import {
  isVideoPlatform,
  type CanonicalTrack,
  type PlatformAccountDto,
  type PlaylistSummary,
  type PreferredCreator,
  type SyncRuleDto,
  type VideoContentMode,
  type VideoLibraryItemDto,
  type VideoLibraryListResponseDto,
} from '@tunesync/shared';
import { api } from '../api';
import { formatDuration, PlatformBadge, VersionBadge } from '../components/Badges';
import { PlatformLogo } from '../components/PlatformLogos';
import { TrackOpenLinks } from '../components/TrackOpenLinks';
import { VideoEmbedPlayer, type VideoEmbedTarget } from '../components/VideoEmbedPlayer';
import { VideoCreatorFeedPanel } from '../components/VideoCreatorFeedPanel';
import { VideoChaptersExtractorPanel } from '../components/VideoChaptersExtractorPanel';
import { MusicPurifierPanel } from '../components/MusicPurifierPanel';
import {
  Button,
  Card,
  CardBody,
  EmptyState,
  Input,
  Modal,
  PageHeader,
  SegmentedControl,
  Select,
  Switch,
  cn,
  type SelectOption,
} from '../components/ui';
import { useI18n } from '../lib/i18n';

interface Props {
  accounts: PlatformAccountDto[];
  rules: SyncRuleDto[];
  onNotify: (msg: string, isError?: boolean) => void;
  onRefresh: () => Promise<void>;
  onNavigateAccounts: () => void;
}

type StatusFilter = 'all' | 'linked' | 'unlinked' | 'dead';
type VideoPageSection = 'library' | 'subscriptions' | 'chapters' | 'purifier';

const STORAGE_KEY = 'tunesync:video-library-selection';

const VALID_PAGE_SIZES = [12, 24, 48, 96] as const;
const FRONTEND_PLAYLISTS_TTL_MS = 5 * 60 * 1000;
const FRONTEND_ITEMS_TTL_MS = 3 * 60 * 1000;

const videoPlaylistsCache = new Map<string, { data: PlaylistSummary[]; fetchedAt: number }>();
const videoItemsCache = new Map<
  string,
  { data: VideoLibraryListResponseDto; fetchedAt: number }
>();

function makeItemsCacheKey(accountId: string, playlistId: string): string {
  return `${accountId}:${playlistId}`;
}

function isAbortError(err: unknown): boolean {
  if (typeof DOMException !== 'undefined' && err instanceof DOMException) {
    return err.name === 'AbortError';
  }
  return err instanceof Error && err.name === 'AbortError';
}

interface SavedVideoLibrarySelection {
  accountId?: string;
  playlistId?: string;
  playlistByAccount?: Record<string, string>;
  statusFilter?: StatusFilter;
  pageSize?: number;
}

function buildPageNumbers(current: number, totalPages: number): Array<number | 'ellipsis'> {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  const pages: Array<number | 'ellipsis'> = [1];
  const left = Math.max(2, current - 1);
  const right = Math.min(totalPages - 1, current + 1);
  if (left > 2) pages.push('ellipsis');
  for (let p = left; p <= right; p++) pages.push(p);
  if (right < totalPages - 1) pages.push('ellipsis');
  pages.push(totalPages);
  return pages;
}

const VALID_STATUS_FILTERS: StatusFilter[] = ['all', 'linked', 'unlinked', 'dead'];

function loadSavedSelection(): SavedVideoLibrarySelection {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as SavedVideoLibrarySelection) : {};
  } catch {
    return {};
  }
}

function saveSelection(patch: Partial<SavedVideoLibrarySelection>): void {
  try {
    const prev = loadSavedSelection();
    const next: SavedVideoLibrarySelection = {
      ...prev,
      ...patch,
      playlistByAccount: {
        ...(prev.playlistByAccount ?? {}),
        ...(patch.playlistByAccount ?? {}),
      },
    };
    if (patch.accountId && patch.playlistId) {
      next.playlistByAccount = {
        ...(next.playlistByAccount ?? {}),
        [patch.accountId]: patch.playlistId,
      };
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage errors
  }
}

function getVideoUrl(track: CanonicalTrack): string {
  if (track.externalUrl) return track.externalUrl;
  if (track.platform === 'bilibili') {
    return `https://www.bilibili.com/video/${encodeURIComponent(track.trackId)}`;
  }
  return `https://www.youtube.com/watch?v=${encodeURIComponent(track.trackId)}`;
}

export function VideoLibraryPage({ accounts, rules, onNotify, onRefresh, onNavigateAccounts }: Props) {
  const { t } = useI18n();
  const videoAccounts = useMemo(() => {
    const ruleAccIds = new Set<string>();
    for (const r of rules) {
      ruleAccIds.add(r.targetAccountId);
      ruleAccIds.add(r.sourceAccountId);
      for (const s of r.extraSources ?? []) ruleAccIds.add(s.accountId);
    }
    return accounts
      .filter((a) => isVideoPlatform(a.platform))
      .sort((a, b) => Number(ruleAccIds.has(b.id)) - Number(ruleAccIds.has(a.id)));
  }, [accounts, rules]);

  const [selectedAccountId, setSelectedAccountId] = useState<string>(() => {
    const saved = loadSavedSelection();
    return saved.accountId ?? '';
  });
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>(() => {
    const saved = loadSavedSelection();
    return saved.accountId ? (videoPlaylistsCache.get(saved.accountId)?.data ?? []) : [];
  });
  const [loadingPlaylists, setLoadingPlaylists] = useState(false);
  const [selectedPlaylistId, setSelectedPlaylistId] = useState<string>(() => {
    const saved = loadSavedSelection();
    if (saved.accountId && saved.playlistByAccount?.[saved.accountId]) {
      return saved.playlistByAccount[saved.accountId]!;
    }
    return saved.playlistId ?? '';
  });

  const [libraryData, setLibraryData] = useState<VideoLibraryListResponseDto | null>(() => {
    const saved = loadSavedSelection();
    const accId = saved.accountId ?? '';
    const plId = (accId && saved.playlistByAccount?.[accId]) || saved.playlistId || '';
    return accId && plId ? (videoItemsCache.get(makeItemsCacheKey(accId, plId))?.data ?? null) : null;
  });
  const [loadingItems, setLoadingItems] = useState<boolean>(() => {
    const saved = loadSavedSelection();
    const accId = saved.accountId ?? '';
    const plId = (accId && saved.playlistByAccount?.[accId]) || saved.playlistId || '';
    return Boolean(accId && plId && !videoItemsCache.has(makeItemsCacheKey(accId, plId)));
  });
  const [itemsErrorKey, setItemsErrorKey] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(() => {
    const saved = loadSavedSelection().statusFilter;
    return saved && VALID_STATUS_FILTERS.includes(saved) ? saved : 'all';
  });
  const [searchText, setSearchText] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState<number>(() => {
    const saved = loadSavedSelection().pageSize;
    return saved && (VALID_PAGE_SIZES as readonly number[]).includes(saved) ? saved : 24;
  });
  const [jumpPageInput, setJumpPageInput] = useState('');

  // Replace video modal state
  const [replacingItem, setReplacingItem] = useState<VideoLibraryItemDto | null>(null);
  const [replaceQuery, setReplaceQuery] = useState('');
  const [replaceContentMode, setReplaceContentMode] = useState<VideoContentMode>('STUDIO_AUDIO');
  const [replaceSelectedPreset, setReplaceSelectedPreset] = useState<PreferredCreator | null>(null);
  const [replaceRemoveOld, setReplaceRemoveOld] = useState(true);
  const [searchingCandidates, setSearchingCandidates] = useState(false);
  const [candidates, setCandidates] = useState<CanonicalTrack[]>([]);
  const [committingTrackId, setCommittingTrackId] = useState<string | null>(null);
  const [blockingCreator, setBlockingCreator] = useState(false);
  const [presetsByPlatform, setPresetsByPlatform] = useState<{
    bilibili: PreferredCreator[];
    youtube: PreferredCreator[];
  }>({ bilibili: [], youtube: [] });
  const [activeSection, setActiveSection] = useState<VideoPageSection>('library');
  const [chaptersInitialUrl, setChaptersInitialUrl] = useState<string | undefined>(undefined);
  const [previewItem, setPreviewItem] = useState<VideoLibraryItemDto | null>(null);
  const [replaceEmbedTarget, setReplaceEmbedTarget] = useState<VideoEmbedTarget | null>(null);

  // Load curated official creator presets once
  useEffect(() => {
    api
      .getVideoCreatorsLibrary()
      .then((res) => {
        if (res.presets) setPresetsByPlatform(res.presets);
      })
      .catch(() => {
        // non-fatal
      });
  }, []);

  const playlistsRef = useRef<PlaylistSummary[]>(playlists);
  playlistsRef.current = playlists;
  const playlistsAbortRef = useRef<AbortController | null>(null);
  const itemsAbortRef = useRef<AbortController | null>(null);
  const playlistsSeqRef = useRef(0);
  const itemsSeqRef = useRef(0);

  const getPreferredPlaylistIdForAccount = useCallback(
    (accId: string): string => {
      const savedForAcc = loadSavedSelection().playlistByAccount?.[accId];
      if (savedForAcc) return savedForAcc;
      for (const r of rules) {
        if (r.targetAccountId === accId && r.targetPlaylistId) return r.targetPlaylistId;
      }
      for (const r of rules) {
        if (r.sourceAccountId === accId && r.sourcePlaylistId) return r.sourcePlaylistId;
        for (const s of r.extraSources ?? []) {
          if (s.accountId === accId && s.playlistId) return s.playlistId;
        }
      }
      return videoPlaylistsCache.get(accId)?.data[0]?.id ?? '';
    },
    [rules],
  );

  // Ensure a valid video account is selected once accounts have loaded
  // (never wipe saved localStorage selection while accounts are still empty during initial fetch!)
  useEffect(() => {
    if (videoAccounts.length === 0) {
      if (accounts.length > 0) {
        setSelectedAccountId('');
        setPlaylists([]);
        setSelectedPlaylistId('');
        setLibraryData(null);
        setLoadingItems(false);
      }
      return;
    }
    const exists = videoAccounts.some((a) => a.id === selectedAccountId);
    if (!exists) {
      const savedAccId = loadSavedSelection().accountId;
      const restored =
        savedAccId && videoAccounts.some((a) => a.id === savedAccId)
          ? savedAccId
          : videoAccounts[0]!.id;
      const restoredPlId = getPreferredPlaylistIdForAccount(restored);
      const cachedPl = videoPlaylistsCache.get(restored)?.data ?? [];
      const cachedItems = restoredPlId
        ? (videoItemsCache.get(makeItemsCacheKey(restored, restoredPlId))?.data ?? null)
        : null;
      setSelectedAccountId(restored);
      setPlaylists(cachedPl);
      setSelectedPlaylistId(restoredPlId);
      setLibraryData(cachedItems);
      setLoadingItems(Boolean(restoredPlId) && !cachedItems);
    }
  }, [accounts.length, videoAccounts, selectedAccountId, getPreferredPlaylistIdForAccount]);

  const activeAccount = useMemo(
    () => videoAccounts.find((a) => a.id === selectedAccountId) ?? null,
    [videoAccounts, selectedAccountId],
  );

  const rulePlaylistIdsForAccount = useMemo(() => {
    const ids = new Set<string>();
    if (!selectedAccountId) return ids;
    for (const r of rules) {
      if (r.targetAccountId === selectedAccountId) ids.add(r.targetPlaylistId);
      if (r.sourceAccountId === selectedAccountId) ids.add(r.sourcePlaylistId);
      for (const s of r.extraSources ?? []) {
        if (s.accountId === selectedAccountId) ids.add(s.playlistId);
      }
    }
    return ids;
  }, [rules, selectedAccountId]);

  const rulePlaylistIdsRef = useRef<Set<string>>(rulePlaylistIdsForAccount);
  rulePlaylistIdsRef.current = rulePlaylistIdsForAccount;

  const sortedPlaylists = useMemo(() => {
    if (rulePlaylistIdsForAccount.size === 0) return playlists;
    return [...playlists].sort(
      (a, b) =>
        Number(rulePlaylistIdsForAccount.has(b.id)) - Number(rulePlaylistIdsForAccount.has(a.id)),
    );
  }, [playlists, rulePlaylistIdsForAccount]);

  const isSelectedAccountReady =
    Boolean(selectedAccountId) && videoAccounts.some((a) => a.id === selectedAccountId);

  const loadPlaylists = useCallback(
    async (accId: string, options?: { forceRefresh?: boolean }) => {
      if (!accId) return;
      const forceRefresh = options?.forceRefresh === true;
      const cached = videoPlaylistsCache.get(accId);
      const isFresh =
        !forceRefresh &&
        cached !== undefined &&
        Date.now() - cached.fetchedAt < FRONTEND_PLAYLISTS_TTL_MS;

      const applyPlaylistList = (list: PlaylistSummary[]) => {
        setPlaylists(list);
        const saved = loadSavedSelection();
        const savedForAcc = saved.playlistByAccount?.[accId];
        const ruleIds = rulePlaylistIdsRef.current;
        const preferredFirst =
          (savedForAcc && list.some((p) => p.id === savedForAcc) ? savedForAcc : null) ??
          list.find((p) => ruleIds.has(p.id))?.id ??
          list[0]?.id ??
          '';
        setSelectedPlaylistId((prev) => {
          if (prev && list.some((p) => p.id === prev)) return prev;
          return preferredFirst;
        });
      };

      if (isFresh) {
        playlistsAbortRef.current?.abort();
        setLoadingPlaylists(false);
        applyPlaylistList(cached.data);
        return;
      }

      if (cached) {
        applyPlaylistList(cached.data);
      }

      playlistsAbortRef.current?.abort();
      const controller = new AbortController();
      playlistsAbortRef.current = controller;
      const seq = ++playlistsSeqRef.current;

      if (!cached || forceRefresh) {
        setLoadingPlaylists(true);
      }
      try {
        const list = await api.getPlaylists(accId, { signal: controller.signal });
        if (playlistsSeqRef.current !== seq || controller.signal.aborted) return;
        videoPlaylistsCache.set(accId, { data: list, fetchedAt: Date.now() });
        applyPlaylistList(list);
      } catch (err) {
        if (isAbortError(err) || playlistsSeqRef.current !== seq) return;
        if (!cached) {
          setPlaylists([]);
          setLoadingItems(false);
        }
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        if (playlistsSeqRef.current === seq) {
          setLoadingPlaylists(false);
        }
      }
    },
    [onNotify],
  );

  // Load playlists / favorite folders for selected account
  useEffect(() => {
    if (!isSelectedAccountReady) return;
    void loadPlaylists(selectedAccountId);
    return () => {
      playlistsAbortRef.current?.abort();
    };
  }, [selectedAccountId, isSelectedAccountReady, loadPlaylists]);

  const loadVideoItems = useCallback(
    async (accId: string, plId: string, options?: { forceRefresh?: boolean }) => {
      if (!accId || !plId) return;
      const forceRefresh = options?.forceRefresh === true;
      const cacheKey = makeItemsCacheKey(accId, plId);
      const cached = videoItemsCache.get(cacheKey);
      const isFresh =
        !forceRefresh &&
        cached !== undefined &&
        Date.now() - cached.fetchedAt < FRONTEND_ITEMS_TTL_MS;

      saveSelection({ accountId: accId, playlistId: plId });

      const syncPlaylistTrackCount = (total: number) => {
        setPlaylists((prev) =>
          prev.map((p) => (p.id === plId && p.trackCount !== total ? { ...p, trackCount: total } : p)),
        );
        const cachedPl = videoPlaylistsCache.get(accId);
        if (cachedPl) {
          videoPlaylistsCache.set(accId, {
            ...cachedPl,
            data: cachedPl.data.map((p) =>
              p.id === plId && p.trackCount !== total ? { ...p, trackCount: total } : p,
            ),
          });
        }
      };

      if (isFresh) {
        itemsAbortRef.current?.abort();
        setItemsErrorKey(null);
        setLibraryData(cached.data);
        setLoadingItems(false);
        syncPlaylistTrackCount(cached.data.total);
        return;
      }

      setItemsErrorKey(null);
      if (cached) {
        setLibraryData(cached.data);
      } else {
        setLibraryData(null);
      }

      itemsAbortRef.current?.abort();
      const controller = new AbortController();
      itemsAbortRef.current = controller;
      const seq = ++itemsSeqRef.current;

      setLoadingItems(true);
      try {
        const plName = playlistsRef.current.find((p) => p.id === plId)?.name;
        const data = await api.getVideoLibraryItems(
          {
            accountId: accId,
            playlistId: plId,
            playlistName: plName,
            refresh: forceRefresh,
          },
          { signal: controller.signal },
        );
        if (itemsSeqRef.current !== seq || controller.signal.aborted) return;
        videoItemsCache.set(cacheKey, { data, fetchedAt: Date.now() });
        setItemsErrorKey(null);
        setLibraryData(data);
        syncPlaylistTrackCount(data.total);

        // If server served an instant SQLite snapshot while revalidating in background,
        // quietly pull the refreshed snapshot once after a short delay with zero loading spinner.
        if (data.refreshing && !forceRefresh) {
          window.setTimeout(() => {
            if (itemsSeqRef.current !== seq || controller.signal.aborted) return;
            void api
              .getVideoLibraryItems(
                { accountId: accId, playlistId: plId, playlistName: plName, refresh: false },
                { signal: controller.signal },
              )
              .then((fresh) => {
                if (itemsSeqRef.current !== seq || controller.signal.aborted) return;
                if (!fresh.refreshing || fresh.total !== data.total) {
                  videoItemsCache.set(cacheKey, { data: fresh, fetchedAt: Date.now() });
                  setLibraryData(fresh);
                  syncPlaylistTrackCount(fresh.total);
                }
              })
              .catch(() => {
                // Silent background update
              });
          }, 4000);
        }
      } catch (err) {
        if (isAbortError(err) || itemsSeqRef.current !== seq) return;
        setItemsErrorKey(cacheKey);
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        if (itemsSeqRef.current === seq) {
          setLoadingItems(false);
        }
      }
    },
    [onNotify],
  );

  useEffect(() => {
    if (!isSelectedAccountReady || !selectedPlaylistId) {
      itemsAbortRef.current?.abort();
      setLibraryData(null);
      setLoadingItems(false);
      return;
    }
    void loadVideoItems(selectedAccountId, selectedPlaylistId);
    return () => {
      itemsAbortRef.current?.abort();
    };
  }, [isSelectedAccountReady, selectedAccountId, selectedPlaylistId, loadVideoItems]);

  const activeLibraryData =
    libraryData &&
    libraryData.accountId === selectedAccountId &&
    libraryData.playlistId === selectedPlaylistId
      ? libraryData
      : null;

  const filteredItems = useMemo(() => {
    const all = activeLibraryData?.items ?? [];
    const q = searchText.trim().toLowerCase();
    return all.filter((item) => {
      if (statusFilter === 'linked' && item.linkedTracks.length === 0) return false;
      if (statusFilter === 'unlinked' && item.linkedTracks.length > 0) return false;
      if (statusFilter === 'dead' && item.video.availability !== 'UNAVAILABLE') return false;
      if (!q) return true;
      const hay = [
        item.video.title,
        item.video.channelName ?? '',
        ...item.video.artists,
        item.video.trackId,
        ...item.linkedTracks.flatMap((lt) => [lt.title, ...lt.artists, lt.album ?? '']),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [activeLibraryData, statusFilter, searchText]);

  const totalFiltered = filteredItems.length;
  const totalPages = Math.max(1, Math.ceil(totalFiltered / pageSize));
  const safePage = Math.min(page, totalPages);

  useEffect(() => {
    setPage(1);
    setJumpPageInput('');
  }, [selectedAccountId, selectedPlaylistId, statusFilter, searchText, pageSize]);

  const pagedItems = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return filteredItems.slice(start, start + pageSize);
  }, [filteredItems, safePage, pageSize]);

  const goToPage = useCallback(
    (nextPage: number) => {
      const clamped = Math.max(1, Math.min(totalPages, nextPage));
      setPage(clamped);
      setJumpPageInput('');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    },
    [totalPages],
  );

  const handleJumpPageSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = Number.parseInt(jumpPageInput.trim(), 10);
    if (!Number.isFinite(parsed)) return;
    goToPage(parsed);
  };

  const runCandidateSearch = useCallback(
    async (
      query: string,
      mode: VideoContentMode,
      preset: PreferredCreator | null,
      accId: string,
    ) => {
      const trimmed = query.trim();
      if (!trimmed || !accId) return;
      setSearchingCandidates(true);
      try {
        const res = await api.searchVideoLibraryCandidates({
          accountId: accId,
          query: trimmed,
          contentMode: mode,
          preferredCreator: preset ?? undefined,
          preferOfficialLabels: true,
          preferSinglePart: true,
          limit: 12,
        });
        setCandidates(res);
      } catch (err) {
        setCandidates([]);
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        setSearchingCandidates(false);
      }
    },
    [onNotify],
  );

  const openReplaceModal = (item: VideoLibraryItemDto) => {
    const initialQuery = item.suggestedSearchQuery || item.video.title;
    setReplacingItem(item);
    setReplaceEmbedTarget(null);
    setReplaceQuery(initialQuery);
    setReplaceContentMode('STUDIO_AUDIO');
    setReplaceSelectedPreset(null);
    setReplaceRemoveOld(true);
    setCandidates([]);
    if (initialQuery.trim() && selectedAccountId) {
      void runCandidateSearch(initialQuery, 'STUDIO_AUDIO', null, selectedAccountId);
    }
  };

  const targetRulesForActiveAccount = useMemo(
    () =>
      rules.filter(
        (r) =>
          r.targetAccountId === selectedAccountId &&
          (!selectedPlaylistId || r.targetPlaylistId === selectedPlaylistId),
      ),
    [rules, selectedAccountId, selectedPlaylistId],
  );

  const isCreatorAlreadyBlocked = useCallback(
    (creatorId?: string, creatorName?: string) => {
      const targetRules =
        targetRulesForActiveAccount.length > 0
          ? targetRulesForActiveAccount
          : rules.filter((r) => r.targetAccountId === selectedAccountId);
      if (targetRules.length === 0) return false;
      const normId = creatorId?.trim().toLowerCase();
      const normName = creatorName?.trim().toLowerCase();
      return targetRules.every((r) =>
        (r.videoOptions?.blockedCreators ?? []).some(
          (b) =>
            (normId && b.id && b.id.trim().toLowerCase() === normId) ||
            (normName && b.name.trim().toLowerCase() === normName),
        ),
      );
    },
    [rules, selectedAccountId, targetRulesForActiveAccount],
  );

  const handleBlockCreatorFromReplaceModal = async (video: CanonicalTrack) => {
    if (!activeAccount || !isVideoPlatform(activeAccount.platform)) return;
    const creatorName = (video.channelName || video.artists[0] || '').trim();
    if (!creatorName) return;
    const targetRules =
      targetRulesForActiveAccount.length > 0
        ? targetRulesForActiveAccount
        : rules.filter((r) => r.targetAccountId === selectedAccountId);
    if (targetRules.length === 0) return;

    setBlockingCreator(true);
    try {
      const creatorEntry: PreferredCreator = {
        ...(video.channelId ? { id: video.channelId } : {}),
        name: creatorName,
        platform: activeAccount.platform,
        isOfficial: video.isOfficialChannel,
      };
      let updatedCount = 0;
      for (const r of targetRules) {
        const curOpts = r.videoOptions ?? {
          contentMode: 'STUDIO_AUDIO' as const,
          preferOfficialLabels: true,
          preferredCreators: [],
          blockedCreators: [],
          strictCreatorsOnly: false,
          preferSinglePart: true,
        };
        const existingBlocked = curOpts.blockedCreators ?? [];
        const dup = existingBlocked.some(
          (b) =>
            (creatorEntry.id && b.id && b.id === creatorEntry.id) ||
            b.name.trim().toLowerCase() === creatorName.toLowerCase(),
        );
        if (dup) continue;
        const nextPreferred = (curOpts.preferredCreators ?? []).filter(
          (p) =>
            !(
              (creatorEntry.id && p.id && p.id === creatorEntry.id) ||
              p.name.trim().toLowerCase() === creatorName.toLowerCase()
            ),
        );
        await api.updateRule(r.id, {
          videoOptions: {
            ...curOpts,
            preferredCreators: nextPreferred,
            strictCreatorsOnly: nextPreferred.length === 0 ? false : curOpts.strictCreatorsOnly,
            blockedCreators: [...existingBlocked, creatorEntry],
          },
        });
        updatedCount += 1;
      }
      await onRefresh();
      if (selectedAccountId && replaceQuery.trim()) {
        await runCandidateSearch(
          replaceQuery,
          replaceContentMode,
          replaceSelectedPreset,
          selectedAccountId,
        );
      }
      if (updatedCount > 0) {
        onNotify(
          t('videoLibrary.blockCreatorSuccess', { name: creatorName, count: updatedCount }),
        );
      } else {
        onNotify(t('videoLibrary.blockCreatorAlready'));
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBlockingCreator(false);
    }
  };

  const handleCommitReplace = async (candidate: CanonicalTrack) => {
    if (!replacingItem || !selectedAccountId || !selectedPlaylistId) return;
    setCommittingTrackId(candidate.trackId);
    try {
      const res = await api.replaceVideoLibraryItem({
        accountId: selectedAccountId,
        playlistId: selectedPlaylistId,
        oldTrackId: replacingItem.video.trackId,
        newTrack: candidate,
        removeOld: replaceRemoveOld,
      });
      await loadVideoItems(selectedAccountId, selectedPlaylistId, { forceRefresh: true });
      setReplacingItem(null);
      onNotify(
        t('videoLibrary.replacedSuccess', {
          title: res.newTrack.title,
          mappings: res.updatedMappingsCount,
        }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCommittingTrackId(null);
    }
  };

  const playlistOptions: SelectOption[] = sortedPlaylists.map((pl) => {
    const inRule = rulePlaylistIdsForAccount.has(pl.id);
    const countPart = typeof pl.trackCount === 'number' ? String(pl.trackCount) : undefined;
    const badge = inRule
      ? countPart
        ? `${t('videoLibrary.inRuleBadge')} · ${countPart}`
        : t('videoLibrary.inRuleBadge')
      : countPart;
    return {
      value: pl.id,
      label: pl.name,
      badge,
    };
  });

  const activePlatformPresets =
    activeAccount?.platform === 'bilibili'
      ? presetsByPlatform.bilibili
      : activeAccount?.platform === 'youtube'
        ? presetsByPlatform.youtube
        : [];

  return (
    <div className="space-y-5">
      <PageHeader
        title={t('videoLibrary.pageTitle')}
        description={t('videoLibrary.pageDesc')}
        actions={
          <SegmentedControl<VideoPageSection>
            value={activeSection}
            onChange={setActiveSection}
            options={[
              {
                value: 'library',
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <Video className="size-3.5" aria-hidden="true" />
                    {t('videoLibrary.tabLibrary')}
                  </span>
                ),
              },
              {
                value: 'subscriptions',
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <Radio className="size-3.5" aria-hidden="true" />
                    {t('videoLibrary.tabSubscriptions')}
                  </span>
                ),
              },
              {
                value: 'chapters',
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <ListVideo className="size-3.5" aria-hidden="true" />
                    {t('videoLibrary.tabChapters')}
                  </span>
                ),
              },
              {
                value: 'purifier',
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    <Sparkles className="size-3.5" aria-hidden="true" />
                    {t('videoLibrary.tabPurifier')}
                  </span>
                ),
              },
            ]}
          />
        }
      />

      {activeSection === 'subscriptions' ? (
        <VideoCreatorFeedPanel
          accounts={accounts}
          onNotify={onNotify}
          onRefreshGlobal={onRefresh}
        />
      ) : activeSection === 'chapters' ? (
        <VideoChaptersExtractorPanel
          accounts={accounts}
          initialUrl={chaptersInitialUrl}
          onClearInitialUrl={() => setChaptersInitialUrl(undefined)}
          onNotify={onNotify}
        />
      ) : activeSection === 'purifier' ? (
        <MusicPurifierPanel
          accounts={accounts}
          onNotify={onNotify}
          onRefreshGlobal={onRefresh}
          onNavigateAccounts={onNavigateAccounts}
        />
      ) : videoAccounts.length === 0 ? (
        <Card>
          <CardBody>
            <EmptyState
              icon={<Video className="size-5" />}
              title={t('videoLibrary.noAccountTitle')}
              description={t('videoLibrary.noAccountDesc')}
              action={
                <Button variant="primary" size="sm" onClick={onNavigateAccounts}>
                  {t('videoLibrary.goConnectAccount')}
                </Button>
              }
            />
          </CardBody>
        </Card>
      ) : (
        <div className="space-y-5 animate-ts-page">
      {/* Filter & Folder Toolbar */}
      <Card>
        <CardBody className="space-y-3.5">
          <div className="flex flex-wrap items-center gap-2.5">
            {/* Exposed Video Account Switcher */}
            <div
              role="tablist"
              aria-label={t('videoLibrary.selectAccount')}
              className="inline-flex flex-wrap items-center gap-1 p-0.5 rounded-lg bg-slate-100/90 dark:bg-zinc-800/80 border border-slate-200/80 dark:border-zinc-700/70 shrink-0"
            >
              {videoAccounts.map((acc) => {
                const active = acc.id === selectedAccountId;
                return (
                  <button
                    key={acc.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => {
                      if (acc.id === selectedAccountId) return;
                      const nextPlId = getPreferredPlaylistIdForAccount(acc.id);
                      const cachedPl = videoPlaylistsCache.get(acc.id)?.data ?? [];
                      const cachedItems = nextPlId
                        ? (videoItemsCache.get(makeItemsCacheKey(acc.id, nextPlId))?.data ?? null)
                        : null;
                      playlistsAbortRef.current?.abort();
                      itemsAbortRef.current?.abort();
                      saveSelection({
                        accountId: acc.id,
                        ...(nextPlId ? { playlistId: nextPlId } : {}),
                      });
                      setSelectedAccountId(acc.id);
                      setPlaylists(cachedPl);
                      setLoadingPlaylists(cachedPl.length === 0);
                      setSelectedPlaylistId(nextPlId);
                      setItemsErrorKey(null);
                      setLibraryData(cachedItems);
                      setLoadingItems(!cachedItems);
                    }}
                    className={cn(
                      'inline-flex items-center gap-1.5 h-[28px] px-2.5 rounded-md text-[13px] font-medium transition-all cursor-pointer select-none',
                      active
                        ? 'bg-white dark:bg-zinc-900 text-slate-900 dark:text-zinc-50 shadow-xs ring-1 ring-slate-200/80 dark:ring-zinc-700'
                        : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200',
                    )}
                  >
                    <PlatformLogo platform={acc.platform} className="size-4 shrink-0" />
                    <span className="truncate max-w-[140px]">{acc.displayName}</span>
                  </button>
                );
              })}
            </div>

            <div className="min-w-[210px] flex-1 sm:max-w-[300px]">
              <Select
                value={selectedPlaylistId}
                onChange={(e) => {
                  const nextPlId = e.target.value;
                  if (nextPlId === selectedPlaylistId) return;
                  const cachedItems =
                    selectedAccountId && nextPlId
                      ? (videoItemsCache.get(makeItemsCacheKey(selectedAccountId, nextPlId))
                          ?.data ?? null)
                      : null;
                  itemsAbortRef.current?.abort();
                  setSelectedPlaylistId(nextPlId);
                  setItemsErrorKey(null);
                  setLibraryData(cachedItems);
                  setLoadingItems(Boolean(nextPlId) && !cachedItems);
                }}
                disabled={loadingPlaylists || playlists.length === 0}
                options={
                  playlists.length > 0
                    ? playlistOptions
                    : [
                        {
                          value: '',
                          label: loadingPlaylists
                            ? t('videoLibrary.loadingPlaylists')
                            : t('videoLibrary.noPlaylists'),
                        },
                      ]
                }
                aria-label={t('videoLibrary.selectPlaylist')}
              />
            </div>

            <div className="min-w-[180px] flex-1">
              <div className="relative">
                <Search
                  className="size-3.5 text-slate-400 dark:text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <Input
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder={t('videoLibrary.searchPlaceholder')}
                  className="pl-8"
                />
              </div>
            </div>

            <div className="shrink-0 flex justify-end">
              <Button
                variant="secondary"
                size="sm"
                className="h-[34px]"
                loading={loadingItems}
                disabled={!selectedAccountId || !selectedPlaylistId}
                onClick={() => {
                  void loadPlaylists(selectedAccountId, { forceRefresh: true });
                  void loadVideoItems(selectedAccountId, selectedPlaylistId, {
                    forceRefresh: true,
                  });
                }}
                title={t('common.refresh')}
              >
                {!loadingItems && <RefreshCw className="size-3.5" />}
                <span className="sm:hidden">{t('common.refresh')}</span>
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1 border-t border-slate-100 dark:border-zinc-800/80">
            <SegmentedControl
              value={statusFilter}
              onChange={(next) => {
                setStatusFilter(next);
                saveSelection({ statusFilter: next });
              }}
              options={[
                { value: 'all', label: t('videoLibrary.filterAll') },
                { value: 'linked', label: t('videoLibrary.filterLinked') },
                { value: 'unlinked', label: t('videoLibrary.filterUnlinked') },
                { value: 'dead', label: t('videoLibrary.filterDead') },
              ]}
            />

            {activeLibraryData && (
              <div className="flex items-center gap-4 text-xs text-slate-500 dark:text-zinc-400 tabular-nums">
                <span>
                  {t('videoLibrary.statTotal', { count: activeLibraryData.total })}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="size-1.5 rounded-full bg-emerald-500" aria-hidden="true" />
                  {t('videoLibrary.statLinked', { count: activeLibraryData.linkedCount })}
                </span>
                {activeLibraryData.deadCount > 0 && (
                  <span className="inline-flex items-center gap-1.5 text-rose-600 dark:text-rose-400 font-medium">
                    <span className="size-1.5 rounded-full bg-rose-500" aria-hidden="true" />
                    {t('videoLibrary.statDead', { count: activeLibraryData.deadCount })}
                  </span>
                )}
              </div>
            )}
          </div>
        </CardBody>
      </Card>

      {/* Video Cards Grid */}
      {!activeLibraryData &&
      (loadingItems ||
        loadingPlaylists ||
        (Boolean(selectedPlaylistId) &&
          itemsErrorKey !== makeItemsCacheKey(selectedAccountId, selectedPlaylistId))) ? (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {Array.from({ length: 6 }).map((_, idx) => (
            <div
              key={idx}
              className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden animate-pulse"
            >
              <div className="aspect-video bg-slate-100 dark:bg-zinc-800" />
              <div className="p-3.5 space-y-2.5">
                <div className="h-4 bg-slate-100 dark:bg-zinc-800 rounded w-4/5" />
                <div className="h-3 bg-slate-100 dark:bg-zinc-800 rounded w-1/2" />
              </div>
            </div>
          ))}
        </div>
      ) : filteredItems.length === 0 ? (
        <Card>
          <CardBody>
            <EmptyState
              icon={<Video className="size-5" />}
              title={t('videoLibrary.emptyTitle')}
              description={t('videoLibrary.emptyDesc')}
            />
          </CardBody>
        </Card>
      ) : (
        <div
          key={`${selectedAccountId}-${selectedPlaylistId}-${safePage}`}
          className="space-y-5 animate-ts-page"
        >
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {pagedItems.map((item) => {
            const { video, linkedTracks } = item;
            const isDead = video.availability === 'UNAVAILABLE';
            const watchUrl = getVideoUrl(video);
            const creatorName = video.channelName || video.artists[0] || '';

            return (
              <div
                key={video.trackId}
                className={cn(
                  'rounded-xl border bg-white dark:bg-zinc-900 overflow-hidden flex flex-col',
                  isDead
                    ? 'border-rose-300/90 dark:border-rose-900/70'
                    : 'border-slate-200/90 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700',
                )}
              >
                {/* 16:9 Thumbnail: click opens Official Embed Preview Modal */}
                <button
                  type="button"
                  onClick={() => setPreviewItem(item)}
                  aria-label={`${t('videoLibrary.embedPlay')}: ${video.title}`}
                  className="group relative aspect-video w-full bg-slate-100 dark:bg-zinc-950 overflow-hidden block shrink-0 text-left cursor-pointer"
                >
                  {video.coverUrl ? (
                    <img
                      src={video.coverUrl}
                      alt={video.title}
                      referrerPolicy="no-referrer"
                      loading="lazy"
                      className={cn(
                        'w-full h-full object-cover transition-transform duration-300 group-hover:scale-[1.03]',
                        isDead && 'grayscale opacity-50',
                      )}
                    />
                  ) : (
                    <div className="w-full h-full grid place-items-center text-slate-400 dark:text-zinc-600">
                      <Video className="size-8" />
                    </div>
                  )}

                  {/* Subtle hover play overlay */}
                  <div className="absolute inset-0 bg-black/0 group-hover:bg-black/25 transition-colors duration-200 grid place-items-center">
                    <span className="size-10 rounded-full bg-black/65 text-white grid place-items-center opacity-0 scale-90 group-hover:opacity-100 group-hover:scale-100 transition-[opacity,transform] duration-200 ease-out">
                      <Play className="size-4 fill-current ml-0.5" />
                    </span>
                  </div>

                  {/* Top-left status badge */}
                  <div className="absolute top-2 left-2 flex items-center gap-1.5">
                    {isDead && (
                      <span className="inline-flex items-center gap-1 rounded-md bg-rose-600/95 text-white px-2 py-0.5 text-[11px] font-medium shadow-xs">
                        <AlertTriangle className="size-3" />
                        {t('videoLibrary.deadBadge')}
                      </span>
                    )}
                    {video.videoPartsCount && video.videoPartsCount > 1 && (
                      <span className="rounded-md bg-black/65 text-white px-1.5 py-0.5 text-[10.5px] font-mono tabular-nums">
                        {video.videoPartsCount}P
                      </span>
                    )}
                  </div>

                  {/* Bottom-right duration */}
                  {video.durationMs ? (
                    <span className="absolute bottom-2 right-2 rounded bg-black/75 text-white px-1.5 py-0.5 text-[11px] font-mono tabular-nums">
                      {formatDuration(video.durationMs)}
                    </span>
                  ) : null}
                </button>

                {/* Video Meta & Actions */}
                <div className="p-3.5 space-y-2.5 shrink-0 flex flex-col">
                  <div className="space-y-1.5">
                    <a
                      href={watchUrl}
                      target="_blank"
                      rel="noreferrer"
                      className={cn(
                        'block text-[13.5px] font-semibold leading-5 h-10 line-clamp-2 hover:text-blue-600 dark:hover:text-blue-400 transition-colors',
                        isDead
                          ? 'text-slate-400 dark:text-zinc-500 line-through'
                          : 'text-slate-900 dark:text-zinc-100',
                      )}
                      title={video.title}
                    >
                      {video.title}
                    </a>

                    <div className="flex items-center justify-between gap-2 h-5 text-xs text-slate-500 dark:text-zinc-400">
                      <span className="inline-flex items-center gap-1 min-w-0 truncate">
                        {video.isOfficialChannel && (
                          <BadgeCheck
                            className="size-3.5 text-sky-500 shrink-0"
                            aria-hidden="true"
                          />
                        )}
                        <span className="truncate">{creatorName}</span>
                      </span>
                      <span className="font-mono text-[10.5px] text-slate-400 dark:text-zinc-500 shrink-0">
                        {video.trackId}
                      </span>
                    </div>
                  </div>

                  {/* Quick Embed Preview + Replace + Optional Extract Chapters */}
                  <div className="flex items-center gap-1.5 pt-0.5">
                    <Button
                      variant="secondary"
                      size="xs"
                      className="flex-1 h-8 px-2"
                      onClick={() => setPreviewItem(item)}
                    >
                      <Play className="size-3.5 shrink-0" />
                      <span className="truncate">{t('videoLibrary.embedPlay')}</span>
                    </Button>
                    <Button
                      variant={isDead ? 'primary' : 'secondary'}
                      size="xs"
                      className="h-8 px-2.5"
                      onClick={() => openReplaceModal(item)}
                    >
                      <ArrowRightLeft className="size-3.5" />
                      {isDead ? t('videoLibrary.rescueVideo') : t('videoLibrary.replaceVideo')}
                    </Button>
                    {((video.videoPartsCount && video.videoPartsCount > 1) ||
                      (video.durationMs && video.durationMs >= 8 * 60_000)) && (
                      <Button
                        variant="ghost"
                        size="xs"
                        iconOnly
                        className="h-8 w-8"
                        title={t('videoLibrary.extractChaptersQuick')}
                        aria-label={t('videoLibrary.extractChaptersQuick')}
                        onClick={() => {
                          setChaptersInitialUrl(watchUrl);
                          setActiveSection('chapters');
                        }}
                      >
                        <ListVideo className="size-3.5" />
                      </Button>
                    )}
                    <a
                      href={watchUrl}
                      target="_blank"
                      rel="noreferrer"
                      title={t('videoLibrary.watchVideo')}
                      aria-label={t('videoLibrary.watchVideo')}
                      className="size-8 rounded-lg inline-flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-slate-100 dark:text-zinc-500 dark:hover:text-zinc-200 dark:hover:bg-zinc-800 shrink-0"
                    >
                      <ExternalLink className="size-3.5" />
                    </a>
                  </div>
                </div>

                {/* Linked Music App Tracks Footer */}
                <div className="flex-1 border-t border-slate-100 dark:border-zinc-800/90 bg-slate-50/70 dark:bg-zinc-950/60 px-3.5 py-2.5 space-y-2">
                  <div className="flex items-center justify-between gap-2 text-[11px] text-slate-400 dark:text-zinc-500">
                    <span className="inline-flex items-center gap-1 font-medium">
                      <Link2 className="size-3" />
                      {t('videoLibrary.linkedMusicHeading')}
                    </span>
                    {linkedTracks.length > 0 && (
                      <span className="font-mono tabular-nums">{linkedTracks.length}</span>
                    )}
                  </div>

                  {linkedTracks.length === 0 ? (
                    <div className="text-[11.5px] text-slate-400 dark:text-zinc-500 py-0.5">
                      {t('videoLibrary.noLinkedMusic')}
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {linkedTracks.map((lt) => (
                        <div
                          key={`${lt.platform}:${lt.trackId}`}
                          className="flex items-center justify-between gap-2 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200/70 dark:border-zinc-800 px-2.5 py-1.5"
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <PlatformLogo platform={lt.platform} className="size-4 shrink-0" />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span
                                  className="text-xs font-medium text-slate-800 dark:text-zinc-200 truncate"
                                  title={lt.title}
                                >
                                  {lt.title}
                                </span>
                                {lt.versionType && lt.versionType !== 'UNKNOWN' && (
                                  <VersionBadge version={lt.versionType} />
                                )}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                                {lt.artists.join(' / ')}
                                {lt.album ? ` · ${lt.album}` : ''}
                              </div>
                            </div>
                          </div>

                          <TrackOpenLinks
                            compact
                            track={{
                              platform: lt.platform,
                              trackId: lt.trackId,
                              title: lt.title,
                              artists: lt.artists,
                              album: lt.album,
                              externalUrl: lt.externalUrl,
                            }}
                          />
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            );
          })}
          </div>

          {/* Pagination Bar with page-size selector and quick jump */}
          <div className="rounded-xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3 flex-wrap text-xs text-slate-500 dark:text-zinc-400">
              <span className="font-mono tabular-nums">
                {t('history.of', {
                  start: (safePage - 1) * pageSize + 1,
                  end: Math.min(safePage * pageSize, totalFiltered),
                  total: totalFiltered,
                })}
              </span>
              <div className="w-28">
                <Select
                  size="sm"
                  value={String(pageSize)}
                  onChange={(e) => {
                    const nextSize = Number(e.target.value);
                    if ((VALID_PAGE_SIZES as readonly number[]).includes(nextSize)) {
                      setPageSize(nextSize);
                      saveSelection({ pageSize: nextSize });
                    }
                  }}
                  options={VALID_PAGE_SIZES.map((sz) => ({
                    value: String(sz),
                    label: t('videoLibrary.perPage', { count: sz }),
                  }))}
                  aria-label={t('videoLibrary.perPage', { count: pageSize })}
                />
              </div>
            </div>

            {totalPages > 1 && (
              <div className="flex items-center gap-1 flex-wrap">
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={safePage <= 1}
                  onClick={() => goToPage(safePage - 1)}
                >
                  <ChevronLeft className="size-3.5" aria-hidden="true" />
                  {t('history.prev')}
                </Button>

                <div className="hidden sm:flex items-center gap-1 mx-0.5">
                  {buildPageNumbers(safePage, totalPages).map((entry, idx) =>
                    entry === 'ellipsis' ? (
                      <span
                        key={`ellipsis-${idx}`}
                        className="w-7 text-center text-xs text-slate-400 dark:text-zinc-500 select-none"
                      >
                        ...
                      </span>
                    ) : (
                      <button
                        key={entry}
                        type="button"
                        onClick={() => goToPage(entry)}
                        aria-current={entry === safePage ? 'page' : undefined}
                        className={cn(
                          'min-w-8 h-8 px-2 rounded-lg text-xs font-mono tabular-nums transition-colors cursor-pointer',
                          entry === safePage
                            ? 'bg-blue-600 text-white font-semibold shadow-2xs'
                            : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800',
                        )}
                      >
                        {entry}
                      </button>
                    ),
                  )}
                </div>

                <span className="sm:hidden px-2 text-xs font-medium text-slate-700 dark:text-zinc-300 tabular-nums">
                  {t('library.label', { page: safePage, totalPages })}
                </span>

                <Button
                  variant="secondary"
                  size="sm"
                  disabled={safePage >= totalPages}
                  onClick={() => goToPage(safePage + 1)}
                >
                  {t('common.next')}
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                </Button>

                <form
                  onSubmit={handleJumpPageSubmit}
                  className="inline-flex items-center gap-1.5 pl-2 ml-1 border-l border-slate-200 dark:border-zinc-800"
                >
                  <span className="text-xs text-slate-500 dark:text-zinc-400">
                    {t('library.jumpToPage')}
                  </span>
                  <input
                    type="number"
                    min={1}
                    max={totalPages}
                    inputMode="numeric"
                    value={jumpPageInput}
                    onChange={(e) => setJumpPageInput(e.target.value)}
                    placeholder={String(safePage)}
                    aria-label={t('library.jumpToPage')}
                    className="w-14 h-8 px-2 rounded-lg border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-mono tabular-nums text-center text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15"
                  />
                  <span className="text-xs text-slate-400 dark:text-zinc-500 font-mono tabular-nums">
                    / {totalPages}
                  </span>
                  <Button
                    type="submit"
                    variant="secondary"
                    size="sm"
                    disabled={!jumpPageInput.trim()}
                  >
                    {t('library.jumpGo')}
                  </Button>
                </form>
              </div>
            )}
          </div>
        </div>
      )}
        </div>
      )}

      {/* Official Embed Video Preview Modal (8.1) */}
      <Modal
        open={Boolean(previewItem)}
        onClose={() => setPreviewItem(null)}
        title={previewItem?.video.title ?? ''}
        description={previewItem?.video.channelName || previewItem?.video.artists.join(' / ')}
        size="xl"
        footer={
          previewItem ? (
            <div className="w-full flex items-center justify-between gap-2 flex-wrap">
              <div className="flex items-center gap-2 flex-wrap">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const target = previewItem;
                    setPreviewItem(null);
                    openReplaceModal(target);
                  }}
                >
                  <ArrowRightLeft className="size-3.5" />
                  {t('videoLibrary.replaceVideo')}
                </Button>
                {((previewItem.video.videoPartsCount && previewItem.video.videoPartsCount > 1) ||
                  (previewItem.video.durationMs && previewItem.video.durationMs >= 8 * 60_000)) && (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      const url = getVideoUrl(previewItem.video);
                      setPreviewItem(null);
                      setChaptersInitialUrl(url);
                      setActiveSection('chapters');
                    }}
                  >
                    <ListVideo className="size-3.5" />
                    {t('videoLibrary.extractChaptersQuick')}
                  </Button>
                )}
              </div>
              <Button variant="ghost" size="sm" onClick={() => setPreviewItem(null)}>
                {t('common.close')}
              </Button>
            </div>
          ) : undefined
        }
      >
        {previewItem &&
          (previewItem.video.platform === 'bilibili' ||
            previewItem.video.platform === 'youtube') && (
            <div className="space-y-4">
              <VideoEmbedPlayer
                target={{
                  platform: previewItem.video.platform,
                  videoId: previewItem.video.trackId,
                  title: previewItem.video.title,
                  creatorName: previewItem.video.channelName || previewItem.video.artists[0],
                  externalUrl: getVideoUrl(previewItem.video),
                }}
              />
              {previewItem.linkedTracks.length > 0 && (
                <div className="space-y-2">
                  <div className="text-xs font-medium text-slate-500 dark:text-zinc-400">
                    {t('videoLibrary.linkedMusicHeading')}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {previewItem.linkedTracks.map((lt) => (
                      <div
                        key={`${lt.platform}:${lt.trackId}`}
                        className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/50 px-3 py-2"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <PlatformLogo platform={lt.platform} className="size-4 shrink-0" />
                          <div className="min-w-0">
                            <div className="text-xs font-medium text-slate-900 dark:text-zinc-100 truncate">
                              {lt.title}
                            </div>
                            <div className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                              {lt.artists.join(' / ')}
                            </div>
                          </div>
                        </div>
                        <TrackOpenLinks
                          track={{
                            platform: lt.platform,
                            trackId: lt.trackId,
                            title: lt.title,
                            artists: lt.artists,
                            externalUrl: lt.externalUrl,
                          }}
                          compact
                        />
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
      </Modal>

      {/* Quick Replace Video Modal */}
      <Modal
        open={Boolean(replacingItem)}
        onClose={() => {
          if (!committingTrackId) {
            setReplacingItem(null);
            setReplaceEmbedTarget(null);
          }
        }}
        title={t('videoLibrary.replaceModalTitle')}
        description={t('videoLibrary.replaceModalDesc')}
        size="xl"
      >
        {replacingItem && (
          <div className="space-y-4">
            {/* Current video + linked song context */}
            <div className="rounded-lg border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 min-w-0">
                  <PlatformBadge platform={replacingItem.video.platform} />
                  <span className="text-xs font-medium text-slate-900 dark:text-zinc-100 truncate">
                    {replacingItem.video.title}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0 flex-wrap">
                  {(replacingItem.video.platform === 'bilibili' ||
                    replacingItem.video.platform === 'youtube') && (
                    <Button
                      type="button"
                      variant={
                        replaceEmbedTarget?.videoId === replacingItem.video.trackId
                          ? 'primary'
                          : 'secondary'
                      }
                      size="xs"
                      onClick={() => {
                        if (replaceEmbedTarget?.videoId === replacingItem.video.trackId) {
                          setReplaceEmbedTarget(null);
                        } else if (
                          replacingItem.video.platform === 'bilibili' ||
                          replacingItem.video.platform === 'youtube'
                        ) {
                          setReplaceEmbedTarget({
                            platform: replacingItem.video.platform,
                            videoId: replacingItem.video.trackId,
                            title: replacingItem.video.title,
                            creatorName:
                              replacingItem.video.channelName || replacingItem.video.artists[0],
                            externalUrl: getVideoUrl(replacingItem.video),
                            badgeText: t('videoLibrary.currentVideoBadge'),
                          });
                        }
                      }}
                    >
                      <Play className="size-3" aria-hidden="true" />
                      {t('videoLibrary.embedPlayCurrent')}
                    </Button>
                  )}
                  <span className="text-[11px] font-mono text-slate-400 dark:text-zinc-500">
                    {replacingItem.video.trackId}
                  </span>
                  {(() => {
                    const creatorName = (
                      replacingItem.video.channelName ||
                      replacingItem.video.artists[0] ||
                      ''
                    ).trim();
                    const hasRule = rules.some((r) => r.targetAccountId === selectedAccountId);
                    if (!creatorName || !hasRule) return null;
                    const blocked = isCreatorAlreadyBlocked(
                      replacingItem.video.channelId,
                      creatorName,
                    );
                    return (
                      <Button
                        type="button"
                        variant="secondary"
                        size="xs"
                        loading={blockingCreator}
                        disabled={blocked}
                        onClick={() => void handleBlockCreatorFromReplaceModal(replacingItem.video)}
                        title={
                          blocked
                            ? t('videoLibrary.blockCreatorAlready')
                            : `${t('videoLibrary.blockCreatorBtn')}: ${creatorName}`
                        }
                      >
                        {!blockingCreator && (
                          <Ban className="size-3 text-rose-500" aria-hidden="true" />
                        )}
                        {blocked
                          ? t('rules.videoOptions.addedBlocked')
                          : `${t('videoLibrary.blockCreatorBtn')} (${creatorName})`}
                      </Button>
                    );
                  })()}
                </div>
              </div>
              {replacingItem.linkedTracks[0] && (
                <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-zinc-400">
                  <Music2 className="size-3.5 shrink-0 text-blue-500" />
                  <span>{t('videoLibrary.replaceLinkedSongHint')}</span>
                  <span className="font-medium text-slate-700 dark:text-zinc-200">
                    {replacingItem.linkedTracks[0].title} -{' '}
                    {replacingItem.linkedTracks[0].artists.join(' / ')}
                  </span>
                </div>
              )}
            </div>

            {/* Inline A/B Comparison Official Embed Player inside Replace Modal */}
            {replaceEmbedTarget && (
              <VideoEmbedPlayer
                target={replaceEmbedTarget}
                compact
                onClose={() => setReplaceEmbedTarget(null)}
              />
            )}

            {/* Search bar + content mode */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (selectedAccountId) {
                  void runCandidateSearch(
                    replaceQuery,
                    replaceContentMode,
                    replaceSelectedPreset,
                    selectedAccountId,
                  );
                }
              }}
              className="space-y-3"
            >
              <div className="flex items-center gap-2">
                <Input
                  value={replaceQuery}
                  onChange={(e) => setReplaceQuery(e.target.value)}
                  placeholder={t('videoLibrary.replaceSearchPlaceholder')}
                  className="flex-1"
                />
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={searchingCandidates}
                  disabled={!replaceQuery.trim()}
                >
                  {!searchingCandidates && <Search className="size-3.5" />}
                  {t('videoLibrary.searchCandidatesBtn')}
                </Button>
              </div>

              <div className="flex items-center justify-between gap-3 flex-wrap">
                <SegmentedControl
                  value={replaceContentMode}
                  onChange={(mode) => {
                    setReplaceContentMode(mode);
                    if (selectedAccountId && replaceQuery.trim()) {
                      void runCandidateSearch(
                        replaceQuery,
                        mode,
                        replaceSelectedPreset,
                        selectedAccountId,
                      );
                    }
                  }}
                  options={[
                    { value: 'STUDIO_AUDIO', label: t('rules.videoOptions.modeStudioAudio') },
                    { value: 'OFFICIAL_MV', label: t('rules.videoOptions.modeOfficialMv') },
                    { value: 'LIVE_PERFORMANCE', label: t('rules.videoOptions.modeLive') },
                    { value: 'ANY', label: t('rules.videoOptions.modeAny') },
                  ]}
                />

                <div className="flex items-center gap-2 text-xs text-slate-600 dark:text-zinc-300">
                  <span>{t('videoLibrary.removeOldToggle')}</span>
                  <Switch
                    checked={replaceRemoveOld}
                    onChange={setReplaceRemoveOld}
                    ariaLabel={t('videoLibrary.removeOldToggle')}
                  />
                </div>
              </div>

              {/* Official Creator quick filter chips */}
              {activePlatformPresets.length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span className="text-[11px] text-slate-400 dark:text-zinc-500">
                    {t('videoLibrary.filterByCreator')}
                  </span>
                  {activePlatformPresets.slice(0, 10).map((preset) => {
                    const active = replaceSelectedPreset?.name === preset.name;
                    return (
                      <button
                        key={preset.id ?? preset.name}
                        type="button"
                        onClick={() => {
                          const next = active ? null : preset;
                          setReplaceSelectedPreset(next);
                          if (selectedAccountId && replaceQuery.trim()) {
                            void runCandidateSearch(
                              replaceQuery,
                              replaceContentMode,
                              next,
                              selectedAccountId,
                            );
                          }
                        }}
                        className={cn(
                          'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition-colors cursor-pointer',
                          active
                            ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300 dark:border-blue-500/70'
                            : 'border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:border-slate-300 dark:hover:border-zinc-600',
                        )}
                      >
                        {preset.isOfficial && (
                          <BadgeCheck className="size-3 text-sky-500 shrink-0" />
                        )}
                        <span>{preset.name}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </form>

            {/* Candidate Results */}
            <div className="rounded-xl border border-slate-200 dark:border-zinc-800 divide-y divide-slate-100 dark:divide-zinc-800 max-h-[420px] overflow-y-auto bg-white dark:bg-zinc-900">
              {searchingCandidates ? (
                <div className="py-10 text-center text-xs text-slate-500 dark:text-zinc-400">
                  {t('videoLibrary.searchingCandidates')}
                </div>
              ) : candidates.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-500 dark:text-zinc-400">
                  {t('videoLibrary.noCandidates')}
                </div>
              ) : (
                candidates.map((cand) => {
                  const isCurrent = cand.trackId === replacingItem.video.trackId;
                  const candUrl = getVideoUrl(cand);
                  return (
                    <div
                      key={cand.trackId}
                      className="p-3 flex flex-col sm:flex-row sm:items-center gap-3 hover:bg-slate-50/70 dark:hover:bg-zinc-800/40"
                    >
                      <a
                        href={candUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="relative w-32 aspect-video rounded-lg overflow-hidden bg-slate-100 dark:bg-zinc-950 shrink-0 block"
                      >
                        {cand.coverUrl ? (
                          <img
                            src={cand.coverUrl}
                            alt={cand.title}
                            referrerPolicy="no-referrer"
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <div className="w-full h-full grid place-items-center text-slate-400">
                            <Video className="size-5" />
                          </div>
                        )}
                        {cand.durationMs ? (
                          <span className="absolute bottom-1 right-1 rounded bg-black/75 text-white px-1 py-0.5 text-[10px] font-mono tabular-nums">
                            {formatDuration(cand.durationMs)}
                          </span>
                        ) : null}
                      </a>

                      <div className="flex-1 min-w-0 space-y-1">
                        <a
                          href={candUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="text-xs font-semibold text-slate-900 dark:text-zinc-100 hover:text-blue-600 dark:hover:text-blue-400 line-clamp-2"
                        >
                          {cand.title}
                        </a>
                        <div className="flex items-center gap-2 text-[11.5px] text-slate-500 dark:text-zinc-400 flex-wrap">
                          <span className="inline-flex items-center gap-1">
                            {cand.isOfficialChannel && (
                              <BadgeCheck className="size-3.5 text-sky-500 shrink-0" />
                            )}
                            <span>{cand.channelName || cand.artists.join(' / ')}</span>
                          </span>
                          <span className="font-mono text-[10.5px] text-slate-400 dark:text-zinc-500">
                            {cand.trackId}
                          </span>
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0">
                        {(cand.platform === 'bilibili' || cand.platform === 'youtube') && (
                          <Button
                            variant={
                              replaceEmbedTarget?.videoId === cand.trackId
                                ? 'primary'
                                : 'secondary'
                            }
                            size="xs"
                            onClick={() => {
                              if (replaceEmbedTarget?.videoId === cand.trackId) {
                                setReplaceEmbedTarget(null);
                              } else if (
                                cand.platform === 'bilibili' ||
                                cand.platform === 'youtube'
                              ) {
                                setReplaceEmbedTarget({
                                  platform: cand.platform,
                                  videoId: cand.trackId,
                                  title: cand.title,
                                  creatorName: cand.channelName || cand.artists[0],
                                  externalUrl: candUrl,
                                  badgeText: t('videoLibrary.embedCandidateBadge'),
                                });
                              }
                            }}
                          >
                            <Play className="size-3" />
                            {t('videoLibrary.embedCompareBtn')}
                          </Button>
                        )}
                        <a
                          href={candUrl}
                          target="_blank"
                          rel="noreferrer"
                          title={t('videoLibrary.previewVideo')}
                          aria-label={t('videoLibrary.previewVideo')}
                          className="size-7 rounded-lg inline-flex items-center justify-center border border-slate-200 dark:border-zinc-700 text-slate-500 dark:text-zinc-400 hover:bg-slate-100 dark:hover:bg-zinc-800"
                        >
                          <ExternalLink className="size-3" />
                        </a>
                        <Button
                          variant={isCurrent ? 'secondary' : 'primary'}
                          size="xs"
                          disabled={isCurrent || Boolean(committingTrackId)}
                          loading={committingTrackId === cand.trackId}
                          onClick={() => void handleCommitReplace(cand)}
                        >
                          {isCurrent
                            ? t('videoLibrary.currentVideoBadge')
                            : t('videoLibrary.useThisVideo')}
                        </Button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
