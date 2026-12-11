import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowRight,
  BadgeCheck,
  Ban,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Disc3,
  Eye,
  Inbox,
  Keyboard,
  Layers,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  Video,
  X,
  XCircle,
} from 'lucide-react';
import {
  isVideoPlatform,
  type CanonicalTrack,
  type MatchCandidate,
  type ReviewAiTriageResultDto,
  type ReviewBucket,
  type ReviewItemDto,
  type ReviewListResponseDto,
  type ReviewTriageDecision,
  type SyncRuleDto,
} from '@tunesync/shared';
import { api } from '../api';
import { localizeMatchReason, useI18n, type TranslationKey } from '../lib/i18n';
import { formatDuration, PlatformBadge, VersionBadge } from '../components/Badges';
import { PlatformLogo } from '../components/PlatformLogos';
import { TrackOpenLinks } from '../components/TrackOpenLinks';
import {
  Button,
  Card,
  EmptyState,
  Input,
  PageHeader,
  Pill,
  Select,
  cn,
  type SemanticTone,
} from '../components/ui';

interface Props {
  reviews: ReviewItemDto[];
  rules: SyncRuleDto[];
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
}

const REASON_CONFIG = {
  LOW_CONFIDENCE: { key: 'reviews.reason.LOW_CONFIDENCE' as TranslationKey, tone: 'info' },
  VERSION_DEGRADED: {
    key: 'reviews.reason.VERSION_DEGRADED' as TranslationKey,
    tone: 'warning',
  },
  STRICT_MISMATCH: {
    key: 'reviews.reason.STRICT_MISMATCH' as TranslationKey,
    tone: 'warning',
  },
  NOT_FOUND: { key: 'reviews.reason.NOT_FOUND' as TranslationKey, tone: 'error' },
} as const satisfies Record<string, { key: TranslationKey; tone: SemanticTone }>;

type KnownReason = keyof typeof REASON_CONFIG;
type ReviewSort = 'score_desc' | 'score_asc' | 'newest' | 'oldest';

function getScoreTone(score: number): SemanticTone {
  if (score >= 0.8) return 'success';
  if (score >= 0.6) return 'info';
  return 'warning';
}

function normCompareText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\s\-_·•.,()[\]（）【】'"`~!@#$%^&*+=<>?/\\|:;，。！？、：；《》]+/g, '')
    .trim();
}

function compareArtists(
  sourceArtists: string[],
  candidate: CanonicalTrack,
  reason?: string | null,
): 'match' | 'knockoff' | 'diff' {
  if (reason && /山寨|同音|形近|黑名单|knockoff|homophone|lookalike/i.test(reason)) {
    return 'knockoff';
  }
  const srcNorms = sourceArtists.map(normCompareText).filter(Boolean);
  const candNorms = candidate.artists.map(normCompareText).filter(Boolean);
  if (srcNorms.length === 0) return 'diff';
  for (const s of srcNorms) {
    for (const c of candNorms) {
      if (s === c) return 'match';
      if (s.length >= 3 && c.length >= 3 && (s.includes(c) || c.includes(s))) {
        return 'match';
      }
    }
  }
  // On video platforms (Bilibili / YouTube), the uploader is often a music channel while the artist is in the video title
  if (isVideoPlatform(candidate.platform)) {
    const normTitle = normCompareText(candidate.title);
    if (srcNorms.some((s) => s.length >= 2 && normTitle.includes(s))) {
      return 'match';
    }
  }
  // Also respect high backend artist similarity (e.g. cross-script alias match like 陈势安 <-> Andrew Tan)
  const backendArtistPct = reason?.match(/(?:歌手|Artist)\s*(\d+)%/i);
  if (backendArtistPct?.[1] && Number(backendArtistPct[1]) >= 85) {
    return 'match';
  }
  return 'diff';
}

function compareAlbums(sourceAlbum?: string, candidateAlbum?: string): boolean {
  if (!sourceAlbum || !candidateAlbum) return false;
  const a = normCompareText(sourceAlbum);
  const b = normCompareText(candidateAlbum);
  if (a.length < 2 || b.length < 2) return false;
  return a === b || a.includes(b) || b.includes(a);
}

function formatCompactViews(views: number | undefined, isEn: boolean): string | null {
  if (!views || views <= 0) return null;
  try {
    return new Intl.NumberFormat(isEn ? 'en-US' : 'zh-CN', {
      notation: 'compact',
      maximumFractionDigits: 1,
    }).format(views);
  } catch {
    return String(views);
  }
}

function getVideoEmbedUrl(track: CanonicalTrack): string | null {
  if (track.platform === 'bilibili') {
    const bvid = track.trackId.startsWith('BV')
      ? track.trackId
      : track.externalUrl?.match(/BV[0-9A-Za-z]{10}/)?.[0];
    if (bvid) {
      return `https://player.bilibili.com/player.html?bvid=${encodeURIComponent(bvid)}&high_quality=1&danmaku=0&autoplay=0`;
    }
    return null;
  }
  if (track.platform === 'youtube') {
    const vid = /^[A-Za-z0-9_-]{11}$/.test(track.trackId)
      ? track.trackId
      : track.externalUrl?.match(/(?:v=|youtu\.be\/)([A-Za-z0-9_-]{11})/)?.[1];
    if (vid) {
      return `https://www.youtube.com/embed/${encodeURIComponent(vid)}?rel=0`;
    }
    return null;
  }
  return null;
}

function buildPageRange(current: number, total: number): Array<number | 'ellipsis'> {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const pages: Array<number | 'ellipsis'> = [1];
  const start = Math.max(2, current - 1);
  const end = Math.min(total - 1, current + 1);
  if (start > 2) pages.push('ellipsis');
  for (let p = start; p <= end; p++) pages.push(p);
  if (end < total - 1) pages.push('ellipsis');
  pages.push(total);
  return pages;
}

function getTriageDecisionTone(decision: ReviewTriageDecision): SemanticTone {
  switch (decision) {
    case 'AUTO_APPROVE':
      return 'success';
    case 'AUTO_RESOLVE_DEGRADED':
      return 'info';
    case 'AUTO_ARCHIVE_UNMATCHED':
      return 'warning';
    case 'KEEP_FOR_HUMAN':
    default:
      return 'neutral';
  }
}

export function ReviewsPage({ reviews: liveReviewsSignal, rules, onRefresh, onNotify }: Props) {
  const { t, isEn } = useI18n();

  // Bucket, filter, sort, pagination state
  const [activeBucket, setActiveBucket] = useState<ReviewBucket>('actionable');
  const [ruleFilter, setRuleFilter] = useState('');
  const [reasonFilter, setReasonFilter] = useState('');
  const [searchInput, setSearchInput] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [sort, setSort] = useState<ReviewSort>('score_desc');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [jumpInput, setJumpInput] = useState('1');

  // Server data
  const [listData, setListData] = useState<ReviewListResponseDto | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const fetchSeqRef = useRef(0);

  // Selection & mutations
  const [busyId, setBusyId] = useState<string | null>(null);
  const [clearing, setClearing] = useState(false);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [minApprovePct, setMinApprovePct] = useState<number>(80);
  const [batchBusyAction, setBatchBusyAction] = useState<
    'select_top_candidate' | 'approve_threshold' | 'ignore' | null
  >(null);
  const lastClickedIndexRef = useRef<number | null>(null);
  const selectAllCheckboxRef = useRef<HTMLInputElement | null>(null);

  // AI Triage state
  const [triageLoading, setTriageLoading] = useState(false);
  const [triageApplying, setTriageApplying] = useState(false);
  const [triagePreview, setTriagePreview] = useState<ReviewAiTriageResultDto | null>(null);
  const [triageShowItems, setTriageShowItems] = useState(false);
  const [triageDecisionFilter, setTriageDecisionFilter] = useState<'ALL' | ReviewTriageDecision>('ALL');
  const [triageSearch, setTriageSearch] = useState('');
  const [triagePage, setTriagePage] = useState(1);
  const TRIAGE_PAGE_SIZE = 50;

  // Manual search state
  const [searchOpenFor, setSearchOpenFor] = useState<string | null>(null);
  const [manualQuery, setManualQuery] = useState('');
  const [manualResults, setManualResults] = useState<CanonicalTrack[]>([]);
  const [manualSearchedFor, setManualSearchedFor] = useState<string | null>(null);
  const [manualError, setManualError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);

  // In-card audio / video preview state
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playingAudioKey, setPlayingAudioKey] = useState<string | null>(null);
  const [openEmbedKey, setOpenEmbedKey] = useState<string | null>(null);

  // Keyboard focus mode & active target tab per merged source-track group
  const [focusedIndex, setFocusedIndex] = useState<number>(0);
  const [activeGroupItemId, setActiveGroupItemId] = useState<Record<string, string>>({});

  const ruleMap = new Map(rules.map((r) => [r.id, r]));

  // Debounce search query
  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
    }, 250);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  // Reset to page 1 when filters/bucket/sort/pageSize change
  useEffect(() => {
    setPage(1);
    setSelectedIds([]);
    setFocusedIndex(0);
    setOpenEmbedKey(null);
  }, [activeBucket, ruleFilter, reasonFilter, debouncedSearch, sort, pageSize]);

  const stopAudio = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.src = '';
    }
    setPlayingAudioKey(null);
  }, []);

  useEffect(() => {
    return () => {
      stopAudio();
    };
  }, [stopAudio]);

  const loadList = useCallback(
    async (opts?: { silent?: boolean }) => {
      const seq = ++fetchSeqRef.current;
      if (!opts?.silent) setLoadingList(true);
      try {
        const res = await api.getReviewsList({
          bucket: activeBucket,
          ruleId: ruleFilter || undefined,
          reason: reasonFilter || undefined,
          search: debouncedSearch || undefined,
          sort,
          page,
          pageSize,
        });
        if (seq !== fetchSeqRef.current) return;
        setListData(res);
        setJumpInput(String(res.page));
        if (res.page !== page) {
          setPage(res.page);
        }
      } catch (err) {
        if (seq !== fetchSeqRef.current) return;
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        if (seq === fetchSeqRef.current) {
          setLoadingList(false);
        }
      }
    },
    [activeBucket, ruleFilter, reasonFilter, debouncedSearch, sort, page, pageSize, onNotify],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  // Silently re-fetch when parent live reviews signal changes (e.g. SSE progress updates)
  const initialSignalRef = useRef(true);
  useEffect(() => {
    if (initialSignalRef.current) {
      initialSignalRef.current = false;
      return;
    }
    void loadList({ silent: true });
  }, [liveReviewsSignal, loadList]);

  const refreshBoth = useCallback(async () => {
    await Promise.all([loadList({ silent: true }), onRefresh()]);
  }, [loadList, onRefresh]);

  const items = listData?.items ?? [];
  const counts = listData?.counts ?? { actionable: 0, unmatched: 0, resolved: 0 };
  const total = listData?.total ?? 0;
  const totalPages = listData?.totalPages ?? 1;
  const totalUnresolved = counts.actionable + counts.unmatched;
  const isResolvedBucket = activeBucket === 'resolved';

  // Group items sharing the same source track (across multiple target rules/platforms or duplicate source IDs)
  // into a single visual card so users never confuse multi-target reviews with duplicate rows.
  const reviewGroups = useMemo(() => {
    const normGroupToken = (raw: string) =>
      raw
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[\s\p{P}]+/gu, '')
        .trim();
    const groups: Array<{
      key: string;
      sourceTrack: CanonicalTrack;
      items: ReviewItemDto[];
    }> = [];
    const byKey = new Map<string, (typeof groups)[number]>();
    for (const item of items) {
      const normTitle = normGroupToken(item.sourceTrack.title);
      const normArtists = normGroupToken(item.sourceTrack.artists.join('/'));
      const key =
        normTitle && normArtists
          ? `${item.sourceTrack.platform}::${normTitle}::${normArtists}::${item.sourceTrack.versionType}`
          : `${item.sourceTrack.platform}::${item.sourceTrack.trackId}`;
      const existing = byKey.get(key);
      if (existing) {
        existing.items.push(item);
      } else {
        const entry = { key, sourceTrack: item.sourceTrack, items: [item] };
        byKey.set(key, entry);
        groups.push(entry);
      }
    }
    return groups;
  }, [items]);

  // Clamp focus index and prune selection when current page items change
  useEffect(() => {
    const validIds = new Set(items.map((r) => r.id));
    setSelectedIds((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
    setFocusedIndex((prev) => {
      if (reviewGroups.length === 0) return 0;
      return Math.min(prev, reviewGroups.length - 1);
    });
  }, [items, reviewGroups.length]);

  const selectedSet = new Set(selectedIds);
  const pageIds = items.map((r) => r.id);
  const selectedInPage = items.filter((r) => selectedSet.has(r.id));
  const selectedWithCandidateIds = selectedInPage
    .filter((r) => r.candidates.length > 0)
    .map((r) => r.id);
  const withCandidatePageIds = items.filter((r) => r.candidates.length > 0).map((r) => r.id);
  const highScorePageIds = items
    .filter(
      (r) =>
        r.candidates.length > 0 && Math.round((r.candidates[0]?.score ?? 0) * 100) >= minApprovePct,
    )
    .map((r) => r.id);
  const noCandidatePageIds = items.filter((r) => r.candidates.length === 0).map((r) => r.id);
  const allPageSelected = pageIds.length > 0 && selectedInPage.length === pageIds.length;
  const somePageSelected = selectedInPage.length > 0 && selectedInPage.length < pageIds.length;

  useEffect(() => {
    if (selectAllCheckboxRef.current) {
      selectAllCheckboxRef.current.indeterminate = somePageSelected;
    }
  }, [somePageSelected]);

  const toggleAudioPreview = (key: string, url: string) => {
    if (playingAudioKey === key) {
      stopAudio();
      return;
    }
    stopAudio();
    const audio = new Audio(url);
    audioRef.current = audio;
    setPlayingAudioKey(key);
    audio.onended = () => setPlayingAudioKey(null);
    audio.onerror = () => {
      setPlayingAudioKey(null);
      onNotify(t('reviews.previewPlaybackFailed'), true);
    };
    audio.play().catch(() => {
      setPlayingAudioKey(null);
      onNotify(t('reviews.previewPlaybackFailed'), true);
    });
  };

  const toggleSelectGroup = (groupIndex: number, shiftKey: boolean) => {
    const targetGroup = reviewGroups[groupIndex];
    if (!targetGroup) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const allInGroupSelected = targetGroup.items.every((it) => next.has(it.id));
      const willSelect = !allInGroupSelected;
      const start =
        shiftKey && lastClickedIndexRef.current !== null
          ? Math.min(lastClickedIndexRef.current, groupIndex)
          : groupIndex;
      const end =
        shiftKey && lastClickedIndexRef.current !== null
          ? Math.max(lastClickedIndexRef.current, groupIndex)
          : groupIndex;
      for (let gi = start; gi <= end; gi++) {
        const g = reviewGroups[gi];
        if (!g) continue;
        for (const it of g.items) {
          if (willSelect) next.add(it.id);
          else next.delete(it.id);
        }
      }
      return [...next];
    });
    lastClickedIndexRef.current = groupIndex;
  };

  const toggleSelectAllPage = () => {
    if (allPageSelected) {
      const pageSet = new Set(pageIds);
      setSelectedIds((prev) => prev.filter((id) => !pageSet.has(id)));
    } else {
      setSelectedIds((prev) => [...new Set([...prev, ...pageIds])]);
    }
  };

  const runBatchResolve = async (
    targetIds: string[],
    action: 'select_top_candidate' | 'ignore',
    busyKey: 'select_top_candidate' | 'approve_threshold' | 'ignore',
    messages: {
      success: (count: number) => string;
      partial: (succeeded: number, failed: number, firstErr: string) => string;
    },
  ) => {
    setBatchBusyAction(busyKey);
    try {
      let totalSucceeded = 0;
      let totalFailed = 0;
      const allErrors: Array<{ id: string; error: string }> = [];

      for (let i = 0; i < targetIds.length; i += 200) {
        const chunk = targetIds.slice(i, i + 200);
        const res = await api.batchResolveReviews({ reviewIds: chunk, action });
        totalSucceeded += res.succeeded;
        totalFailed += res.failed;
        allErrors.push(...res.errors);
      }

      const failedSet = new Set(allErrors.map((e) => e.id));
      setSelectedIds((prev) => {
        const remaining = prev.filter((id) => !targetIds.includes(id) || failedSet.has(id));
        if (busyKey === 'approve_threshold' && failedSet.size > 0) {
          return [...new Set([...remaining, ...failedSet])];
        }
        return remaining;
      });
      await refreshBoth();
      if (totalFailed === 0) {
        onNotify(messages.success(totalSucceeded));
      } else {
        const firstErr = allErrors[0]?.error
          ? t('reviews.firstErrorPart', { error: allErrors[0].error })
          : '';
        onNotify(messages.partial(totalSucceeded, totalFailed, firstErr), totalSucceeded === 0);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBatchBusyAction(null);
    }
  };

  const handleBatchResolve = async (action: 'select_top_candidate' | 'ignore') => {
    const targetIds =
      action === 'select_top_candidate'
        ? selectedWithCandidateIds
        : selectedInPage.map((r) => r.id);
    if (targetIds.length === 0) return;

    const confirmMsg =
      action === 'ignore'
        ? t('reviews.confirmBatchIgnore', { count: targetIds.length })
        : t('reviews.confirmBatchApprove', { count: targetIds.length });
    if (!confirm(confirmMsg)) return;

    await runBatchResolve(
      targetIds,
      action,
      action,
      action === 'ignore'
        ? {
            success: (count) => t('reviews.batchIgnoreSuccess', { count }),
            partial: (ok, fail, errPart) =>
              t('reviews.batchIgnorePartial', { ok, fail, errPart }),
          }
        : {
            success: (count) => t('reviews.batchApproveSuccess', { count }),
            partial: (ok, fail, errPart) =>
              t('reviews.batchApprovePartial', { ok, fail, errPart }),
          },
    );
  };

  const handleApproveByThreshold = async () => {
    if (highScorePageIds.length === 0) return;
    const isFiltered = Boolean(ruleFilter || reasonFilter || debouncedSearch);
    const scope = isFiltered ? t('reviews.scopeFiltered') : t('reviews.scopePage');
    const confirmMsg = t('reviews.confirmApproveThreshold', {
      scope,
      pct: minApprovePct,
      count: highScorePageIds.length,
    });
    if (!confirm(confirmMsg)) return;

    await runBatchResolve(highScorePageIds, 'select_top_candidate', 'approve_threshold', {
      success: (count) => t('reviews.approveThresholdSuccess', { pct: minApprovePct, count }),
      partial: (ok, fail, errPart) =>
        t('reviews.approveThresholdPartial', { pct: minApprovePct, ok, fail, errPart }),
    });
  };

  const handleTriagePreview = async () => {
    setTriageLoading(true);
    try {
      const res = await api.aiTriageReviews({
        dryRun: true,
        ruleId: ruleFilter || undefined,
        bucket: 'all_unresolved',
        useAi: true,
        autoApproveThreshold: minApprovePct / 100,
        archiveUnmatched: true,
      });
      setTriagePreview(res);
      setTriageShowItems(false);
      setTriageDecisionFilter('ALL');
      setTriageSearch('');
      setTriagePage(1);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setTriageLoading(false);
    }
  };

  const handleTriageApply = async () => {
    if (!triagePreview) return;
    const totalWillHandle =
      triagePreview.autoApproveCount +
      triagePreview.autoResolveDegradedCount +
      triagePreview.autoArchiveUnmatchedCount;
    if (totalWillHandle === 0) {
      setTriagePreview(null);
      return;
    }
    if (
      !confirm(
        t('reviews.triageConfirmApply', {
          approve: triagePreview.autoApproveCount,
          degraded: triagePreview.autoResolveDegradedCount,
          archive: triagePreview.autoArchiveUnmatchedCount,
        }),
      )
    ) {
      return;
    }
    setTriageApplying(true);
    try {
      const res = await api.aiTriageReviews({
        dryRun: false,
        ruleId: ruleFilter || undefined,
        bucket: 'all_unresolved',
        useAi: true,
        autoApproveThreshold: minApprovePct / 100,
        archiveUnmatched: true,
      });
      setTriagePreview(null);
      await refreshBoth();
      onNotify(
        t('reviews.triageAppliedToast', {
          approved: res.appliedApprovedCount,
          archived: res.appliedArchivedCount,
          remaining: res.keepForHumanCount,
          failed: res.failedCount,
        }),
        res.failedCount > 0 && res.appliedApprovedCount === 0 && res.appliedArchivedCount === 0,
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setTriageApplying(false);
    }
  };

  const handleSelectCandidate = useCallback(
    async (reviewId: string, candidateIndex: number) => {
      setBusyId(reviewId);
      try {
        await api.resolveReview(reviewId, { action: 'select_candidate', candidateIndex });
        await refreshBoth();
        onNotify(t('reviews.addedToTargetPlaylist'));
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        setBusyId(null);
      }
    },
    [refreshBoth, onNotify, t],
  );

  const handleBlockCandidateArtist = useCallback(
    async (item: ReviewItemDto, candidateIndex: number) => {
      const cand = item.candidates[candidateIndex];
      const artistName = cand?.track.artists[0]?.trim();
      if (!artistName) return;
      if (!confirm(t('reviews.confirmBlockArtist', { artist: artistName }))) return;
      setBusyId(item.id);
      try {
        await api.resolveReview(item.id, {
          action: 'block_artist',
          candidateIndex,
          blockArtistName: artistName,
        });
        await refreshBoth();
        onNotify(t('reviews.blockedArtistToast', { artist: artistName }));
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        setBusyId(null);
      }
    },
    [refreshBoth, onNotify, t],
  );

  const handleManualPick = async (reviewId: string, track: CanonicalTrack) => {
    setBusyId(reviewId);
    try {
      await api.resolveReview(reviewId, { action: 'manual_track', customTrack: track });
      setSearchOpenFor(null);
      setManualResults([]);
      setManualSearchedFor(null);
      setManualError(null);
      await refreshBoth();
      onNotify(t('reviews.manuallySelectedAndAdded', { trackTitle: track.title }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyId(null);
    }
  };

  const handleIgnoreGroup = async (groupItems: ReviewItemDto[]) => {
    const ids = groupItems.map((it) => it.id);
    if (ids.length === 0) return;
    if (ids.length === 1) {
      await handleIgnore(ids[0]!);
      return;
    }
    await runBatchResolve(ids, 'ignore', 'ignore', {
      success: (count) => t('reviews.batchIgnoreSuccess', { count }),
      partial: (ok, fail, errPart) => t('reviews.batchIgnorePartial', { ok, fail, errPart }),
    });
  };

  const handleIgnore = useCallback(
    async (reviewId: string) => {
      setBusyId(reviewId);
      try {
        await api.resolveReview(reviewId, { action: 'ignore' });
        await refreshBoth();
        onNotify(t('reviews.markedAsIgnoredFuture'));
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        setBusyId(null);
      }
    },
    [refreshBoth, onNotify, t],
  );

  const handleClearAll = async () => {
    const activeRuleName = ruleFilter ? ruleMap.get(ruleFilter)?.name : null;
    const scope = activeRuleName
      ? t('reviews.clearScopeRule', { name: activeRuleName })
      : t('reviews.clearScopeAll');
    if (!confirm(t('reviews.confirmClearQueue', { scope }))) {
      return;
    }
    setClearing(true);
    try {
      const res = await api.clearReviews('reset_for_resync', ruleFilter || undefined);
      setTriagePreview(null);
      await refreshBoth();
      onNotify(
        t('reviews.clearedQueueToast', {
          cleared: res.clearedReviews,
          reset: res.resetMappings,
        }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setClearing(false);
    }
  };

  const handleManualSearch = async (item: ReviewItemDto) => {
    const rule = ruleMap.get(item.ruleId);
    if (!rule) {
      onNotify(t('reviews.syncRuleNotFound'), true);
      return;
    }
    if (!manualQuery.trim()) return;
    const searchAccountId =
      item.direction === 'REVERSE' ? rule.sourceAccountId : rule.targetAccountId;
    setSearching(true);
    setManualError(null);
    setManualSearchedFor(null);
    try {
      const tracks = await api.searchAccountTracks(searchAccountId, manualQuery.trim());
      setManualResults(tracks);
      setManualSearchedFor(item.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setManualResults([]);
      setManualError(msg);
      onNotify(msg, true);
    } finally {
      setSearching(false);
    }
  };

  // Keyboard shortcuts for rapid triage in unresolved buckets
  useEffect(() => {
    if (isResolvedBucket || reviewGroups.length === 0) return;
    const getActiveItemForGroup = (groupIdx: number): ReviewItemDto | undefined => {
      const group = reviewGroups[groupIdx];
      if (!group) return undefined;
      const selectedId = activeGroupItemId[group.key];
      return group.items.find((it) => it.id === selectedId) ?? group.items[0];
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (busyId !== null || batchBusyAction !== null || triageApplying) return;

      const key = e.key.toLowerCase();
      if (key === 'j') {
        e.preventDefault();
        setFocusedIndex((prev) => Math.min(reviewGroups.length - 1, prev + 1));
      } else if (key === 'k') {
        e.preventDefault();
        setFocusedIndex((prev) => Math.max(0, prev - 1));
      } else if (key === 'a') {
        const current = getActiveItemForGroup(focusedIndex);
        if (current && current.candidates.length > 0) {
          e.preventDefault();
          void handleSelectCandidate(current.id, 0);
        }
      } else if (key === '1' || key === '2' || key === '3') {
        const idx = Number(key) - 1;
        const current = getActiveItemForGroup(focusedIndex);
        if (current && current.candidates[idx]) {
          e.preventDefault();
          void handleSelectCandidate(current.id, idx);
        }
      } else if (key === 'x') {
        const current = getActiveItemForGroup(focusedIndex);
        if (current) {
          e.preventDefault();
          void handleIgnore(current.id);
        }
      } else if (key === 'b') {
        const current = getActiveItemForGroup(focusedIndex);
        const topCand = current?.candidates[0];
        if (
          current &&
          topCand?.track.artists[0]?.trim() &&
          compareArtists(current.sourceTrack.artists, topCand.track, topCand.reason) !== 'match'
        ) {
          e.preventDefault();
          void handleBlockCandidateArtist(current, 0);
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    isResolvedBucket,
    reviewGroups,
    activeGroupItemId,
    focusedIndex,
    busyId,
    batchBusyAction,
    triageApplying,
    handleSelectCandidate,
    handleIgnore,
    handleBlockCandidateArtist,
  ]);

  const handleJumpPage = () => {
    const parsed = Number.parseInt(jumpInput, 10);
    if (!Number.isFinite(parsed)) {
      setJumpInput(String(page));
      return;
    }
    const clamped = Math.min(Math.max(parsed, 1), totalPages);
    setPage(clamped);
    setJumpInput(String(clamped));
  };

  const renderCandidateDiffBadges = (
    source: CanonicalTrack,
    cand: MatchCandidate,
    artistStateOverride?: 'match' | 'knockoff' | 'diff',
    blockAction?: { artist: string; disabled: boolean; onBlock: () => void },
  ) => {
    const artistState =
      artistStateOverride ?? compareArtists(source.artists, cand.track, cand.reason);
    const albumMatched = compareAlbums(source.album, cand.track.album);
    const deltaSec =
      source.durationMs && cand.track.durationMs
        ? Math.round((cand.track.durationMs - source.durationMs) / 1000)
        : null;
    const absDelta = deltaSec !== null ? Math.abs(deltaSec) : null;
    const viewsText = formatCompactViews(cand.track.videoViewCount, isEn);

    return (
      <div className="flex items-center gap-1.5 flex-wrap">
        {artistState === 'match' && (
          <Pill tone="success">{t('reviews.diff.artistMatch')}</Pill>
        )}
        {artistState === 'knockoff' && (
          <Pill tone="error">{t('reviews.diff.artistKnockoff')}</Pill>
        )}
        {artistState === 'diff' && (
          <Pill tone="warning">{t('reviews.diff.artistDiff')}</Pill>
        )}
        {albumMatched && (
          <Pill tone="success">
            <Disc3 className="size-3" />
            {t('reviews.diff.albumMatch')}
          </Pill>
        )}
        {absDelta !== null && (
          <Pill tone={absDelta <= 12 ? 'success' : absDelta <= 35 ? 'warning' : 'error'} mono>
            {deltaSec! >= 0 ? `+${deltaSec}s` : `${deltaSec}s`}
          </Pill>
        )}
        {cand.track.isOfficialChannel && (
          <Pill tone="info">
            <BadgeCheck className="size-3" />
            {t('reviews.diff.officialChannel')}
          </Pill>
        )}
        {viewsText && (
          <Pill tone="neutral" mono>
            <Eye className="size-3" />
            {viewsText}
          </Pill>
        )}
        {blockAction && (
          <button
            type="button"
            disabled={blockAction.disabled}
            onClick={(e) => {
              e.stopPropagation();
              blockAction.onBlock();
            }}
            title={t('reviews.blockArtistTooltip', { artist: blockAction.artist })}
            className="inline-flex items-center gap-1 rounded-md border border-rose-200 dark:border-rose-900/70 bg-white dark:bg-zinc-900 px-2 py-0.5 text-[11.5px] font-medium text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50 hover:border-rose-300 dark:hover:border-rose-800 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed whitespace-nowrap shrink-0"
          >
            <Ban className="size-3 shrink-0" />
            {t('reviews.blockArtistButton')}
          </button>
        )}
      </div>
    );
  };

  const bucketTabs: Array<{
    id: ReviewBucket;
    label: string;
    count: number;
    icon: typeof Inbox;
    badgeTone: string;
  }> = [
    {
      id: 'actionable',
      label: t('reviews.bucket.actionable'),
      count: counts.actionable,
      icon: Inbox,
      badgeTone:
        counts.actionable > 0
          ? 'bg-blue-100 text-blue-700 dark:bg-blue-950/70 dark:text-blue-300'
          : 'bg-slate-200/80 text-slate-500 dark:bg-zinc-800 dark:text-zinc-400',
    },
    {
      id: 'unmatched',
      label: t('reviews.bucket.unmatched'),
      count: counts.unmatched,
      icon: Archive,
      badgeTone:
        counts.unmatched > 0
          ? 'bg-amber-100 text-amber-700 dark:bg-amber-950/70 dark:text-amber-300'
          : 'bg-slate-200/80 text-slate-500 dark:bg-zinc-800 dark:text-zinc-400',
    },
    {
      id: 'resolved',
      label: t('reviews.bucket.resolved'),
      count: counts.resolved,
      icon: CheckCircle2,
      badgeTone: 'bg-slate-200/80 text-slate-600 dark:bg-zinc-800 dark:text-zinc-400',
    },
  ];

  const triageTotalActionable = triagePreview
    ? triagePreview.autoApproveCount +
      triagePreview.autoResolveDegradedCount +
      triagePreview.autoArchiveUnmatchedCount
    : 0;

  const triageFilteredItems = useMemo(() => {
    if (!triagePreview) return [];
    const q = triageSearch.trim().toLowerCase();
    return triagePreview.items.filter((row) => {
      if (triageDecisionFilter !== 'ALL' && row.decision !== triageDecisionFilter) {
        return false;
      }
      if (!q) return true;
      return (
        row.sourceTitle.toLowerCase().includes(q) ||
        row.sourceArtists.some((a) => a.toLowerCase().includes(q)) ||
        (row.candidateTitle?.toLowerCase().includes(q) ?? false) ||
        (row.candidateArtists?.some((a) => a.toLowerCase().includes(q)) ?? false) ||
        row.reason.toLowerCase().includes(q)
      );
    });
  }, [triagePreview, triageDecisionFilter, triageSearch]);

  const triageTotalPages = Math.max(1, Math.ceil(triageFilteredItems.length / TRIAGE_PAGE_SIZE));
  const safeTriagePage = Math.min(triagePage, triageTotalPages);
  const triagePagedItems = useMemo(() => {
    const start = (safeTriagePage - 1) * TRIAGE_PAGE_SIZE;
    return triageFilteredItems.slice(start, start + TRIAGE_PAGE_SIZE);
  }, [triageFilteredItems, safeTriagePage]);

  const selectTriageCategory = (decision: 'ALL' | ReviewTriageDecision) => {
    if (triageShowItems && triageDecisionFilter === decision && decision !== 'ALL') {
      setTriageDecisionFilter('ALL');
    } else {
      setTriageDecisionFilter(decision);
      setTriageShowItems(true);
    }
    setTriagePage(1);
  };

  return (
    <div className="space-y-5">
      <PageHeader
        title={t('common.reviewQueue')}
        description={t('reviews.resolveCrossRegionTranslations')}
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            {totalUnresolved > 0 ? (
              <>
                <Button
                  variant="primary"
                  size="sm"
                  loading={triageLoading}
                  disabled={triageApplying || clearing}
                  onClick={handleTriagePreview}
                >
                  {!triageLoading && <Sparkles className="size-3.5" />}
                  {triageLoading ? t('reviews.triageScanning') : t('reviews.triageButton')}
                </Button>
                <Button
                  variant="danger-soft"
                  size="sm"
                  loading={clearing}
                  disabled={triageLoading || triageApplying}
                  onClick={handleClearAll}
                >
                  {!clearing && <Trash2 className="size-3.5" />}
                  {clearing
                    ? t('reviews.clearing')
                    : ruleFilter
                      ? t('reviews.clearRuleReMatch')
                      : t('reviews.clearQueueReMatch')}
                </Button>
              </>
            ) : (
              <Pill tone="success">{t('reviews.queueClear')}</Pill>
            )}
          </div>
        }
      />

      {/* 3-Bucket Tabs */}
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <div
          role="tablist"
          className="inline-flex items-center gap-1 rounded-xl bg-slate-100 dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 p-1 flex-wrap"
        >
          {bucketTabs.map((tab) => {
            const Icon = tab.icon;
            const active = activeBucket === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveBucket(tab.id)}
                className={cn(
                  'inline-flex items-center gap-2 rounded-lg px-3 py-1.5 text-xs font-medium transition-all cursor-pointer',
                  active
                    ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs'
                    : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200',
                )}
              >
                <Icon className="size-3.5 shrink-0" />
                <span>{tab.label}</span>
                <span
                  className={cn(
                    'inline-flex items-center justify-center min-w-[20px] h-5 px-1.5 rounded-full text-[11px] font-mono tabular-nums',
                    tab.badgeTone,
                  )}
                >
                  {tab.count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-zinc-400">
          <Button
            variant="ghost"
            size="xs"
            disabled={loadingList}
            onClick={() => void loadList()}
            title={t('common.refresh')}
          >
            <RefreshCw className={cn('size-3.5', loadingList && 'animate-spin')} />
            {t('common.refresh')}
          </Button>
        </div>
      </div>

      {/* AI Triage Dry-Run Preview Card */}
      {triagePreview && (
        <Card className="border-blue-200 dark:border-blue-800/80 bg-blue-50/40 dark:bg-blue-950/20 overflow-hidden">
          <div className="px-4 py-3.5 sm:px-5 space-y-3">
            <div className="flex items-start justify-between gap-3 flex-wrap">
              <div className="space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <Sparkles className="size-4 text-blue-600 dark:text-blue-400 shrink-0" />
                  <span className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                    {t('reviews.triagePreviewTitle', { scanned: triagePreview.scanned })}
                  </span>
                  {triagePreview.aiUsed && triagePreview.aiModel ? (
                    <Pill tone="info" mono>
                      AI · {triagePreview.aiModel}
                    </Pill>
                  ) : (
                    <Pill tone="neutral">{t('reviews.triageRuleOnlyBadge')}</Pill>
                  )}
                </div>
                <p className="text-xs text-slate-500 dark:text-zinc-400">
                  {t('reviews.triagePreviewDesc')}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setTriagePreview(null)}
                aria-label={t('common.close')}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-zinc-300 p-1 rounded-md cursor-pointer"
              >
                <X className="size-4" />
              </button>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <button
                type="button"
                onClick={() => selectTriageCategory('AUTO_APPROVE')}
                className={cn(
                  'rounded-lg bg-white dark:bg-zinc-900 border px-3 py-2 text-left transition-all cursor-pointer hover:border-emerald-400',
                  triageShowItems && triageDecisionFilter === 'AUTO_APPROVE'
                    ? 'border-emerald-500 ring-2 ring-emerald-500/20'
                    : 'border-emerald-200/80 dark:border-emerald-900/60',
                )}
              >
                <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                  {t('reviews.triageStatApprove')}
                </div>
                <div className="text-lg font-semibold font-mono text-emerald-600 dark:text-emerald-400 tabular-nums">
                  {triagePreview.autoApproveCount}
                </div>
              </button>
              <button
                type="button"
                onClick={() => selectTriageCategory('AUTO_RESOLVE_DEGRADED')}
                className={cn(
                  'rounded-lg bg-white dark:bg-zinc-900 border px-3 py-2 text-left transition-all cursor-pointer hover:border-blue-400',
                  triageShowItems && triageDecisionFilter === 'AUTO_RESOLVE_DEGRADED'
                    ? 'border-blue-500 ring-2 ring-blue-500/20'
                    : 'border-blue-200/80 dark:border-blue-900/60',
                )}
              >
                <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                  {t('reviews.triageStatDegraded')}
                </div>
                <div className="text-lg font-semibold font-mono text-blue-600 dark:text-blue-400 tabular-nums">
                  {triagePreview.autoResolveDegradedCount}
                </div>
              </button>
              <button
                type="button"
                onClick={() => selectTriageCategory('AUTO_ARCHIVE_UNMATCHED')}
                className={cn(
                  'rounded-lg bg-white dark:bg-zinc-900 border px-3 py-2 text-left transition-all cursor-pointer hover:border-amber-400',
                  triageShowItems && triageDecisionFilter === 'AUTO_ARCHIVE_UNMATCHED'
                    ? 'border-amber-500 ring-2 ring-amber-500/20'
                    : 'border-amber-200/80 dark:border-amber-900/60',
                )}
              >
                <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                  {t('reviews.triageStatArchive')}
                </div>
                <div className="text-lg font-semibold font-mono text-amber-600 dark:text-amber-400 tabular-nums">
                  {triagePreview.autoArchiveUnmatchedCount}
                </div>
              </button>
              <button
                type="button"
                onClick={() => selectTriageCategory('KEEP_FOR_HUMAN')}
                className={cn(
                  'rounded-lg bg-white dark:bg-zinc-900 border px-3 py-2 text-left transition-all cursor-pointer hover:border-slate-400',
                  triageShowItems && triageDecisionFilter === 'KEEP_FOR_HUMAN'
                    ? 'border-slate-500 ring-2 ring-slate-500/20'
                    : 'border-slate-200 dark:border-zinc-800',
                )}
              >
                <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                  {t('reviews.triageStatHuman')}
                </div>
                <div className="text-lg font-semibold font-mono text-slate-800 dark:text-zinc-200 tabular-nums">
                  {triagePreview.keepForHumanCount}
                </div>
              </button>
            </div>

            {triagePreview.items.length > 0 && (
              <div className="space-y-2">
                <button
                  type="button"
                  onClick={() => setTriageShowItems((prev) => !prev)}
                  className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                >
                  {triageShowItems
                    ? t('reviews.triageHideDetails')
                    : t('reviews.triageShowDetails', { count: triagePreview.items.length })}
                </button>
                {triageShowItems && (
                  <div className="rounded-lg border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden">
                    <div className="px-3 py-2 border-b border-slate-100 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/40 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        {(
                          [
                            { key: 'ALL', label: t('reviews.triageFilterAll'), count: triagePreview.items.length },
                            {
                              key: 'AUTO_APPROVE',
                              label: t('reviews.triageDecision.AUTO_APPROVE'),
                              count: triagePreview.autoApproveCount,
                            },
                            {
                              key: 'AUTO_RESOLVE_DEGRADED',
                              label: t('reviews.triageDecision.AUTO_RESOLVE_DEGRADED'),
                              count: triagePreview.autoResolveDegradedCount,
                            },
                            {
                              key: 'AUTO_ARCHIVE_UNMATCHED',
                              label: t('reviews.triageDecision.AUTO_ARCHIVE_UNMATCHED'),
                              count: triagePreview.autoArchiveUnmatchedCount,
                            },
                            {
                              key: 'KEEP_FOR_HUMAN',
                              label: t('reviews.triageDecision.KEEP_FOR_HUMAN'),
                              count: triagePreview.keepForHumanCount,
                            },
                          ] as Array<{ key: 'ALL' | ReviewTriageDecision; label: string; count: number }>
                        ).map((opt) => {
                          const active = triageDecisionFilter === opt.key;
                          return (
                            <button
                              key={opt.key}
                              type="button"
                              onClick={() => {
                                setTriageDecisionFilter(opt.key);
                                setTriagePage(1);
                              }}
                              className={cn(
                                'px-2 py-0.5 rounded-md text-[11px] font-medium border transition-colors cursor-pointer',
                                active
                                  ? 'bg-blue-600 text-white border-blue-600'
                                  : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-zinc-800 hover:border-blue-400',
                              )}
                            >
                              {opt.label} ({opt.count})
                            </button>
                          );
                        })}
                      </div>
                      <div className="relative w-full sm:w-56 shrink-0">
                        <Search className="size-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                        <Input
                          size="sm"
                          value={triageSearch}
                          onChange={(e) => {
                            setTriageSearch(e.target.value);
                            setTriagePage(1);
                          }}
                          placeholder={t('reviews.triageSearchPlaceholder')}
                          className="pl-8"
                        />
                      </div>
                    </div>

                    {triagePagedItems.length === 0 ? (
                      <div className="px-3 py-6 text-center text-xs text-slate-400 dark:text-zinc-500">
                        {t('reviews.triageNoMatches')}
                      </div>
                    ) : (
                      <div className="divide-y divide-slate-100 dark:divide-zinc-800 max-h-96 overflow-y-auto">
                        {triagePagedItems.map((row) => (
                          <div
                            key={row.reviewId}
                            className="px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 text-xs"
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <Pill tone={getTriageDecisionTone(row.decision)}>
                                  {t(`reviews.triageDecision.${row.decision}` as TranslationKey)}
                                </Pill>
                                <span className="font-medium text-slate-900 dark:text-zinc-100 truncate">
                                  {row.sourceTitle}
                                </span>
                                <span className="text-slate-400 dark:text-zinc-500 truncate">
                                  {row.sourceArtists.join(' / ')}
                                </span>
                                {row.candidateTitle && (
                                  <>
                                    <ArrowRight className="size-3 text-slate-400 shrink-0" />
                                    <span className="text-slate-700 dark:text-zinc-300 truncate">
                                      {row.candidateTitle}
                                      {row.candidateArtists?.length
                                        ? ` · ${row.candidateArtists.join(' / ')}`
                                        : ''}
                                    </span>
                                  </>
                                )}
                              </div>
                              <div className="text-[11px] text-slate-400 dark:text-zinc-500 mt-0.5 truncate">
                                {localizeMatchReason(row.reason, isEn)}
                              </div>
                            </div>
                            <span className="font-mono text-[11px] text-slate-400 dark:text-zinc-500 shrink-0">
                              {Math.round(row.confidence * 100)}%
                            </span>
                          </div>
                        ))}
                      </div>
                    )}

                    {triageTotalPages > 1 && (
                      <div className="px-3 py-2 border-t border-slate-100 dark:border-zinc-800 bg-slate-50/50 dark:bg-zinc-950/30 flex items-center justify-between gap-2 text-xs text-slate-500 dark:text-zinc-400">
                        <span>
                          {t('reviews.triagePageSummary', {
                            total: triageFilteredItems.length,
                            page: safeTriagePage,
                            pages: triageTotalPages,
                          })}
                        </span>
                        <div className="flex items-center gap-1.5">
                          <Button
                            variant="secondary"
                            size="xs"
                            disabled={safeTriagePage <= 1}
                            onClick={() => setTriagePage((p) => Math.max(1, p - 1))}
                          >
                            <ChevronLeft className="size-3.5" />
                            {t('common.prevPage')}
                          </Button>
                          <Button
                            variant="secondary"
                            size="xs"
                            disabled={safeTriagePage >= triageTotalPages}
                            onClick={() => setTriagePage((p) => Math.min(triageTotalPages, p + 1))}
                          >
                            {t('common.nextPage')}
                            <ChevronRight className="size-3.5" />
                          </Button>
                        </div>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-1">
              <Button
                variant="secondary"
                size="sm"
                disabled={triageApplying}
                onClick={() => setTriagePreview(null)}
              >
                {t('common.cancel')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                loading={triageApplying}
                disabled={triageTotalActionable === 0}
                onClick={handleTriageApply}
              >
                {!triageApplying && <Check className="size-3.5" />}
                {triageApplying
                  ? t('reviews.triageApplying')
                  : t('reviews.triageApplyButton', { count: triageTotalActionable })}
              </Button>
            </div>
          </div>
        </Card>
      )}

      {/* Filter + Sort + Batch Actions Bar */}
      <Card className="px-4 py-3 sm:px-5">
        <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5">
          <div className="sm:col-span-3">
            <Select
              size="sm"
              value={ruleFilter}
              onChange={(e) => setRuleFilter(e.target.value)}
            >
              <option value="">{t('reviews.allSyncRulesShort')}</option>
              {rules.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </Select>
          </div>
          <div className="sm:col-span-2">
            <Select
              size="sm"
              value={reasonFilter}
              onChange={(e) => setReasonFilter(e.target.value)}
            >
              <option value="">{t('reviews.allReasons')}</option>
              <option value="LOW_CONFIDENCE">{t(REASON_CONFIG.LOW_CONFIDENCE.key)}</option>
              <option value="VERSION_DEGRADED">{t(REASON_CONFIG.VERSION_DEGRADED.key)}</option>
              <option value="STRICT_MISMATCH">{t(REASON_CONFIG.STRICT_MISMATCH.key)}</option>
              <option value="NOT_FOUND">{t(REASON_CONFIG.NOT_FOUND.key)}</option>
            </Select>
          </div>
          <div className="sm:col-span-2">
            <Select
              size="sm"
              value={sort}
              onChange={(e) => setSort(e.target.value as ReviewSort)}
            >
              <option value="score_desc">{t('reviews.sort.scoreDesc')}</option>
              <option value="score_asc">{t('reviews.sort.scoreAsc')}</option>
              <option value="newest">{t('reviews.sort.createdDesc')}</option>
              <option value="oldest">{t('reviews.sort.createdAsc')}</option>
            </Select>
          </div>
          <div className="sm:col-span-5 relative">
            <Search className="size-3.5 text-slate-400 dark:text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <Input
              size="sm"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder={t('reviews.searchTitleArtistOr')}
              className="pl-8"
            />
          </div>
        </div>

        {/* Batch Selection & Quick Actions (Unresolved buckets only) */}
        {!isResolvedBucket && items.length > 0 && (
          <div className="mt-3 pt-3 border-t border-slate-200/80 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2 flex-wrap">
              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-zinc-300 cursor-pointer select-none">
                <input
                  ref={selectAllCheckboxRef}
                  type="checkbox"
                  checked={allPageSelected}
                  onChange={toggleSelectAllPage}
                  disabled={batchBusyAction !== null}
                  className="rounded border-slate-300 dark:border-zinc-600 text-blue-600 focus:ring-blue-500 cursor-pointer"
                />
                <span>
                  {t('reviews.selectAllPage', { count: items.length })}
                </span>
              </label>

              {highScorePageIds.length > 0 && (
                <button
                  type="button"
                  disabled={batchBusyAction !== null}
                  onClick={() => setSelectedIds(highScorePageIds)}
                  className="text-[11.5px] px-2 py-1 rounded-md border border-emerald-200 dark:border-emerald-800/80 bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300 hover:border-emerald-300 dark:hover:border-emerald-700 transition-colors cursor-pointer disabled:opacity-50"
                >
                  {t('reviews.select', {
                    minApprovePct,
                    highScoreFilteredIdsLength: highScorePageIds.length,
                  })}
                </button>
              )}

              {withCandidatePageIds.length > 0 && (
                <button
                  type="button"
                  disabled={batchBusyAction !== null}
                  onClick={() => setSelectedIds(withCandidatePageIds)}
                  className="text-[11.5px] px-2 py-1 rounded-md border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:border-blue-300 dark:hover:border-blue-700 hover:text-blue-600 dark:hover:text-blue-400 transition-colors cursor-pointer disabled:opacity-50"
                >
                  {t('reviews.withCandidates', { value: withCandidatePageIds.length })}
                </button>
              )}

              {noCandidatePageIds.length > 0 && (
                <button
                  type="button"
                  disabled={batchBusyAction !== null}
                  onClick={() => setSelectedIds(noCandidatePageIds)}
                  className="text-[11.5px] px-2 py-1 rounded-md border border-slate-200 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:border-blue-300 dark:hover:border-blue-700 hover:text-blue-600 dark:hover:text-blue-400 transition-colors cursor-pointer disabled:opacity-50"
                >
                  {t('reviews.noCandidates', {
                    noCandidateFilteredIdsLength: noCandidatePageIds.length,
                  })}
                </button>
              )}

              {selectedInPage.length > 0 && (
                <button
                  type="button"
                  disabled={batchBusyAction !== null}
                  onClick={() => setSelectedIds([])}
                  className="text-[11.5px] text-slate-400 dark:text-zinc-500 hover:text-slate-700 dark:hover:text-zinc-300 cursor-pointer disabled:opacity-50"
                >
                  {t('common.clearSelection')}
                </button>
              )}
            </div>

            {selectedInPage.length > 0 ? (
              <div className="flex items-center gap-2 flex-wrap">
                <Pill tone="info" mono>
                  {t('common.selected', { selectedInFilteredLength: selectedInPage.length })}
                </Pill>
                {selectedWithCandidateIds.length > 0 && (
                  <Button
                    variant="primary"
                    size="xs"
                    loading={batchBusyAction === 'select_top_candidate'}
                    disabled={batchBusyAction !== null && batchBusyAction !== 'select_top_candidate'}
                    onClick={() => handleBatchResolve('select_top_candidate')}
                  >
                    {batchBusyAction !== 'select_top_candidate' && <Check className="size-3.5" />}
                    {batchBusyAction === 'select_top_candidate'
                      ? t('reviews.approving')
                      : t('reviews.approveTop', { value: selectedWithCandidateIds.length })}
                  </Button>
                )}
                <Button
                  variant="danger-soft"
                  size="xs"
                  loading={batchBusyAction === 'ignore'}
                  disabled={batchBusyAction !== null && batchBusyAction !== 'ignore'}
                  onClick={() => handleBatchResolve('ignore')}
                >
                  {batchBusyAction !== 'ignore' && <XCircle className="size-3.5" />}
                  {batchBusyAction === 'ignore'
                    ? t('reviews.ignoring')
                    : t('reviews.ignore', { selectedInFilteredLength: selectedInPage.length })}
                </Button>
              </div>
            ) : (
              <div className="flex items-center gap-2 flex-wrap">
                <div className="w-[120px]">
                  <Select
                    size="sm"
                    value={String(minApprovePct)}
                    onChange={(e) => setMinApprovePct(Number(e.target.value) || 80)}
                    disabled={batchBusyAction !== null}
                    aria-label={t('reviews.autoApproveMatchScore')}
                  >
                    <option value="90">{t('reviews.score90')}</option>
                    <option value="85">{t('reviews.score85')}</option>
                    <option value="80">{t('reviews.score80')}</option>
                    <option value="75">{t('reviews.score75')}</option>
                  </Select>
                </div>
                <Button
                  variant="primary"
                  size="xs"
                  loading={batchBusyAction === 'approve_threshold'}
                  disabled={
                    highScorePageIds.length === 0 ||
                    (batchBusyAction !== null && batchBusyAction !== 'approve_threshold')
                  }
                  onClick={handleApproveByThreshold}
                  title={t('reviews.approveAllItemsIn', { minApprovePct })}
                >
                  {batchBusyAction !== 'approve_threshold' && <Check className="size-3.5" />}
                  {batchBusyAction === 'approve_threshold'
                    ? t('reviews.approving2')
                    : t('reviews.approve', {
                        minApprovePct,
                        highScoreFilteredIdsLength: highScorePageIds.length,
                      })}
                </Button>
              </div>
            )}
          </div>
        )}

        {/* Compact keyboard hint bar */}
        {!isResolvedBucket && items.length > 0 && (
          <div className="mt-2.5 pt-2 border-t border-slate-100 dark:border-zinc-800/70 hidden md:flex items-center justify-between gap-2 text-[11px] text-slate-400 dark:text-zinc-500">
            <div className="flex items-center gap-1.5">
              <Keyboard className="size-3.5 shrink-0" />
              <span>{t('reviews.keyboardHint')}</span>
            </div>
            <span className="font-mono tabular-nums">
              {t('reviews.paginationSummary', { page, totalPages, total })}
            </span>
          </div>
        )}
      </Card>

      {/* Main List */}
      {loadingList && !listData ? (
        <Card className="py-12 flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-zinc-400">
          <Loader2 className="size-4 animate-spin" />
          <span>{t('common.loading')}</span>
        </Card>
      ) : items.length === 0 ? (
        ruleFilter || reasonFilter || debouncedSearch ? (
          <EmptyState
            compact
            icon={<Search className="size-5" />}
            title={t('reviews.noMatchingReviewItems')}
            description={t('reviews.tryChangingTheSync')}
            action={
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setRuleFilter('');
                  setReasonFilter('');
                  setSearchInput('');
                }}
              >
                {t('common.resetFilters')}
              </Button>
            }
          />
        ) : (
          <EmptyState
            icon={<CheckCircle2 className="size-5" />}
            title={
              activeBucket === 'actionable'
                ? t('reviews.emptyActionableTitle')
                : activeBucket === 'unmatched'
                  ? t('reviews.emptyUnmatchedTitle')
                  : t('reviews.emptyResolvedTitle')
            }
            description={
              activeBucket === 'actionable'
                ? t('reviews.emptyActionableDesc')
                : activeBucket === 'unmatched'
                  ? t('reviews.emptyUnmatchedDesc')
                  : t('reviews.emptyResolvedDesc')
            }
          />
        )
      ) : (
        <div className={cn('space-y-4 transition-opacity', loadingList && 'opacity-65')}>
          {reviewGroups.map((group, groupIdx) => {
            const isMerged = group.items.length > 1;
            const preferredId = activeGroupItemId[group.key];
            const item = group.items.find((it) => it.id === preferredId) ?? group.items[0]!;
            const reasonCfg =
              item.reason in REASON_CONFIG ? REASON_CONFIG[item.reason as KnownReason] : undefined;
            const reasonMeta = reasonCfg
              ? { label: t(reasonCfg.key), tone: reasonCfg.tone }
              : { label: item.reason, tone: 'warning' as SemanticTone };
            const rule = ruleMap.get(item.ruleId);
            const targetPlatform =
              item.direction === 'REVERSE' ? rule?.sourcePlatform : rule?.targetPlatform;
            const targetPlaylistName =
              item.direction === 'REVERSE' ? rule?.sourcePlaylistName : rule?.targetPlaylistName;
            const isSearchOpen = searchOpenFor === item.id;
            const isBusy =
              group.items.some((it) => busyId === it.id) ||
              batchBusyAction !== null ||
              triageApplying;
            const selectedInGroupCount = group.items.filter((it) => selectedSet.has(it.id)).length;
            const isSelected = selectedInGroupCount === group.items.length;
            const isIndeterminate =
              selectedInGroupCount > 0 && selectedInGroupCount < group.items.length;
            const isFocused = !isResolvedBucket && focusedIndex === groupIdx;

            const uniqueTargetPlatforms = Array.from(
              new Set(
                group.items
                  .map((it) => {
                    const r = ruleMap.get(it.ruleId);
                    return it.direction === 'REVERSE' ? r?.sourcePlatform : r?.targetPlatform;
                  })
                  .filter((p): p is NonNullable<typeof p> => Boolean(p)),
              ),
            );

            return (
              <div
                key={group.key}
                onClick={() => {
                  if (!isResolvedBucket) setFocusedIndex(groupIdx);
                }}
              >
              <Card
                className={cn(
                  'transition-colors',
                  (isSelected || isIndeterminate) &&
                    'border-blue-400/80 dark:border-blue-500/70 ring-1 ring-blue-500/15',
                  isFocused &&
                    !isSelected &&
                    !isIndeterminate &&
                    'border-blue-300/80 dark:border-blue-700/70 ring-2 ring-blue-500/10',
                )}
              >
                {/* Item / Merged Group Header */}
                <div className="px-4 py-3 sm:px-5 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3">
                  <div className="flex items-center gap-2 flex-wrap min-w-0">
                    {!isResolvedBucket && (
                      <input
                        type="checkbox"
                        checked={isSelected}
                        ref={(el) => {
                          if (el) el.indeterminate = isIndeterminate;
                        }}
                        disabled={batchBusyAction !== null}
                        onChange={() => {}}
                        onClick={(e) => {
                          e.stopPropagation();
                          toggleSelectGroup(groupIdx, e.shiftKey);
                        }}
                        aria-label={t('reviews.select2', {
                          sourceTrackTitle: item.sourceTrack.title,
                        })}
                        className="rounded border-slate-300 dark:border-zinc-600 text-blue-600 focus:ring-blue-500 cursor-pointer shrink-0"
                      />
                    )}
                    {isMerged ? (
                      <>
                        <span className="text-sm font-medium text-slate-900 dark:text-zinc-100 truncate max-w-[260px]">
                          {group.sourceTrack.title}
                        </span>
                        <PlatformBadge platform={group.sourceTrack.platform} />
                        {uniqueTargetPlatforms.length > 0 && (
                          <>
                            <ArrowRight className="size-3 text-slate-400 dark:text-zinc-500 shrink-0" />
                            <div className="inline-flex items-center gap-1.5 flex-wrap">
                              {uniqueTargetPlatforms.map((plat) => (
                                <PlatformBadge key={plat} platform={plat} />
                              ))}
                            </div>
                          </>
                        )}
                        <Pill tone="info">
                          <Layers className="size-3" />
                          {t('reviews.mergedTargetsBadge', { count: group.items.length })}
                        </Pill>
                      </>
                    ) : (
                      <>
                        <span className="text-sm font-medium text-slate-900 dark:text-zinc-100 truncate">
                          {item.ruleName}
                        </span>
                        <PlatformBadge platform={item.sourceTrack.platform} />
                        {targetPlatform && (
                          <>
                            <ArrowRight className="size-3 text-slate-400 dark:text-zinc-500 shrink-0" />
                            <PlatformBadge platform={targetPlatform} />
                          </>
                        )}
                        {item.direction === 'REVERSE' && (
                          <Pill tone="info">{t('reviews.reverseBA')}</Pill>
                        )}
                        <Pill tone={reasonMeta.tone}>{reasonMeta.label}</Pill>
                      </>
                    )}
                    {isResolvedBucket && <Pill tone="success">{t('reviews.bucket.resolved')}</Pill>}
                  </div>

                  {!isResolvedBucket && (
                    <div className="flex items-center gap-2 shrink-0">
                      {!isMerged && (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (isSearchOpen) {
                              setSearchOpenFor(null);
                              setManualSearchedFor(null);
                              setManualError(null);
                            } else {
                              setSearchOpenFor(item.id);
                              setManualQuery(
                                `${item.sourceTrack.title} ${item.sourceTrack.artists[0] ?? ''}`,
                              );
                              setManualResults([]);
                              setManualSearchedFor(null);
                              setManualError(null);
                            }
                          }}
                        >
                          <Search className="size-3.5" />
                          {isSearchOpen ? t('reviews.hideSearch') : t('reviews.searchTarget')}
                        </Button>
                      )}

                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={isBusy}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (isMerged) {
                            void handleIgnoreGroup(group.items);
                          } else {
                            void handleIgnore(item.id);
                          }
                        }}
                        className="text-slate-500 dark:text-zinc-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50"
                      >
                        <XCircle className="size-3.5" />
                        {isMerged
                          ? t('reviews.ignoreAllTargets', { count: group.items.length })
                          : t('reviews.ignore2')}
                      </Button>
                    </div>
                  )}
                </div>

                {/* Item Body */}
                <div className="p-4 sm:p-5 grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
                  {/* Source Track Panel */}
                  <div className="lg:col-span-4 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 p-4 flex flex-col gap-3">
                    <div className="space-y-3">
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-xs font-medium text-slate-500 dark:text-zinc-400">
                            {t('common.sourceTrack')}
                          </span>
                          <PlatformBadge platform={item.sourceTrack.platform} />
                          <VersionBadge version={item.sourceTrack.versionType} />
                        </div>
                        <div className="flex items-center gap-1">
                          {item.sourceTrack.previewUrl && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                toggleAudioPreview(
                                  `src-${item.id}`,
                                  item.sourceTrack.previewUrl!,
                                );
                              }}
                              title={t('reviews.playPreview')}
                              className="inline-flex items-center justify-center size-7 rounded-md border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:text-blue-600 dark:hover:text-blue-400 cursor-pointer"
                            >
                              {playingAudioKey === `src-${item.id}` ? (
                                <Pause className="size-3.5" />
                              ) : (
                                <Play className="size-3.5" />
                              )}
                            </button>
                          )}
                          <TrackOpenLinks track={item.sourceTrack} />
                        </div>
                      </div>

                      <div className="space-y-1">
                        <div className="text-sm font-medium text-slate-900 dark:text-zinc-100 break-words">
                          {item.sourceTrack.title}
                        </div>
                        {item.sourceTrack.subtitle && (
                          <div className="text-xs text-amber-600 dark:text-amber-400">
                            {item.sourceTrack.subtitle}
                          </div>
                        )}
                        <div className="text-[13px] text-slate-600 dark:text-zinc-300">
                          {item.sourceTrack.artists.join(' / ')}
                        </div>
                      </div>

                      {item.matchReason && (
                        <div
                          className={cn(
                            'rounded-md border px-2.5 py-2 text-xs leading-relaxed break-words',
                            reasonMeta.tone === 'error'
                              ? 'bg-rose-50/80 dark:bg-rose-950/30 border-rose-200/80 dark:border-rose-900/50 text-rose-800 dark:text-rose-200'
                              : reasonMeta.tone === 'warning'
                                ? 'bg-amber-50/80 dark:bg-amber-950/30 border-amber-200/80 dark:border-amber-900/50 text-amber-900 dark:text-amber-200'
                                : 'bg-blue-50/70 dark:bg-blue-950/30 border-blue-200/70 dark:border-blue-900/50 text-blue-900 dark:text-blue-200',
                          )}
                        >
                          <span className="font-medium opacity-80">
                            {t('reviews.matchNote')}
                          </span>
                          {localizeMatchReason(item.matchReason, isEn)}
                        </div>
                      )}

                      <dl className="pt-2.5 border-t border-slate-200 dark:border-zinc-800 space-y-1.5 text-xs">
                        <div className="flex items-baseline justify-between gap-3">
                          <dt className="text-slate-400 dark:text-zinc-500 shrink-0">
                            {t('common.album')}
                          </dt>
                          <dd className="text-slate-700 dark:text-zinc-300 text-right truncate">
                            {item.sourceTrack.album ?? t('reviews.unknown')}
                          </dd>
                        </div>
                        <div className="flex items-baseline justify-between gap-3">
                          <dt className="text-slate-400 dark:text-zinc-500 shrink-0">
                            {t('common.duration')}
                          </dt>
                          <dd className="font-mono text-slate-700 dark:text-zinc-300">
                            {formatDuration(item.sourceTrack.durationMs)}
                          </dd>
                        </div>
                        {item.sourceTrack.releaseDate && (
                          <div className="flex items-baseline justify-between gap-3">
                            <dt className="text-slate-400 dark:text-zinc-500 shrink-0">
                              {t('reviews.releaseYear')}
                            </dt>
                            <dd className="font-mono text-slate-700 dark:text-zinc-300">
                              {item.sourceTrack.releaseDate.slice(0, 4)}
                            </dd>
                          </div>
                        )}
                        {item.sourceTrack.isrc && (
                          <div className="flex items-baseline justify-between gap-3">
                            <dt className="text-slate-400 dark:text-zinc-500 shrink-0">ISRC</dt>
                            <dd className="font-mono text-slate-700 dark:text-zinc-300">
                              {item.sourceTrack.isrc}
                            </dd>
                          </div>
                        )}
                      </dl>
                    </div>
                  </div>

                  {/* Candidates & Manual Search */}
                  <div className="lg:col-span-8 min-w-0 space-y-3">
                    {/* Merged Multi-Target Switcher (shown only when same source song appears in 2+ rules) */}
                    {isMerged && (
                      <div className="flex flex-wrap items-center gap-1.5 p-1 rounded-xl bg-slate-100/90 dark:bg-zinc-950 border border-slate-200/80 dark:border-zinc-800">
                        {group.items.map((subItem, subIdx) => {
                          const subRule = ruleMap.get(subItem.ruleId);
                          const subTargetPlatform =
                            subItem.direction === 'REVERSE'
                              ? subRule?.sourcePlatform
                              : subRule?.targetPlatform;
                          const subPlaylistName =
                            subItem.direction === 'REVERSE'
                              ? subRule?.sourcePlaylistName
                              : subRule?.targetPlaylistName;
                          const subActive = subItem.id === item.id;
                          const topPct =
                            subItem.candidates.length > 0
                              ? `${Math.round((subItem.candidates[0]?.score ?? 0) * 100)}%`
                              : t('reviews.noCandidatesShort');
                          return (
                            <button
                              key={subItem.id}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setActiveGroupItemId((prev) => ({
                                  ...prev,
                                  [group.key]: subItem.id,
                                }));
                              }}
                              className={cn(
                                'inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium transition-colors cursor-pointer max-w-full',
                                subActive
                                  ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs ring-1 ring-blue-500/35'
                                  : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200 hover:bg-white/60 dark:hover:bg-zinc-800/50',
                              )}
                            >
                              {subTargetPlatform && (
                                <PlatformLogo platform={subTargetPlatform} className="size-3.5 shrink-0" />
                              )}
                              <span className="truncate max-w-[160px]">
                                {subRule?.name ?? subItem.ruleName}
                                {group.items.filter((x) => x.ruleId === subItem.ruleId).length > 1
                                  ? ` #${subIdx + 1}`
                                  : ''}
                              </span>
                              {subPlaylistName && (
                                <span className="hidden sm:inline text-[11px] text-slate-400 dark:text-zinc-500 truncate max-w-[110px]">
                                  · {subPlaylistName}
                                </span>
                              )}
                              <span
                                className={cn(
                                  'px-1.5 py-0.5 rounded-full text-[10.5px] font-mono tabular-nums shrink-0',
                                  subItem.candidates.length > 0
                                    ? 'bg-slate-100 dark:bg-zinc-900 text-slate-600 dark:text-zinc-300'
                                    : 'bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300',
                                )}
                              >
                                {topPct}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="flex items-center gap-2 flex-wrap min-w-0">
                        <span className="text-xs font-medium text-slate-500 dark:text-zinc-400">
                          {t('reviews.target')}
                        </span>
                        {targetPlatform && <PlatformBadge platform={targetPlatform} />}
                        {targetPlaylistName && (
                          <span className="text-xs text-slate-400 dark:text-zinc-500 truncate">
                            {targetPlaylistName}
                          </span>
                        )}
                        {isMerged && <Pill tone={reasonMeta.tone}>{reasonMeta.label}</Pill>}
                        <span className="text-xs font-medium text-slate-500 dark:text-zinc-400">
                          {t('reviews.topCandidates', {
                            candidatesLength: item.candidates.length,
                          })}
                        </span>
                      </div>

                      {isMerged && !isResolvedBucket && (
                        <div className="flex items-center gap-1.5 shrink-0">
                          <Button
                            variant="secondary"
                            size="xs"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (isSearchOpen) {
                                setSearchOpenFor(null);
                                setManualSearchedFor(null);
                                setManualError(null);
                              } else {
                                setSearchOpenFor(item.id);
                                setManualQuery(
                                  `${item.sourceTrack.title} ${item.sourceTrack.artists[0] ?? ''}`,
                                );
                                setManualResults([]);
                                setManualSearchedFor(null);
                                setManualError(null);
                              }
                            }}
                          >
                            <Search className="size-3" />
                            {isSearchOpen ? t('reviews.hideSearch') : t('reviews.searchTarget')}
                          </Button>
                          <Button
                            variant="ghost"
                            size="xs"
                            disabled={isBusy}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleIgnore(item.id);
                            }}
                            className="text-slate-500 dark:text-zinc-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50"
                          >
                            <XCircle className="size-3" />
                            {t('reviews.ignoreThisTarget')}
                          </Button>
                        </div>
                      )}
                    </div>

                    {item.selectedTargetTrack && isResolvedBucket && (
                      <div className="rounded-lg border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/50 dark:bg-emerald-950/20 px-3.5 py-2.5 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-[11px] font-medium text-emerald-700 dark:text-emerald-300">
                            {t('reviews.resolvedTargetLabel')}
                          </div>
                          <div className="text-[13px] font-medium text-slate-900 dark:text-zinc-100 truncate">
                            {item.selectedTargetTrack.title} ·{' '}
                            {item.selectedTargetTrack.artists.join(' / ')}
                          </div>
                        </div>
                        <TrackOpenLinks track={item.selectedTargetTrack} />
                      </div>
                    )}

                    {item.candidates.length === 0 ? (
                      <div className="rounded-lg border border-dashed border-slate-300 dark:border-zinc-700 bg-slate-50 dark:bg-zinc-950/60 px-4 py-6 text-center text-xs text-slate-500 dark:text-zinc-400">
                        {t('reviews.noAutomaticCandidatesFound')}
                      </div>
                    ) : (
                      <div className="rounded-lg border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 divide-y divide-slate-200 dark:divide-zinc-800 overflow-hidden">
                        {item.candidates.map((cand, idx) => {
                          const audioKey = `cand-${item.id}-${idx}`;
                          const embedKey = `embed-${item.id}-${idx}`;
                          const embedUrl = isVideoPlatform(cand.track.platform)
                            ? getVideoEmbedUrl(cand.track)
                            : null;
                          const isEmbedOpen = openEmbedKey === embedKey;
                          const artistState = compareArtists(
                            item.sourceTrack.artists,
                            cand.track,
                            cand.reason,
                          );
                          const primaryArtist = cand.track.artists[0]?.trim() ?? '';
                          const canBlockArtist =
                            !isResolvedBucket &&
                            artistState !== 'match' &&
                            Boolean(primaryArtist);

                          return (
                            <div
                              key={`${cand.track.trackId}-${idx}`}
                              className="px-3.5 py-3 space-y-2.5 hover:bg-slate-50/80 dark:hover:bg-zinc-800/40"
                            >
                              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                                <div className="flex items-start gap-2.5 min-w-0 flex-1">
                                  <span className="inline-flex items-center justify-center min-w-[20px] h-5 px-1 rounded bg-slate-100 dark:bg-zinc-800 text-[10.5px] font-mono font-medium text-slate-500 dark:text-zinc-400 shrink-0 mt-0.5 tabular-nums">
                                    {idx + 1}
                                  </span>
                                  <div className="min-w-0 flex-1 space-y-1.5">
                                    <div className="flex items-center gap-x-2 gap-y-1 flex-wrap">
                                      <span className="text-[13px] font-medium text-slate-900 dark:text-zinc-100 break-words leading-snug">
                                        {cand.track.title}
                                      </span>
                                      <VersionBadge version={cand.versionType} />
                                      <Pill tone={getScoreTone(cand.score)} mono>
                                        {t('reviews.match', {
                                          value: (cand.score * 100).toFixed(0),
                                        })}
                                      </Pill>
                                      <span className="text-[11.5px] text-slate-400 dark:text-zinc-500 font-mono">
                                        {formatDuration(cand.track.durationMs)}
                                      </span>
                                    </div>

                                    <div className="text-xs text-slate-500 dark:text-zinc-400 truncate">
                                      {cand.track.artists.join(' / ')}
                                      {cand.track.album ? ` · ${cand.track.album}` : ''}
                                    </div>

                                    {renderCandidateDiffBadges(
                                      item.sourceTrack,
                                      cand,
                                      artistState,
                                      canBlockArtist
                                        ? {
                                            artist: primaryArtist,
                                            disabled: isBusy,
                                            onBlock: () => void handleBlockCandidateArtist(item, idx),
                                          }
                                        : undefined,
                                    )}

                                    {cand.reason && (
                                      <div className="text-[11.5px] text-slate-400 dark:text-zinc-500 leading-relaxed">
                                        {localizeMatchReason(cand.reason, isEn)}
                                      </div>
                                    )}
                                  </div>
                                </div>

                                <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                                  {cand.track.previewUrl && (
                                    <Button
                                      variant="ghost"
                                      size="xs"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        toggleAudioPreview(audioKey, cand.track.previewUrl!);
                                      }}
                                      title={t('reviews.playPreview')}
                                    >
                                      {playingAudioKey === audioKey ? (
                                        <Pause className="size-3.5 text-blue-600 dark:text-blue-400" />
                                      ) : (
                                        <Play className="size-3.5" />
                                      )}
                                    </Button>
                                  )}
                                  {embedUrl && (
                                    <Button
                                      variant="ghost"
                                      size="xs"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        setOpenEmbedKey((prev) =>
                                          prev === embedKey ? null : embedKey,
                                        );
                                      }}
                                      title={t('reviews.previewVideo')}
                                    >
                                      <Video
                                        className={cn(
                                          'size-3.5',
                                          isEmbedOpen && 'text-blue-600 dark:text-blue-400',
                                        )}
                                      />
                                    </Button>
                                  )}
                                  <TrackOpenLinks track={cand.track} />
                                  {!isResolvedBucket && (
                                    <Button
                                      variant="secondary"
                                      size="sm"
                                      disabled={isBusy}
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        void handleSelectCandidate(item.id, idx);
                                      }}
                                    >
                                      <Check className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                                      {t('reviews.selectAdd')}
                                    </Button>
                                  )}
                                </div>
                              </div>

                              {isEmbedOpen && embedUrl && (
                                <div className="rounded-lg overflow-hidden border border-slate-200 dark:border-zinc-800 bg-black aspect-video max-w-xl">
                                  <iframe
                                    src={embedUrl}
                                    title={cand.track.title}
                                    className="w-full h-full"
                                    allowFullScreen
                                    sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
                                  />
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Inline Manual Search Panel */}
                    {isSearchOpen && !isResolvedBucket && (
                      <div className="rounded-lg border border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950 p-3.5 space-y-3">
                        <div className="text-xs font-medium text-slate-700 dark:text-zinc-300">
                          {t('reviews.searchTargetPlatformCatalog')}
                        </div>
                        <div className="flex items-center gap-2">
                          <Input
                            size="sm"
                            value={manualQuery}
                            onChange={(e) => {
                              setManualQuery(e.target.value);
                              if (manualSearchedFor === item.id) setManualSearchedFor(null);
                              if (manualError) setManualError(null);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void handleManualSearch(item);
                              }
                            }}
                            placeholder={t('reviews.searchByEnglishTitle')}
                          />
                          <Button
                            variant="primary"
                            size="sm"
                            loading={searching}
                            onClick={() => void handleManualSearch(item)}
                          >
                            {!searching && <Search className="size-3.5" />}
                            {searching ? t('reviews.searching') : t('reviews.search')}
                          </Button>
                        </div>

                        {manualError && (
                          <div className="rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
                            {t('reviews.searchFailed')}
                            {manualError}
                          </div>
                        )}

                        {!searching &&
                          !manualError &&
                          manualSearchedFor === item.id &&
                          manualResults.length === 0 && (
                            <div className="rounded-lg border border-dashed border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-3 py-3 text-center text-xs text-slate-500 dark:text-zinc-400">
                              {t('reviews.noMatchingTracksFound')}
                            </div>
                          )}

                        {manualResults.length > 0 && (
                          <div className="rounded-lg border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 divide-y divide-slate-200 dark:divide-zinc-800 max-h-60 overflow-y-auto">
                            {manualResults.map((track) => (
                              <div
                                key={track.trackId}
                                className="px-3 py-2.5 flex items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-zinc-800/50"
                              >
                                <div className="min-w-0 flex-1 space-y-0.5">
                                  <div className="text-[13px] font-medium text-slate-900 dark:text-zinc-100 truncate">
                                    {track.title}
                                  </div>
                                  <div className="text-xs text-slate-500 dark:text-zinc-400 truncate">
                                    {track.artists.join(' / ')} ·{' '}
                                    {track.album ?? t('reviews.unknownAlbum')} ·{' '}
                                    <span className="font-mono">
                                      {formatDuration(track.durationMs)}
                                    </span>
                                  </div>
                                </div>
                                <div className="flex items-center gap-2 shrink-0">
                                  <TrackOpenLinks track={track} />
                                  <Button
                                    variant="secondary"
                                    size="xs"
                                    disabled={isBusy}
                                    onClick={() => void handleManualPick(item.id, track)}
                                  >
                                    <Check className="size-3 text-emerald-600 dark:text-emerald-400" />
                                    {t('reviews.add')}
                                  </Button>
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              </Card>
              </div>
            );
          })}
        </div>
      )}

      {/* Server-Side Pagination Controls */}
      {total > 0 && (
        <Card className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-xs text-slate-500 dark:text-zinc-400">
            <span className="font-mono tabular-nums">
              {t('reviews.paginationSummary', { page, totalPages, total })}
            </span>
            <div className="w-[104px]">
              <Select
                size="sm"
                value={String(pageSize)}
                onChange={(e) => setPageSize(Number(e.target.value) || 20)}
                aria-label={t('reviews.pageSizeLabel')}
              >
                <option value="20">{t('reviews.perPageOption', { size: 20 })}</option>
                <option value="30">{t('reviews.perPageOption', { size: 30 })}</option>
                <option value="50">{t('reviews.perPageOption', { size: 50 })}</option>
                <option value="100">{t('reviews.perPageOption', { size: 100 })}</option>
              </Select>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap">
            <Button
              variant="secondary"
              size="xs"
              disabled={page <= 1 || loadingList}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
            >
              <ChevronLeft className="size-3.5" />
              {t('common.prevPage')}
            </Button>

            {buildPageRange(page, totalPages).map((entry, idx) =>
              entry === 'ellipsis' ? (
                <span
                  key={`ellipsis-${idx}`}
                  className="px-1.5 text-xs text-slate-400 dark:text-zinc-500"
                >
                  …
                </span>
              ) : (
                <button
                  key={entry}
                  type="button"
                  disabled={loadingList}
                  onClick={() => setPage(entry)}
                  className={cn(
                    'min-w-[28px] h-7 px-2 rounded-md text-xs font-mono tabular-nums transition-colors cursor-pointer',
                    entry === page
                      ? 'bg-blue-600 text-white font-semibold'
                      : 'border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:border-blue-400 dark:hover:border-blue-500',
                  )}
                >
                  {entry}
                </button>
              ),
            )}

            <Button
              variant="secondary"
              size="xs"
              disabled={page >= totalPages || loadingList}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
            >
              {t('common.nextPage')}
              <ChevronRight className="size-3.5" />
            </Button>

            {totalPages > 1 && (
              <div className="flex items-center gap-1.5 ml-1 pl-2 border-l border-slate-200 dark:border-zinc-800">
                <span className="text-xs text-slate-400 dark:text-zinc-500">
                  {t('reviews.jumpTo')}
                </span>
                <input
                  type="number"
                  min={1}
                  max={totalPages}
                  value={jumpInput}
                  onChange={(e) => setJumpInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleJumpPage();
                    }
                  }}
                  className="w-14 h-7 px-2 rounded-md border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-mono text-slate-800 dark:text-zinc-200 text-center"
                />
                <Button variant="secondary" size="xs" onClick={handleJumpPage}>
                  {t('reviews.jumpGo')}
                </Button>
              </div>
            )}
          </div>
        </Card>
      )}
    </div>
  );
}
