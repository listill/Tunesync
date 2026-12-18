import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowLeftRight,
  ArrowRight,
  BadgeCheck,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  ExternalLink,
  Eye,
  FolderOutput,
  FolderPlus,
  GitCompareArrows,
  GripVertical,
  History,
  Layers,
  Link2,
  ListMusic,
  Moon,
  Pencil,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Square,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  isLocalMediaPlatform,
  isVideoPlatform,
  resolveRuleVersionPreferences,
  resolveVideoContentPriorities,
  type CanonicalTrack,
  type DryRunResultDto,
  type PlatformAccountDto,
  type PlaylistSummary,
  type RuleDiffDto,
  type RuleDiffDuplicateItem,
  type RuleSourceInput,
  type SyncMode,
  type SyncRuleDto,
  type SyncRunDto,
  type VideoMatchOptions,
} from '@tunesync/shared';
import { api } from '../api';
import { getSseEventCountSnapshot, useSseEventCount } from '../sse-store';
import {
  DEFAULT_VIDEO_MATCH_OPTIONS,
  VideoMatchOptionsPanel,
} from '../components/VideoMatchOptionsPanel';
import {
  DEFAULT_VERSION_PRIORITY_VALUE,
  toVersionPriorityValue,
  VersionPriorityPicker,
  type VersionPriorityValue,
} from '../components/VersionPriorityPicker';
import type { EphemeralArchivePanelHandle } from '../components/EphemeralArchivePanel';
import { ReelToReelRulesDeck } from '../components/ReelToReelRulesDeck';
import { SyncRulesEmblem } from '../components/EmptyIllustrations';
import type { HistoryPageHandle } from './HistoryPage';

const EphemeralArchivePanel = lazy(() =>
  import('../components/EphemeralArchivePanel').then((m) => ({
    default: m.EphemeralArchivePanel,
  })),
);
const VideoCreatorFeedPanel = lazy(() =>
  import('../components/VideoCreatorFeedPanel').then((m) => ({
    default: m.VideoCreatorFeedPanel,
  })),
);
const HistoryPage = lazy(() =>
  import('./HistoryPage').then((m) => ({ default: m.HistoryPage })),
);
import {
  formatDuration,
  getPlatformLabel,
  getSyncModeLabels,
  getVersionPolicyLabel,
  MappingStatusBadge,
  PlatformBadge,
  SyncModeBadge,
  VersionBadge,
} from '../components/Badges';
import { localizeMatchReason, useI18n, type TranslationKey } from '../lib/i18n';
import { PlatformLogo } from '../components/PlatformLogos';
import { TrackOpenLinks } from '../components/TrackOpenLinks';
import {
  AlertBanner,
  Button,
  Card,
  CardBody,
  CardFooter,
  CardHeader,
  EmptyState,
  FormField,
  Input,
  Modal,
  PageHeader,
  PageSuspenseFallback,
  PageTabs,
  Pill,
  SegmentedControl,
  Select,
  StatusDot,
  Switch,
  Textarea,
  TimePicker,
  cn,
  type SelectOption,
} from '../components/ui';

export type RulesSubTab = 'standard' | 'ephemeral' | 'creators' | 'history';

interface Props {
  accounts: PlatformAccountDto[];
  rules: SyncRuleDto[];
  runs: SyncRunDto[];
  onRefresh: () => Promise<void>;
  onNotify: (msg: string, isError?: boolean) => void;
  onSyncRule: (ruleId: string) => void;
  onCancelSyncRule: (ruleId: string) => void;
  onSyncAllRules: () => void;
  syncingAll: boolean;
  busyRuleIds: ReadonlySet<string>;
  initialTab?: RulesSubTab;
  initialTabNonce?: number;
}

function makeDiffDupKey(item: RuleDiffDuplicateItem, idx: number): string {
  return `${item.side}:${item.track.trackId}:${idx}`;
}

function RulesLiveLogsLabel({ terminalOpen }: { terminalOpen: boolean }) {
  const { t } = useI18n();
  const count = useSseEventCount();
  return (
    <>
      {terminalOpen
        ? t('history.hideLiveLogs')
        : t('history.liveLogs', {
            eventsLength: count > 0 ? ` (${count})` : '',
          })}
    </>
  );
}

interface TargetSlot {
  key: string;
  accountId: string;
  playlistId: string;
}

interface ExtraSourceSlot {
  key: string;
  accountId: string;
  playlistId: string;
  playlistName?: string;
}

function normalizePlaylistInput(platform: string | undefined, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (platform === 'spotify') {
    const lower = trimmed.toLowerCase();
    if (
      lower === 'spotify:liked_songs' ||
      lower === 'liked_songs' ||
      /^https?:\/\/open\.spotify\.com\/collection\/tracks(?:[/?#].*)?$/i.test(lower)
    ) {
      return 'spotify:liked_songs';
    }
    const m =
      trimmed.match(/spotify\.com\/playlist\/([A-Za-z0-9]+)/i) ??
      trimmed.match(/^spotify:playlist:([A-Za-z0-9]+)$/i);
    return m?.[1] ?? trimmed;
  }
  if (platform === 'qqmusic') {
    const m =
      trimmed.match(/playlist\/(\d+)/i) ??
      trimmed.match(/[?&](?:id|disstid|tid)=(\d+)/i) ??
      trimmed.match(/^(\d+)$/);
    return m?.[1] ?? trimmed;
  }
  if (platform === 'netease') {
    const m =
      trimmed.match(/[?&]id=(\d+)/i) ??
      trimmed.match(/playlist\/(\d+)/i) ??
      trimmed.match(/^(\d+)$/);
    return m?.[1] ?? trimmed;
  }
  if (platform === 'youtube_music') {
    const listMatch = trimmed.match(/[?&]list=([A-Za-z0-9_-]+)/);
    if (listMatch?.[1]) {
      return listMatch[1].startsWith('VL') && listMatch[1].length > 2
        ? listMatch[1].slice(2)
        : listMatch[1];
    }
    const browseMatch = trimmed.match(/\/browse\/(VL[A-Za-z0-9_-]+)/);
    if (browseMatch?.[1]) return browseMatch[1].slice(2);
    if (trimmed.startsWith('VL') && trimmed.length > 2) return trimmed.slice(2);
    return trimmed;
  }
  if (platform === 'tidal') {
    if (
      /^(tidal:favorite_tracks|favorite_tracks|my_collection)$/i.test(trimmed) ||
      /^https?:\/\/(?:listen\.|www\.)?tidal\.com\/(?:browse\/)?my-collection\/tracks(?:[/?#].*)?$/i.test(
        trimmed,
      )
    ) {
      return 'tidal:favorite_tracks';
    }
    const m =
      trimmed.match(/playlist\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i) ??
      trimmed.match(/^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
    return m?.[1] ?? trimmed;
  }
  if (platform === 'deezer') {
    const m = trimmed.match(/playlist\/(\d+)/i) ?? trimmed.match(/^(\d+)$/);
    return m?.[1] ?? trimmed;
  }
  if (platform === 'qobuz') {
    if (/^(qobuz:favorite_tracks|favorite_tracks)$/i.test(trimmed)) {
      return 'qobuz:favorite_tracks';
    }
    const m = trimmed.match(/playlist\/(\d+)/i) ?? trimmed.match(/^(\d+)$/);
    return m?.[1] ?? trimmed;
  }
  if (platform === 'bilibili') {
    if (/^(toview|watch_later|稍后再看)$/i.test(trimmed)) return 'toview';
    const m =
      trimmed.match(/[?&](?:fid|media_id)=(\d+)/i) ??
      trimmed.match(/\/ml(\d+)/i) ??
      trimmed.match(/^ml(\d+)$/i) ??
      trimmed.match(/^(\d+)$/);
    return m?.[1] ?? trimmed;
  }
  if (platform === 'youtube') {
    if (/^(wl|vlwl|watch_later)$/i.test(trimmed)) return 'WL';
    if (/^(ll|vlll|liked)$/i.test(trimmed)) return 'LL';
    const listMatch = trimmed.match(/[?&]list=([A-Za-z0-9_-]+)/);
    if (listMatch?.[1]) {
      return listMatch[1].startsWith('VL') && listMatch[1].length > 2
        ? listMatch[1].slice(2)
        : listMatch[1];
    }
    if (trimmed.startsWith('VL') && trimmed.length > 2) return trimmed.slice(2);
    return trimmed;
  }
  return trimmed;
}

function isPublicOnlyAccount(acc: PlatformAccountDto | undefined): boolean {
  return Boolean(
    acc &&
      (acc.platform === 'qqmusic' ||
        acc.platform === 'netease' ||
        acc.platform === 'youtube_music' ||
        acc.platform === 'deezer' ||
        acc.platform === 'bilibili' ||
        acc.platform === 'youtube') &&
      acc.authMode === 'public_only',
  );
}

export function RulesPage({
  accounts,
  rules,
  runs,
  onRefresh,
  onNotify,
  onSyncRule,
  onCancelSyncRule,
  onSyncAllRules,
  syncingAll,
  busyRuleIds,
  initialTab,
  initialTabNonce,
}: Props) {
  const { t, isEn, locale } = useI18n();
  const syncModeLabels = getSyncModeLabels(isEn);

  const [rulesTab, setRulesTab] = useState<RulesSubTab>(() => {
    if (initialTab) return initialTab;
    try {
      const saved = window.localStorage.getItem('tunesync:rules-tab');
      if (
        saved === 'standard' ||
        saved === 'ephemeral' ||
        saved === 'creators' ||
        saved === 'history'
      ) {
        return saved;
      }
    } catch {
      // ignore storage errors
    }
    return 'standard';
  });

  useEffect(() => {
    if (initialTab) {
      setRulesTab(initialTab);
    }
  }, [initialTab, initialTabNonce]);

  // Optimistic rule ordering state (supports drag-and-drop & up/down arrows)
  const [orderedRules, setOrderedRules] = useState<SyncRuleDto[]>(rules);
  const [draggingRuleId, setDraggingRuleId] = useState<string | null>(null);
  const [dragOverRuleId, setDragOverRuleId] = useState<string | null>(null);
  const [reorderingRules, setReorderingRules] = useState(false);

  useEffect(() => {
    if (!reorderingRules) {
      setOrderedRules(rules);
    }
  }, [rules, reorderingRules]);

  const commitRuleOrder = async (nextList: SyncRuleDto[]) => {
    const prevList = orderedRules;
    setOrderedRules(nextList);
    setReorderingRules(true);
    try {
      await api.reorderRules(nextList.map((r) => r.id));
      await onRefresh();
    } catch (err) {
      setOrderedRules(prevList);
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setReorderingRules(false);
    }
  };

  const moveRuleByOffset = (index: number, delta: -1 | 1) => {
    const targetIdx = index + delta;
    if (targetIdx < 0 || targetIdx >= orderedRules.length || reorderingRules) return;
    const next = [...orderedRules];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(targetIdx, 0, moved);
    void commitRuleOrder(next);
  };

  const handleRuleDrop = (targetRuleId: string) => {
    if (!draggingRuleId || draggingRuleId === targetRuleId || reorderingRules) {
      setDraggingRuleId(null);
      setDragOverRuleId(null);
      return;
    }
    const fromIdx = orderedRules.findIndex((r) => r.id === draggingRuleId);
    const toIdx = orderedRules.findIndex((r) => r.id === targetRuleId);
    setDraggingRuleId(null);
    setDragOverRuleId(null);
    if (fromIdx === -1 || toIdx === -1 || fromIdx === toIdx) return;
    const next = [...orderedRules];
    const [moved] = next.splice(fromIdx, 1);
    if (!moved) return;
    next.splice(toIdx, 0, moved);
    void commitRuleOrder(next);
  };

  const handleRulesTabChange = (next: RulesSubTab) => {
    setRulesTab(next);
    try {
      window.localStorage.setItem('tunesync:rules-tab', next);
    } catch {
      // ignore storage errors
    }
  };

  const ephemeralPanelRef = useRef<EphemeralArchivePanelHandle | null>(null);
  const [ephemeralScanning, setEphemeralScanning] = useState(false);
  const historyPageRef = useRef<HistoryPageHandle | null>(null);
  const [historyTerminalOpen, setHistoryTerminalOpen] = useState(
    () => getSseEventCountSnapshot() > 0,
  );
  const [historyLoading, setHistoryLoading] = useState(false);
  const hasWritableAccounts = accounts.some((a) => a.authMode !== 'public_only');

  const [name, setName] = useState('');
  const [sourceAccountId, setSourceAccountId] = useState('');

  const renderSyncModeCards = (
    value: SyncMode,
    onChange: (next: SyncMode) => void,
  ) => (
    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
      {(
        [
          {
            mode: 'APPEND_ONLY' as SyncMode,
            tag: t('common.recommended'),
            icon: <ArrowRight className="size-4" />,
            desc: t('rules.onlyAppendsNewlyAdded'),
          },
          {
            mode: 'MIRROR' as SyncMode,
            tag: t('rules.syncRemovals'),
            icon: <RefreshCw className="size-3.5" />,
            desc: t('rules.mirrorsAdditionsAndRemovals'),
          },
          {
            mode: 'BIDIRECTIONAL' as SyncMode,
            tag: t('rules.twoWay'),
            icon: <ArrowLeftRight className="size-4" />,
            desc: t('rules.syncsAdditionsAndRemovals'),
          },
        ] as const
      ).map((item) => {
        const active = value === item.mode;
        return (
          <button
            key={item.mode}
            type="button"
            onClick={() => onChange(item.mode)}
            className={cn(
              'rounded-xl border p-3.5 text-left transition-all cursor-pointer flex flex-col gap-1.5',
              active
                ? 'border-[#c84d20] dark:border-zinc-600 bg-stone-100/50 dark:bg-zinc-800/25 ring-1 ring-[#d85a2b]/20'
                : 'border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950 hover:border-slate-300 dark:hover:border-zinc-700 hover:bg-white dark:hover:bg-zinc-900/80',
            )}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  className={cn(
                    'size-6 rounded-lg grid place-items-center shrink-0',
                    active
                      ? 'bg-stone-900 text-white dark:bg-[#d85a2b]'
                      : 'bg-slate-200/80 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300',
                  )}
                >
                  {item.icon}
                </span>
                <span className="text-[13px] font-medium text-slate-900 dark:text-zinc-100 truncate">
                  {syncModeLabels[item.mode].label}
                </span>
              </div>
              <span
                className={cn(
                  'text-[10.5px] px-1.5 py-0.5 rounded-md shrink-0 font-medium',
                  active
                    ? 'bg-stone-200/80 text-[#b9481d] dark:bg-zinc-800/60 dark:text-[#f09a75]'
                    : 'bg-slate-200/70 text-slate-500 dark:bg-zinc-800 dark:text-zinc-400',
                )}
              >
                {item.tag}
              </span>
            </div>
            <p className="text-xs leading-relaxed text-slate-500 dark:text-zinc-400">
              {item.desc}
            </p>
          </button>
        );
      })}
    </div>
  );

  const buildAccountSelectOptions = (placeholder: string): SelectOption[] => [
    { value: '', label: placeholder },
    ...accounts.map((a) => ({
      value: a.id,
      label: a.displayName,
      icon: <PlatformLogo platform={a.platform} className="size-4" />,
      badge: a.storefront?.toUpperCase() || undefined,
    })),
  ];
  const [sourcePlaylistId, setSourcePlaylistId] = useState('');
  const [sourcePlaylists, setSourcePlaylists] = useState<PlaylistSummary[]>([]);
  const [extraSourceSlots, setExtraSourceSlots] = useState<ExtraSourceSlot[]>([]);
  const [sourcePlaylistsByAccount, setSourcePlaylistsByAccount] = useState<
    Record<string, PlaylistSummary[]>
  >({});

  // Collapse create-rule form by default whenever at least 1 rule already exists
  const [createOpen, setCreateOpen] = useState(() => rules.length === 0);
  const userToggledCreateRef = useRef(false);

  useEffect(() => {
    if (rules.length === 0) {
      setCreateOpen(true);
      userToggledCreateRef.current = false;
    } else if (!userToggledCreateRef.current) {
      setCreateOpen(false);
    }
  }, [rules.length]);

  const toggleCreateForm = () => {
    userToggledCreateRef.current = true;
    setCreateOpen((prev) => !prev);
  };

  // Supports 1 source -> 1 or N target platforms, or N sources -> 1 target aggregation
  const [targets, setTargets] = useState<TargetSlot[]>([
    { key: 'target-0', accountId: '', playlistId: '' },
  ]);
  const [playlistsByAccount, setPlaylistsByAccount] = useState<Record<string, PlaylistSummary[]>>(
    {},
  );
  const [creatingPlaylistKey, setCreatingPlaylistKey] = useState<string | null>(null);

  const [syncMode, setSyncMode] = useState<SyncMode>('APPEND_ONLY');
  const [versionPref, setVersionPref] = useState<VersionPriorityValue>(
    DEFAULT_VERSION_PRIORITY_VALUE,
  );
  const [pollIntervalMinutes, setPollIntervalMinutes] = useState(30);
  const [idleSyncOnly, setIdleSyncOnly] = useState(false);
  const [idleStartTime, setIdleStartTime] = useState('00:00');
  const [idleEndTime, setIdleEndTime] = useState('07:00');
  const [skipNonMusic, setSkipNonMusic] = useState(false);
  const [includeUnavailable, setIncludeUnavailable] = useState(false);
  const [videoOptions, setVideoOptions] = useState<VideoMatchOptions>(DEFAULT_VIDEO_MATCH_OPTIONS);
  const [editVideoOptions, setEditVideoOptions] = useState<VideoMatchOptions>(
    DEFAULT_VIDEO_MATCH_OPTIONS,
  );
  const [submitting, setSubmitting] = useState(false);

  const [dryRunLoadingId, setDryRunLoadingId] = useState<string | null>(null);
  const [dryRunResult, setDryRunResult] = useState<DryRunResultDto | null>(null);
  const [retryingNotFoundRuleId, setRetryingNotFoundRuleId] = useState<string | null>(null);

  const [diffLoadingId, setDiffLoadingId] = useState<string | null>(null);
  const [diffResult, setDiffResult] = useState<RuleDiffDto | null>(null);
  const [diffTab, setDiffTab] = useState<'onlyInSource' | 'onlyInTarget' | 'duplicates'>(
    'onlyInSource',
  );
  const [diffSearch, setDiffSearch] = useState('');
  const [debouncedDiffSearch, setDebouncedDiffSearch] = useState('');
  const [selectedSourceIds, setSelectedSourceIds] = useState<string[]>([]);
  const [selectedTargetIds, setSelectedTargetIds] = useState<string[]>([]);
  const [selectedDupKeys, setSelectedDupKeys] = useState<string[]>([]);
  const [diffRenderLimit, setDiffRenderLimit] = useState(150);
  const selectedSourceSet = useMemo(() => new Set(selectedSourceIds), [selectedSourceIds]);
  const selectedTargetSet = useMemo(() => new Set(selectedTargetIds), [selectedTargetIds]);
  const selectedDupSet = useMemo(() => new Set(selectedDupKeys), [selectedDupKeys]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedDiffSearch(diffSearch.trim().toLowerCase());
    }, 200);
    return () => window.clearTimeout(timer);
  }, [diffSearch]);

  useEffect(() => {
    setDiffRenderLimit(150);
  }, [diffTab, diffResult?.ruleId, debouncedDiffSearch]);

  const diffComputed = useMemo(() => {
    if (!diffResult) return null;
    const allDuplicates: RuleDiffDuplicateItem[] = [
      ...(diffResult.duplicateInTarget ?? []),
      ...(diffResult.duplicateInSource ?? []),
    ];
    const missingItems = diffResult.onlyInSource.filter((item) => item.missingOnTarget);
    const q = debouncedDiffSearch;

    const visibleSourceList =
      diffTab === 'onlyInSource'
        ? q
          ? diffResult.onlyInSource.filter((item) =>
              [
                item.track.title,
                ...item.track.artists,
                item.track.album ?? '',
                item.note ?? '',
                item.matchReason ?? '',
              ]
                .join(' ')
                .toLowerCase()
                .includes(q),
            )
          : diffResult.onlyInSource
        : [];

    const visibleTargetList =
      diffTab === 'onlyInTarget'
        ? q
          ? diffResult.onlyInTarget.filter((item) =>
              [
                item.track.title,
                ...item.track.artists,
                item.track.album ?? '',
                item.note ?? '',
                item.matchReason ?? '',
              ]
                .join(' ')
                .toLowerCase()
                .includes(q),
            )
          : diffResult.onlyInTarget
        : [];

    const visibleDupList =
      diffTab === 'duplicates'
        ? q
          ? allDuplicates.filter((item) =>
              [
                item.track.title,
                ...item.track.artists,
                item.track.album ?? '',
                item.reason,
                item.matchedCounterpart.title,
                ...item.matchedCounterpart.artists,
              ]
                .join(' ')
                .toLowerCase()
                .includes(q),
            )
          : allDuplicates
        : [];

    const visibleMissingIds = visibleSourceList
      .filter((x) => x.missingOnTarget)
      .map((x) => x.track.trackId);
    const visibleTargetIds = visibleTargetList.map((x) => x.track.trackId);
    const dupKeyMap = new Map<string, RuleDiffDuplicateItem>();
    visibleDupList.forEach((item, idx) => {
      dupKeyMap.set(makeDiffDupKey(item, idx), item);
    });

    return {
      allDuplicates,
      missingItems,
      visibleSourceList,
      visibleTargetList,
      visibleDupList,
      visibleMissingIds,
      visibleTargetIds,
      dupKeyMap,
    };
  }, [diffResult, diffTab, debouncedDiffSearch]);
  const [resyncingMissingMode, setResyncingMissingMode] = useState<
    'restore_mapped' | 'reset_and_resync' | null
  >(null);
  const [copyingToSourceKey, setCopyingToSourceKey] = useState<string | null>(null);
  const [removingDiffKey, setRemovingDiffKey] = useState<string | null>(null);

  // Copy/move diff tracks to another playlist modal state
  const [copyModalPayload, setCopyModalPayload] = useState<{
    ruleId: string;
    sourceSide: 'SOURCE' | 'TARGET';
    tracks: CanonicalTrack[];
  } | null>(null);
  const [copyDestAccountId, setCopyDestAccountId] = useState('');
  const [copyDestPlaylistId, setCopyDestPlaylistId] = useState('');
  const [copyDestPlaylists, setCopyDestPlaylists] = useState<PlaylistSummary[]>([]);
  const [copyRemoveAfter, setCopyRemoveAfter] = useState(false);
  const [copyCreatingPlaylist, setCopyCreatingPlaylist] = useState(false);
  const [copySubmitting, setCopySubmitting] = useState(false);

  useEffect(() => {
    if (!copyModalPayload || !copyDestAccountId) {
      setCopyDestPlaylists([]);
      return;
    }
    const controller = new AbortController();
    api
      .getPlaylists(copyDestAccountId, { signal: controller.signal })
      .then((list) => {
        if (!controller.signal.aborted) {
          setCopyDestPlaylists(list.filter((p) => p.editable !== false));
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setCopyDestPlaylists([]);
      });
    return () => {
      controller.abort();
    };
  }, [copyModalPayload, copyDestAccountId]);

  // Edit rule modal state
  const [editingRule, setEditingRule] = useState<SyncRuleDto | null>(null);
  const [editTab, setEditTab] = useState<'basic' | 'endpoints' | 'advanced'>('basic');
  const [editName, setEditName] = useState('');
  const [editEnabled, setEditEnabled] = useState(true);
  const [editSyncMode, setEditSyncMode] = useState<SyncMode>('APPEND_ONLY');
  const [editVersionPref, setEditVersionPref] = useState<VersionPriorityValue>(
    DEFAULT_VERSION_PRIORITY_VALUE,
  );
  const [editPollInterval, setEditPollInterval] = useState(30);
  const [editIdleSyncOnly, setEditIdleSyncOnly] = useState(false);
  const [editIdleStartTime, setEditIdleStartTime] = useState('00:00');
  const [editIdleEndTime, setEditIdleEndTime] = useState('07:00');
  const [editNotes, setEditNotes] = useState('');
  const [editSourceAccountId, setEditSourceAccountId] = useState('');
  const [editSourcePlaylistId, setEditSourcePlaylistId] = useState('');
  const [editSourcePlaylistName, setEditSourcePlaylistName] = useState('');
  const [editSourcePlaylists, setEditSourcePlaylists] = useState<PlaylistSummary[]>([]);
  const [editExtraSourceSlots, setEditExtraSourceSlots] = useState<ExtraSourceSlot[]>([]);
  const [editTargetAccountId, setEditTargetAccountId] = useState('');
  const [editTargetPlaylistId, setEditTargetPlaylistId] = useState('');
  const [editTargetPlaylistName, setEditTargetPlaylistName] = useState('');
  const [editTargetPlaylists, setEditTargetPlaylists] = useState<PlaylistSummary[]>([]);
  const [editCreatingTargetPlaylist, setEditCreatingTargetPlaylist] = useState(false);
  const [editSkipInstrumental, setEditSkipInstrumental] = useState(false);
  const [editSkipRemix, setEditSkipRemix] = useState(false);
  const [editSkipNonMusic, setEditSkipNonMusic] = useState(false);
  const [editIncludeUnavailable, setEditIncludeUnavailable] = useState(false);
  const [editExcludeKeywords, setEditExcludeKeywords] = useState('');
  const [editDeleteCircuitRatio, setEditDeleteCircuitRatio] = useState(30);
  const [editNotFoundRetryDays, setEditNotFoundRetryDays] = useState(7);
  const [editResetMappingsOnEndpointChange, setEditResetMappingsOnEndpointChange] = useState(true);
  const [savingEdit, setSavingEdit] = useState(false);
  const [resettingStateMode, setResettingStateMode] = useState<
    'unmatched' | 'snapshots' | 'all' | null
  >(null);

  useEffect(() => {
    if (!editingRule || !editSourceAccountId) {
      setEditSourcePlaylists([]);
      return;
    }
    const controller = new AbortController();
    api
      .getPlaylists(editSourceAccountId, { signal: controller.signal })
      .then((list) => {
        if (!controller.signal.aborted) setEditSourcePlaylists(list);
      })
      .catch(() => {
        if (!controller.signal.aborted) setEditSourcePlaylists([]);
      });
    return () => {
      controller.abort();
    };
  }, [editingRule, editSourceAccountId]);

  useEffect(() => {
    if (!editingRule || !editTargetAccountId) {
      setEditTargetPlaylists([]);
      return;
    }
    const controller = new AbortController();
    api
      .getPlaylists(editTargetAccountId, { signal: controller.signal })
      .then((list) => {
        if (!controller.signal.aborted) {
          setEditTargetPlaylists(list.filter((p) => p.editable !== false));
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setEditTargetPlaylists([]);
      });
    return () => {
      controller.abort();
    };
  }, [editingRule, editTargetAccountId]);

  useEffect(() => {
    if (!sourceAccountId) {
      setSourcePlaylists([]);
      return;
    }
    const controller = new AbortController();
    api
      .getPlaylists(sourceAccountId, { signal: controller.signal })
      .then((list) => {
        if (!controller.signal.aborted) setSourcePlaylists(list);
      })
      .catch(() => {
        if (!controller.signal.aborted) setSourcePlaylists([]);
      });
    return () => {
      controller.abort();
    };
  }, [sourceAccountId]);

  const ensureSourcePlaylists = (accountId: string) => {
    if (!accountId || (sourcePlaylistsByAccount[accountId]?.length ?? 0) > 0) return;
    api
      .getPlaylists(accountId)
      .then((list) => {
        setSourcePlaylistsByAccount((prev) => ({
          ...prev,
          [accountId]: list,
        }));
      })
      .catch(() => {
        // Do not cache failed fetches as empty so retrying/reselecting recovers
      });
  };

  const ensureTargetPlaylists = (accountId: string) => {
    if (!accountId || (playlistsByAccount[accountId]?.length ?? 0) > 0) return;
    api
      .getPlaylists(accountId)
      .then((list) => {
        setPlaylistsByAccount((prev) => ({
          ...prev,
          [accountId]: list.filter((p) => p.editable !== false),
        }));
      })
      .catch(() => {
        // Do not cache failed fetches as empty so retrying/reselecting recovers
      });
  };

  const handleCreateSyncModeChange = (next: SyncMode) => {
    setSyncMode(next);
    if (next === 'BIDIRECTIONAL' && extraSourceSlots.length > 0) {
      setExtraSourceSlots([]);
      onNotify(
        t('rules.bidirectionalSyncOnlySupports'),
      );
    }
  };

  const addExtraSourceSlot = () => {
    if (syncMode === 'BIDIRECTIONAL' || targets.length > 1 || extraSourceSlots.length >= 9) return;
    setExtraSourceSlots((prev) => [
      ...prev,
      { key: `extra-src-${Date.now()}-${prev.length}`, accountId: '', playlistId: '' },
    ]);
  };

  const updateExtraSourceSlot = (key: string, patch: Partial<ExtraSourceSlot>) => {
    setExtraSourceSlots((prev) => prev.map((s) => (s.key === key ? { ...s, ...patch } : s)));
    if (patch.accountId) {
      ensureSourcePlaylists(patch.accountId);
    }
  };

  const removeExtraSourceSlot = (key: string) => {
    setExtraSourceSlots((prev) => prev.filter((s) => s.key !== key));
  };

  const handleEditSyncModeChange = (next: SyncMode) => {
    setEditSyncMode(next);
    if (next === 'BIDIRECTIONAL' && editExtraSourceSlots.length > 0) {
      setEditExtraSourceSlots([]);
      onNotify(
        t('rules.bidirectionalSyncOnlySupports'),
      );
    }
  };

  const addEditExtraSourceSlot = () => {
    if (editSyncMode === 'BIDIRECTIONAL' || editExtraSourceSlots.length >= 9) return;
    setEditExtraSourceSlots((prev) => [
      ...prev,
      {
        key: `edit-extra-${Date.now()}-${prev.length}`,
        accountId: '',
        playlistId: '',
        playlistName: '',
      },
    ]);
  };

  const updateEditExtraSourceSlot = (key: string, patch: Partial<ExtraSourceSlot>) => {
    setEditExtraSourceSlots((prev) => prev.map((s) => (s.key === key ? { ...s, ...patch } : s)));
    if (patch.accountId) {
      ensureSourcePlaylists(patch.accountId);
    }
  };

  const removeEditExtraSourceSlot = (key: string) => {
    setEditExtraSourceSlots((prev) => prev.filter((s) => s.key !== key));
  };

  const updateTargetSlot = (key: string, patch: Partial<TargetSlot>) => {
    setTargets((prev) => prev.map((t) => (t.key === key ? { ...t, ...patch } : t)));
    if (patch.accountId) {
      ensureTargetPlaylists(patch.accountId);
    }
  };

  const addTargetSlot = () => {
    setTargets((prev) => [
      ...prev,
      { key: `target-${Date.now()}-${prev.length}`, accountId: '', playlistId: '' },
    ]);
  };

  const removeTargetSlot = (key: string) => {
    setTargets((prev) => (prev.length > 1 ? prev.filter((t) => t.key !== key) : prev));
  };

  const handleQuickCreatePlaylist = async (slot: TargetSlot) => {
    if (!slot.accountId) {
      onNotify(t('rules.pleaseSelectATarget'), true);
      return;
    }
    const srcName = sourcePlaylists.find((p) => p.id === sourcePlaylistId)?.name;
    const defaultName = srcName || name.trim() || t('rules.tunesyncSyncedPlaylist');
    const playlistName = window.prompt(
      t('rules.enterANameFor'),
      defaultName,
    );
    if (!playlistName?.trim()) return;

    setCreatingPlaylistKey(slot.key);
    try {
      const created = await api.createPlaylist(slot.accountId, {
        name: playlistName.trim(),
        description: 'Synced by Tunesync',
        isPublic: false,
      });
      setPlaylistsByAccount((prev) => ({
        ...prev,
        [slot.accountId]: [created, ...(prev[slot.accountId] ?? [])],
      }));
      updateTargetSlot(slot.key, { playlistId: created.id });
      onNotify(
        t('rules.createdAndSelectedTarget', { createdName: created.name }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCreatingPlaylistKey(null);
    }
  };

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const validTargets = targets.filter((slot) => slot.accountId && slot.playlistId.trim());
    if (validTargets.length === 0) {
      onNotify(
        t('rules.pleaseFillInAt'),
        true,
      );
      return;
    }

    if (
      syncMode !== 'BIDIRECTIONAL' &&
      extraSourceSlots.some((s) => !s.accountId || !s.playlistId.trim())
    ) {
      onNotify(
        t('rules.pleaseCompleteAllExtra'),
        true,
      );
      return;
    }

    const activeExtraSources = syncMode === 'BIDIRECTIONAL' ? [] : extraSourceSlots;
    const allSources = [
      { accountId: sourceAccountId, playlistId: sourcePlaylistId },
      ...activeExtraSources.map((s) => ({ accountId: s.accountId, playlistId: s.playlistId })),
    ];

    for (const src of allSources) {
      const srcAcc = accounts.find((a) => a.id === src.accountId);
      const normSrcId = normalizePlaylistInput(srcAcc?.platform, src.playlistId);
      for (const slot of validTargets) {
        const dstAcc = accounts.find((a) => a.id === slot.accountId);
        const normDstId = normalizePlaylistInput(dstAcc?.platform, slot.playlistId);
        if (slot.accountId === src.accountId && normSrcId && normSrcId === normDstId) {
          onNotify(
            t('rules.sourceAndTargetPlaylists'),
            true,
          );
          return;
        }
      }
    }

    const extraSourcesPayload: RuleSourceInput[] = activeExtraSources
      .filter((s) => s.accountId && s.playlistId.trim())
      .map((s) => {
        const pls = sourcePlaylistsByAccount[s.accountId] ?? [];
        const trimmedId = s.playlistId.trim();
        const matched = pls.find((p) => p.id === trimmedId);
        return {
          accountId: s.accountId,
          playlistId: trimmedId,
          playlistName: matched?.name ?? s.playlistName ?? null,
        };
      });

    setSubmitting(true);
    try {
      const srcName = sourcePlaylists.find((p) => p.id === sourcePlaylistId)?.name;
      for (const slot of validTargets) {
        const dstPlaylists = playlistsByAccount[slot.accountId] ?? [];
        const dstName = dstPlaylists.find((p) => p.id === slot.playlistId)?.name;
        const dstAcc = accounts.find((a) => a.id === slot.accountId);
        const autoSourceLabel =
          extraSourcesPayload.length > 0
            ? t('rules.multiSourceNameSuffix', {
                name: srcName ?? sourcePlaylistId,
                total: 1 + extraSourcesPayload.length,
              })
            : srcName ?? sourcePlaylistId;
        const ruleName =
          validTargets.length === 1 && name.trim()
            ? name.trim()
            : name.trim()
              ? `${name.trim()} (${dstAcc?.displayName ?? dstName ?? slot.playlistId})`
              : `${autoSourceLabel} → ${dstName ?? slot.playlistId}`;

        await api.createRule({
          name: ruleName,
          sourceAccountId,
          sourcePlaylistId: sourcePlaylistId.trim(),
          sourcePlaylistName: srcName,
          extraSources: extraSourcesPayload.length > 0 ? extraSourcesPayload : undefined,
          targetAccountId: slot.accountId,
          targetPlaylistId: slot.playlistId.trim(),
          targetPlaylistName: dstName,
          syncMode,
          versionPolicy: versionPref.versionPolicy,
          versionPriorities: versionPref.versionPriorities,
          strictVersionOnly: versionPref.strictVersionOnly,
          reviewOnVersionFallback: versionPref.reviewOnVersionFallback,
          pollIntervalMinutes,
          idleSyncOnly,
          idleStartTime,
          idleEndTime,
          enabled: true,
          skipNonMusic,
          includeUnavailable,
          videoOptions: dstAcc && isVideoPlatform(dstAcc.platform) ? videoOptions : undefined,
        });
      }

      setName('');
      setSourcePlaylistId('');
      setExtraSourceSlots([]);
      setTargets([{ key: `target-${Date.now()}`, accountId: '', playlistId: '' }]);
      setVersionPref(DEFAULT_VERSION_PRIORITY_VALUE);
      setIdleSyncOnly(false);
      setIdleStartTime('00:00');
      setIdleEndTime('07:00');
      setSkipNonMusic(false);
      setIncludeUnavailable(false);
      setVideoOptions(DEFAULT_VIDEO_MATCH_OPTIONS);
      userToggledCreateRef.current = true;
      setCreateOpen(false);
      await onRefresh();
      onNotify(
        validTargets.length > 1
          ? t('rules.createdMultiPlatformSync', { validTargetsLength: validTargets.length })
          : extraSourcesPayload.length > 0
            ? t('rules.createdMultiSourceAggregation', { extraSourcesPayloadLength: 1 + extraSourcesPayload.length })
            : t('rules.syncRuleCreated'),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSubmitting(false);
    }
  };

  const openEditModal = (rule: SyncRuleDto) => {
    setEditingRule(rule);
    setEditTab('basic');
    setEditName(rule.name);
    setEditEnabled(rule.enabled);
    setEditSyncMode(rule.syncMode);
    setEditVersionPref(toVersionPriorityValue(rule));
    setEditPollInterval(rule.pollIntervalMinutes);
    setEditIdleSyncOnly(Boolean(rule.idleSyncOnly));
    setEditIdleStartTime(rule.idleStartTime || '00:00');
    setEditIdleEndTime(rule.idleEndTime || '07:00');
    setEditNotes(rule.notes ?? '');
    setEditSourceAccountId(rule.sourceAccountId);
    setEditSourcePlaylistId(rule.sourcePlaylistId);
    setEditSourcePlaylistName(rule.sourcePlaylistName ?? '');
    const initialExtras: ExtraSourceSlot[] = (rule.extraSources ?? []).map((src, i) => ({
      key: `edit-extra-${Date.now()}-${i}`,
      accountId: src.accountId,
      playlistId: src.playlistId,
      playlistName: src.playlistName ?? '',
    }));
    setEditExtraSourceSlots(initialExtras);
    for (const src of initialExtras) {
      if (src.accountId) ensureSourcePlaylists(src.accountId);
    }
    setEditTargetAccountId(rule.targetAccountId);
    setEditTargetPlaylistId(rule.targetPlaylistId);
    setEditTargetPlaylistName(rule.targetPlaylistName ?? '');
    setEditSkipInstrumental(Boolean(rule.skipInstrumental));
    setEditSkipRemix(Boolean(rule.skipRemix));
    setEditSkipNonMusic(Boolean(rule.skipNonMusic));
    setEditIncludeUnavailable(Boolean(rule.includeUnavailable));
    setEditExcludeKeywords(rule.excludeKeywords ?? '');
    setEditDeleteCircuitRatio(rule.deleteCircuitRatio ?? 30);
    setEditNotFoundRetryDays(rule.notFoundRetryDays ?? 7);
    setEditVideoOptions(rule.videoOptions ?? DEFAULT_VIDEO_MATCH_OPTIONS);
    setEditResetMappingsOnEndpointChange(true);
  };

  const handleSwapEditEndpoints = () => {
    setEditSourceAccountId(editTargetAccountId);
    setEditSourcePlaylistId(editTargetPlaylistId);
    setEditSourcePlaylistName(editTargetPlaylistName);
    setEditTargetAccountId(editSourceAccountId);
    setEditTargetPlaylistId(editSourcePlaylistId);
    setEditTargetPlaylistName(editSourcePlaylistName);
  };

  const handleCreateEditTargetPlaylist = async () => {
    if (!editTargetAccountId) {
      onNotify(t('rules.pleaseSelectATarget'), true);
      return;
    }
    const defaultName =
      editSourcePlaylistName.trim() ||
      editName.trim() ||
      t('rules.tunesyncSyncedPlaylist');
    const playlistName = window.prompt(
      t('rules.enterANameFor'),
      defaultName,
    );
    if (!playlistName?.trim()) return;

    setEditCreatingTargetPlaylist(true);
    try {
      const created = await api.createPlaylist(editTargetAccountId, {
        name: playlistName.trim(),
        description: 'Synced by Tunesync',
        isPublic: false,
      });
      setEditTargetPlaylists((prev) => [created, ...prev]);
      setEditTargetPlaylistId(created.id);
      setEditTargetPlaylistName(created.name);
      onNotify(
        t('rules.createdAndSelectedTarget', { createdName: created.name }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setEditCreatingTargetPlaylist(false);
    }
  };

  const handleResetRuleState = async (mode: 'unmatched' | 'snapshots' | 'all') => {
    if (!editingRule) return;
    const confirmMessages: Record<'unmatched' | 'snapshots' | 'all', string> = {
      unmatched: t('rules.resetNotFoundPending'),
      snapshots: t('rules.rebuildSourceTargetBaseline'),
      all: t('rules.clearAllTrackMappings'),
    };
    if (!confirm(confirmMessages[mode])) return;

    setResettingStateMode(mode);
    try {
      const res = await api.resetRuleState(editingRule.id, mode);
      const summary =
        mode === 'snapshots'
          ? t('rules.clearedBaselineSnapshotS', { resDeletedSnapshots: res.deletedSnapshots })
          : t('rules.clearedMappingsSummary', {
              mappings: res.deletedMappings,
              snapshotsPart:
                res.deletedSnapshots > 0
                  ? t('rules.clearedSnapshotsPart', { count: res.deletedSnapshots })
                  : '',
            });
      await onRefresh();
      onNotify(
        t('rules.changesWillTakeEffect', { summary }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setResettingStateMode(null);
    }
  };

  const handleCloneRule = (rule: SyncRuleDto) => {
    setName(t('rules.copy', { ruleName: rule.name }));
    setSourceAccountId(rule.sourceAccountId);
    setSourcePlaylistId(rule.sourcePlaylistId);
    if (rule.extraSources && rule.extraSources.length > 0 && rule.syncMode !== 'BIDIRECTIONAL') {
      const clonedExtras: ExtraSourceSlot[] = rule.extraSources.map((src, i) => ({
        key: `extra-clone-${Date.now()}-${i}`,
        accountId: src.accountId,
        playlistId: src.playlistId,
        playlistName: src.playlistName ?? undefined,
      }));
      setExtraSourceSlots(clonedExtras);
      for (const src of clonedExtras) {
        if (src.accountId) ensureSourcePlaylists(src.accountId);
      }
    } else {
      setExtraSourceSlots([]);
    }
    setTargets([
      {
        key: `target-clone-${Date.now()}`,
        accountId: rule.targetAccountId,
        playlistId: rule.targetPlaylistId,
      },
    ]);
    ensureTargetPlaylists(rule.targetAccountId);
    setSyncMode(rule.syncMode);
    setVersionPref(toVersionPriorityValue(rule));
    setPollIntervalMinutes(rule.pollIntervalMinutes);
    setIdleSyncOnly(Boolean(rule.idleSyncOnly));
    setIdleStartTime(rule.idleStartTime || '00:00');
    setIdleEndTime(rule.idleEndTime || '07:00');
    setVideoOptions(rule.videoOptions ?? DEFAULT_VIDEO_MATCH_OPTIONS);
    onNotify(
      t('rules.loadedIntoTheCreate', { ruleName: rule.name }),
    );
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingRule) return;

    const trimmedSrcPl = editSourcePlaylistId.trim();
    const trimmedDstPl = editTargetPlaylistId.trim();
    if (!editSourceAccountId || !trimmedSrcPl || !editTargetAccountId || !trimmedDstPl) {
      onNotify(
        t('rules.pleaseFillInSource'),
        true,
      );
      return;
    }

    const activeEditExtras = editSyncMode === 'BIDIRECTIONAL' ? [] : editExtraSourceSlots;
    if (activeEditExtras.some((s) => !s.accountId || !s.playlistId.trim())) {
      onNotify(
        t('rules.pleaseCompleteAllExtra'),
        true,
      );
      return;
    }

    const editDstAcc = accounts.find((a) => a.id === editTargetAccountId);
    const normDstPl = normalizePlaylistInput(editDstAcc?.platform, trimmedDstPl);
    const allEditSources = [
      { accountId: editSourceAccountId, playlistId: trimmedSrcPl },
      ...activeEditExtras.map((s) => ({ accountId: s.accountId, playlistId: s.playlistId.trim() })),
    ];
    for (const src of allEditSources) {
      const srcAcc = accounts.find((a) => a.id === src.accountId);
      const normSrcPl = normalizePlaylistInput(srcAcc?.platform, src.playlistId);
      if (src.accountId === editTargetAccountId && normSrcPl && normSrcPl === normDstPl) {
        onNotify(
          t('rules.sourceAndTargetPlaylists2'),
          true,
        );
        return;
      }
    }

    const editExtraSourcesPayload: RuleSourceInput[] = activeEditExtras
      .filter((s) => s.accountId && s.playlistId.trim())
      .map((s) => {
        const pls = sourcePlaylistsByAccount[s.accountId] ?? [];
        const trimmedId = s.playlistId.trim();
        const matched = pls.find((p) => p.id === trimmedId);
        return {
          accountId: s.accountId,
          playlistId: trimmedId,
          playlistName: s.playlistName?.trim() || matched?.name || null,
        };
      });

    const prevExtraSig = (editingRule.extraSources ?? [])
      .map((s) => `${s.accountId}:${s.playlistId.trim()}`)
      .join('|');
    const nextExtraSig = editExtraSourcesPayload
      .map((s) => `${s.accountId}:${s.playlistId.trim()}`)
      .join('|');

    const endpointsChanged =
      editSourceAccountId !== editingRule.sourceAccountId ||
      editTargetAccountId !== editingRule.targetAccountId ||
      trimmedSrcPl !== editingRule.sourcePlaylistId.trim() ||
      trimmedDstPl !== editingRule.targetPlaylistId.trim() ||
      prevExtraSig !== nextExtraSig;

    setSavingEdit(true);
    try {
      await api.updateRule(editingRule.id, {
        name: editName.trim() || editingRule.name,
        enabled: editEnabled,
        sourceAccountId: editSourceAccountId,
        sourcePlaylistId: trimmedSrcPl,
        sourcePlaylistName: editSourcePlaylistName.trim() || null,
        extraSources: editExtraSourcesPayload,
        targetAccountId: editTargetAccountId,
        targetPlaylistId: trimmedDstPl,
        targetPlaylistName: editTargetPlaylistName.trim() || null,
        syncMode: editSyncMode,
        versionPolicy: editVersionPref.versionPolicy,
        versionPriorities: editVersionPref.versionPriorities,
        strictVersionOnly: editVersionPref.strictVersionOnly,
        reviewOnVersionFallback: editVersionPref.reviewOnVersionFallback,
        pollIntervalMinutes: Math.min(Math.max(Number(editPollInterval) || 30, 5), 1440),
        idleSyncOnly: editIdleSyncOnly,
        idleStartTime: editIdleStartTime || '00:00',
        idleEndTime: editIdleEndTime || '07:00',
        notes: editNotes.trim() || null,
        skipInstrumental: editSkipInstrumental,
        skipRemix: editSkipRemix,
        skipNonMusic: editSkipNonMusic,
        includeUnavailable: editIncludeUnavailable,
        excludeKeywords: editExcludeKeywords.trim() || null,
        deleteCircuitRatio: Math.min(Math.max(Number(editDeleteCircuitRatio) || 30, 10), 100),
        notFoundRetryDays: Math.min(Math.max(Number(editNotFoundRetryDays) || 7, 1), 90),
        videoOptions: editDstAcc && isVideoPlatform(editDstAcc.platform) ? editVideoOptions : null,
        resetMappingsOnEndpointChange: endpointsChanged
          ? editResetMappingsOnEndpointChange
          : undefined,
      });
      await onRefresh();
      setEditingRule(null);
      onNotify(
        endpointsChanged
          ? t('rules.syncRuleUpdatedOld')
          : t('rules.syncRuleUpdated'),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDryRun = async (ruleId: string) => {
    setDryRunLoadingId(ruleId);
    try {
      const res = await api.dryRunRule(ruleId, 30);
      setDryRunResult(res);
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setDryRunLoadingId(null);
    }
  };

  const handleRetryRuleNotFound = async (rule: SyncRuleDto) => {
    setRetryingNotFoundRuleId(rule.id);
    try {
      const res = await api.retryRuleNotFound(rule.id, {
        triggerLibraryScan: isLocalMediaPlatform(rule.targetPlatform),
      });
      await onRefresh();
      onNotify(res.message);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setRetryingNotFoundRuleId(null);
    }
  };

  const handleOpenDiff = async (ruleId: string, keepTab = false) => {
    setDiffLoadingId(ruleId);
    try {
      const res = await api.getRuleDiff(ruleId);
      setDiffResult(res);
      if (!keepTab) {
        const dupCount =
          (res.duplicateInTarget?.length ?? 0) + (res.duplicateInSource?.length ?? 0);
        setDiffTab(
          res.onlyInSource.length > 0
            ? 'onlyInSource'
            : res.onlyInTarget.length > 0
              ? 'onlyInTarget'
              : dupCount > 0
                ? 'duplicates'
                : 'onlyInSource',
        );
        setDiffSearch('');
      }
      setSelectedSourceIds([]);
      setSelectedTargetIds([]);
      setSelectedDupKeys([]);
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setDiffLoadingId(null);
    }
  };

  const handleResyncMissing = async (
    mode: 'restore_mapped' | 'reset_and_resync',
    sourceTrackIds?: string[],
  ) => {
    if (!diffResult) return;
    const targetIds =
      sourceTrackIds && sourceTrackIds.length > 0
        ? sourceTrackIds
        : selectedSourceIds.length > 0
          ? selectedSourceIds
          : undefined;
    if (
      mode === 'reset_and_resync' &&
      !confirm(
        targetIds
          ? t('rules.clearOldMappingsFor', { targetIdsLength: targetIds.length })
          : t('rules.clearOldMappingsFor2'),
      )
    ) {
      return;
    }
    setResyncingMissingMode(mode);
    try {
      const res = await api.resyncMissingDiffTracks(diffResult.ruleId, {
        mode,
        sourceTrackIds: targetIds,
      });
      if (mode === 'reset_and_resync') {
        const rid = diffResult.ruleId;
        setDiffResult(null);
        await onRefresh();
        onNotify(res.message);
        onSyncRule(rid);
      } else {
        await handleOpenDiff(diffResult.ruleId, true);
        onNotify(res.message);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setResyncingMissingMode(null);
    }
  };

  const handleRemoveDiffTracks = async (
    side: 'SOURCE' | 'TARGET',
    trackIds: string[],
    hasSameIdDuplicate = false,
    busyKey = 'batch',
    keepOne = false,
  ) => {
    if (!diffResult || trackIds.length === 0) return;
    const sideLabel =
      side === 'SOURCE' ? t('rules.sourcePlaylist') : t('rules.targetPlaylist');
    const confirmText = keepOne
      ? t('rules.deduplicateTheseSameId', { trackIdsLength: trackIds.length, sideLabel })
      : t('rules.confirmRemoveDiffTracks', {
          side: sideLabel,
          count: trackIds.length,
          dupWarning: hasSameIdDuplicate ? t('rules.confirmRemoveDiffDupWarning') : '',
        });
    if (!confirm(confirmText)) {
      return;
    }
    setRemovingDiffKey(busyKey);
    try {
      const res = await api.removeDiffTracks(diffResult.ruleId, { side, trackIds, keepOne });
      await handleOpenDiff(diffResult.ruleId, true);
      onNotify(res.message);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setRemovingDiffKey(null);
    }
  };

  const handleDeduplicateItems = async (
    side: 'SOURCE' | 'TARGET',
    items: RuleDiffDuplicateItem[],
    busyKey: string,
  ) => {
    if (!diffResult || items.length === 0) return;
    const sameIdIds = [
      ...new Set(items.filter((x) => x.sameTrackIdDuplicate).map((x) => x.track.trackId)),
    ];
    const diffIdIds = [
      ...new Set(items.filter((x) => !x.sameTrackIdDuplicate).map((x) => x.track.trackId)),
    ];
    const allIds = [...new Set([...sameIdIds, ...diffIdIds])];
    if (allIds.length === 0) return;

    const sideLabel =
      side === 'SOURCE' ? t('rules.sourcePlaylist') : t('rules.targetPlaylist');
    let confirmText = '';
    if (sameIdIds.length > 0 && diffIdIds.length === 0) {
      confirmText = t('rules.deduplicateTheseSameId2', { sameIdIdsLength: sameIdIds.length, sideLabel });
    } else if (diffIdIds.length > 0 && sameIdIds.length === 0) {
      confirmText = t('rules.deduplicateTheseDuplicateAlternate', { diffIdIdsLength: diffIdIds.length, sideLabel });
    } else {
      confirmText = t('rules.confirmDedupMixed', {
        side: sideLabel,
        total: allIds.length,
        sameId: sameIdIds.length,
        diffId: diffIdIds.length,
      });
    }

    if (!confirm(confirmText)) {
      return;
    }

    setRemovingDiffKey(busyKey);
    try {
      const res = await api.removeDiffTracks(diffResult.ruleId, {
        side,
        trackIds: allIds,
        keepOne: diffIdIds.length === 0,
        keepOneTrackIds: sameIdIds.length > 0 ? sameIdIds : undefined,
      });
      setSelectedDupKeys([]);
      await handleOpenDiff(diffResult.ruleId, true);
      onNotify(res.message);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setRemovingDiffKey(null);
    }
  };

  const openCopyModal = (sourceSide: 'SOURCE' | 'TARGET', tracks: CanonicalTrack[]) => {
    if (!diffResult || tracks.length === 0) return;
    const defaultAccId =
      sourceSide === 'TARGET' ? diffResult.targetAccountId : diffResult.sourceAccountId;
    setCopyModalPayload({ ruleId: diffResult.ruleId, sourceSide, tracks });
    setCopyDestAccountId(defaultAccId);
    setCopyDestPlaylistId('');
    setCopyRemoveAfter(false);
  };

  const handleCreateCopyDestPlaylist = async () => {
    if (!copyDestAccountId) {
      onNotify(t('rules.pleaseSelectATarget'), true);
      return;
    }
    const defaultName = diffResult
      ? t('rules.backupAlternates', { diffResultRuleName: diffResult.ruleName })
      : t('rules.tunesyncCopiedPlaylist');
    const playlistName = window.prompt(
      t('rules.enterANameFor'),
      defaultName,
    );
    if (!playlistName?.trim()) return;

    setCopyCreatingPlaylist(true);
    try {
      const created = await api.createPlaylist(copyDestAccountId, {
        name: playlistName.trim(),
        description: 'Copied by Tunesync',
        isPublic: false,
      });
      setCopyDestPlaylists((prev) => [created, ...prev]);
      setCopyDestPlaylistId(created.id);
      onNotify(
        t('rules.createdAndSelectedPlaylist', { createdName: created.name }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCopyCreatingPlaylist(false);
    }
  };

  const handleCopyOnlyInTargetToSource = async (tracks: CanonicalTrack[], busyKey = 'batch') => {
    if (!diffResult || tracks.length === 0) return;
    const isMultiSource = (diffResult.sources?.length ?? 1) > 1;
    const srcLabel = isMultiSource
      ? t('rules.primarySourcePlaylist')
      : t('rules.sourcePlaylist');
    const srcAcc = accounts.find((a) => a.id === diffResult.sourceAccountId);
    if (isPublicOnlyAccount(srcAcc)) {
      const pName = srcAcc
        ? getPlatformLabel(srcAcc.platform, isEn)
        : t('rules.thisPlatform');
      onNotify(
        t('rules.theAccountIsIn', { srcLabel, pName }),
        true,
      );
      return;
    }
    const crossHint =
      diffResult.sourcePlatform !== diffResult.targetPlatform
        ? t('rules.crossPlatformTracksWill')
        : '';
    if (
      !confirm(
        t('rules.copyTheseTrackS', { tracksLength: tracks.length, srcLabel, diffResultSourcePlaylistName: diffResult.sourcePlaylistName, crossHint }),
      )
    ) {
      return;
    }
    setCopyingToSourceKey(busyKey);
    try {
      const res = await api.copyDiffTracks(diffResult.ruleId, {
        sourceSide: 'TARGET',
        tracks,
        destAccountId: diffResult.sourceAccountId,
        destPlaylistId: diffResult.sourcePlaylistId,
        removeAfterCopy: false,
      });
      await handleOpenDiff(diffResult.ruleId, true);
      onNotify(res.message);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCopyingToSourceKey(null);
    }
  };

  const handleConfirmCopyToPlaylist = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!copyModalPayload) return;
    if (!copyDestAccountId || !copyDestPlaylistId.trim()) {
      onNotify(
        t('rules.pleaseSelectADestination'),
        true,
      );
      return;
    }
    setCopySubmitting(true);
    try {
      const res = await api.copyDiffTracks(copyModalPayload.ruleId, {
        sourceSide: copyModalPayload.sourceSide,
        tracks: copyModalPayload.tracks,
        destAccountId: copyDestAccountId,
        destPlaylistId: copyDestPlaylistId.trim(),
        removeAfterCopy: copyRemoveAfter,
      });
      const rid = copyModalPayload.ruleId;
      const shouldRefreshDiff = copyRemoveAfter && res.removedFromOriginCount > 0;
      setCopyModalPayload(null);
      if (shouldRefreshDiff) {
        await handleOpenDiff(rid, true);
      }
      onNotify(res.message);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCopySubmitting(false);
    }
  };

  const handleExportDiffMarkdown = (diff: RuleDiffDto) => {
    const isMultiSource = (diff.sources?.length ?? 1) > 1;
    const sourceLine = isMultiSource
      ? t('rules.exportMultiSourceLine', {
          count: diff.sources!.length,
          names: diff.sources!.map((s) => s.playlistName || s.playlistId).join(' + '),
          total: diff.sourceCount,
          dedupPart:
            (diff.crossSourceDedupCount ?? 0) > 0
              ? t('rules.exportCrossSourceDedupPart', { count: diff.crossSourceDedupCount! })
              : '',
        })
      : t('rules.sourcePlaylistTrackS', { diffSourcePlaylistName: diff.sourcePlaylistName, diffSourceCount: diff.sourceCount });

    const md = [
      t('rules.playlistDiffReport', { diffRuleName: diff.ruleName }),
      '',
      sourceLine,
      t('rules.targetPlaylistTrackS', { diffTargetPlaylistName: diff.targetPlaylistName, diffTargetCount: diff.targetCount }),
      t('rules.matchedOnBothSides', { diffMatchedCount: diff.matchedCount }),
      t('rules.onlyInSource', { onlyInSourceLength: diff.onlyInSource.length }),
      t('rules.onlyInTarget', { onlyInTargetLength: diff.onlyInTarget.length }),
      '',
      t('rules.onlyInSource2', { onlyInSourceLength: diff.onlyInSource.length }),
      '',
      t('rules.titleArtistsAlbumStatus'),
      '| :--- | :--- | :--- | :--- | :--- |',
      ...diff.onlyInSource.map(
        (item) =>
          `| ${item.track.title.replace(/\|/g, '\\|')} | ${item.track.artists
            .join(' / ')
            .replace(/\|/g, '\\|')} | ${(item.track.album ?? '').replace(/\|/g, '\\|')} | ${
            item.mappingStatus ?? 'UNSYNCED'
          } | ${localizeMatchReason(item.note ?? item.matchReason, isEn).replace(/\|/g, '\\|')} |`,
      ),
      '',
      t('rules.onlyInTarget2', { onlyInTargetLength: diff.onlyInTarget.length }),
      '',
      t('rules.titleArtistsAlbumNotes'),
      '| :--- | :--- | :--- | :--- |',
      ...diff.onlyInTarget.map(
        (item) =>
          `| ${item.track.title.replace(/\|/g, '\\|')} | ${item.track.artists
            .join(' / ')
            .replace(/\|/g, '\\|')} | ${(item.track.album ?? '').replace(/\|/g, '\\|')} | ${localizeMatchReason(
            item.note ?? item.matchReason,
            isEn,
          ).replace(/\|/g, '\\|')} |`,
      ),
    ].join('\n');

    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `tunesync-diff-${new Date().toISOString().slice(0, 10)}.md`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleToggle = async (rule: SyncRuleDto) => {
    try {
      await api.updateRule(rule.id, { enabled: !rule.enabled });
      await onRefresh();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleDelete = async (rule: SyncRuleDto) => {
    if (
      !confirm(
        t('rules.deleteSyncRule', { ruleName: rule.name }),
      )
    )
      return;
    try {
      await api.deleteRule(rule.id);
      await onRefresh();
      onNotify(t('rules.deletedRule', { ruleName: rule.name }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const enabledCount = rules.filter((r) => r.enabled).length;
  const selectedSourceAcc = accounts.find((a) => a.id === sourceAccountId);
  const normSourcePlId = normalizePlaylistInput(selectedSourceAcc?.platform, sourcePlaylistId);
  const activeCreateSources = [
    { accountId: sourceAccountId, normId: normSourcePlId },
    ...(syncMode === 'BIDIRECTIONAL'
      ? []
      : extraSourceSlots.map((s) => {
          const acc = accounts.find((a) => a.id === s.accountId);
          return {
            accountId: s.accountId,
            normId: normalizePlaylistInput(acc?.platform, s.playlistId),
          };
        })),
  ];
  const hasSelfSyncTarget = activeCreateSources.some(
    (src) =>
      Boolean(src.accountId && src.normId) &&
      targets.some((t) => {
        if (t.accountId !== src.accountId) return false;
        const dstAcc = accounts.find((a) => a.id === t.accountId);
        return normalizePlaylistInput(dstAcc?.platform, t.playlistId) === src.normId;
      }),
  );
  const isSourceReadOnlyBidirectional =
    syncMode === 'BIDIRECTIONAL' && isPublicOnlyAccount(selectedSourceAcc);
  const hasReadOnlyTarget = targets.some((t) =>
    isPublicOnlyAccount(accounts.find((a) => a.id === t.accountId)),
  );
  const hasYouTubeLikedTarget = targets.some((t) => {
    const acc = accounts.find((a) => a.id === t.accountId);
    if (!acc || (acc.platform !== 'youtube' && acc.platform !== 'youtube_music')) return false;
    const norm = normalizePlaylistInput(acc.platform, t.playlistId);
    return /^(ll|vlll|lm|vllm|liked)$/i.test(norm);
  });
  const hasAppleDeleteSide =
    (syncMode === 'MIRROR' || syncMode === 'BIDIRECTIONAL') &&
    (targets.some((t) => accounts.find((a) => a.id === t.accountId)?.platform === 'apple_music') ||
      (syncMode === 'BIDIRECTIONAL' && selectedSourceAcc?.platform === 'apple_music'));

  return (
    <div className="space-y-5">
      <div className="flex items-center justify-between gap-3 flex-wrap">
        <PageTabs<RulesSubTab>
          value={rulesTab}
          onChange={handleRulesTabChange}
          ariaLabel={t('app.automationRules')}
          options={[
            { value: 'standard', label: t('rules.tabStandard'), icon: ListMusic },
            { value: 'ephemeral', label: t('rules.tabEphemeral'), icon: Archive },
            { value: 'creators', label: t('rules.tabCreators'), icon: Radio },
            {
              value: 'history',
              label: t('rules.tabHistory'),
              icon: History,
              badge: runs.filter((r) => r.status === 'RUNNING').length || undefined,
            },
          ]}
        />

        {rulesTab === 'standard' && rules.length > 0 && (
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {rules.length > 1 && (
              <Button
                variant="secondary"
                size="sm"
                loading={syncingAll}
                onClick={onSyncAllRules}
              >
                {!syncingAll && <Play className="size-3.5 text-[#b9481d] dark:text-[#ee8358]" />}
                {syncingAll ? t('common.syncingAll') : t('rules.syncAll')}
              </Button>
            )}
            <Button
              type="button"
              variant={createOpen ? 'secondary' : 'primary'}
              size="sm"
              onClick={toggleCreateForm}
            >
              {createOpen ? (
                <>
                  <ChevronUp className="size-3.5" />
                  {t('rules.hideForm')}
                </>
              ) : (
                <>
                  <Plus className="size-3.5" />
                  {t('rules.newSyncRule')}
                </>
              )}
            </Button>
          </div>
        )}
        {rulesTab === 'ephemeral' && (
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={accounts.length === 0 || !hasWritableAccounts}
              onClick={() => ephemeralPanelRef.current?.openManualModal()}
            >
              <Link2 className="size-3.5" />
              {t('ephemeral.manualAddBtnShort')}
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={ephemeralScanning}
              onClick={() => ephemeralPanelRef.current?.scanNow()}
            >
              {!ephemeralScanning && <RefreshCw className="size-3.5" />}
              {ephemeralScanning ? t('ephemeral.scanning') : t('ephemeral.scanBtn')}
            </Button>
          </div>
        )}
        {rulesTab === 'history' && (
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            <Button
              type="button"
              variant={historyTerminalOpen ? 'primary' : 'secondary'}
              size="sm"
              onClick={() => historyPageRef.current?.toggleTerminal()}
            >
              <Terminal className="size-3.5" />
              <RulesLiveLogsLabel terminalOpen={historyTerminalOpen} />
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={historyLoading}
              onClick={() => historyPageRef.current?.refresh()}
            >
              {!historyLoading && <RefreshCw className="size-3.5" />}
              {t('history.refresh')}
            </Button>
          </div>
        )}
      </div>

      {rulesTab === 'ephemeral' && (
        <Suspense fallback={<PageSuspenseFallback compact />}>
          <EphemeralArchivePanel
            ref={ephemeralPanelRef}
            accounts={accounts}
            onNotify={onNotify}
            onSyncRule={onSyncRule}
            onRefreshParent={onRefresh}
            busyRuleIds={busyRuleIds}
            hideInlineActions
            onScanningChange={setEphemeralScanning}
          />
        </Suspense>
      )}

      {rulesTab === 'creators' && (
        <Suspense fallback={<PageSuspenseFallback compact />}>
          <VideoCreatorFeedPanel
            accounts={accounts}
            onNotify={onNotify}
            onRefreshGlobal={onRefresh}
          />
        </Suspense>
      )}

      {rulesTab === 'history' && (
        <Suspense fallback={<PageSuspenseFallback compact />}>
          <HistoryPage
            ref={historyPageRef}
            rules={rules}
            runs={runs}
            onRefreshRuns={onRefresh}
            embedded
            hideInlineActions
            onTerminalOpenChange={setHistoryTerminalOpen}
            onLoadingChange={setHistoryLoading}
          />
        </Suspense>
      )}

      {rulesTab === 'standard' && (
      <>
      {/* Create Rule Form (only rendered when creating or when no rules exist yet) */}
      {(createOpen || rules.length === 0) && (
      <form onSubmit={handleCreate}>
        <Card>
          <div
            role={rules.length > 0 ? 'button' : undefined}
            tabIndex={rules.length > 0 ? 0 : undefined}
            onClick={rules.length > 0 ? toggleCreateForm : undefined}
            onKeyDown={
              rules.length > 0
                ? (e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      toggleCreateForm();
                    }
                  }
                : undefined
            }
            aria-expanded={createOpen}
            className={cn(
              'px-5 py-4 flex items-center justify-between gap-4',
              createOpen ? 'rounded-t-[11px]' : 'rounded-[11px]',
              rules.length > 0 &&
                'cursor-pointer select-none hover:bg-slate-50/80 dark:hover:bg-zinc-800/40 transition-colors',
            )}
          >
            <div className="min-w-0 space-y-0.5">
              <h2 className="text-[15px] font-semibold text-slate-900 dark:text-zinc-100">
                {t('rules.newPlaylistSyncRule')}
              </h2>
              <p className="text-xs text-slate-500 dark:text-zinc-400">
                {t('rules.chooseASyncMode')}
              </p>
            </div>
            <div className="flex items-center gap-2.5 shrink-0 min-h-6">
              {createOpen && <SyncModeBadge mode={syncMode} />}
              {rules.length > 0 && (
                <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-500 dark:text-zinc-400">
                  {createOpen ? (
                    <>
                      {t('rules.collapse')}
                      <ChevronUp className="size-4" />
                    </>
                  ) : (
                    <>
                      {t('rules.expand')}
                      <ChevronDown className="size-4" />
                    </>
                  )}
                </span>
              )}
            </div>
          </div>

          {createOpen && (
          <div className="border-t border-slate-200 dark:border-zinc-800">
          <CardBody className="space-y-5">
            {/* Step 1: Sync Mode Selector */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="size-5 rounded-md bg-slate-200 dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 text-[11px] font-medium font-mono inline-grid place-items-center shrink-0">
                    1
                  </span>
                  <span className="text-sm font-medium text-slate-900 dark:text-zinc-100">
                    {t('rules.selectSyncMode')}
                  </span>
                </div>
                <span className="text-xs text-slate-500 dark:text-zinc-400">
                  {t('rules.controlsSyncDirectionAnd')}
                </span>
              </div>

              {renderSyncModeCards(syncMode, handleCreateSyncModeChange)}
            </div>

            {/* Step 2 & 3: Source & Target Playlists */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
              {/* Source / Peer A Panel (supports N -> 1 multi-source aggregation) */}
              <div className="space-y-3">
                <div className="rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 p-4 space-y-3.5">
                  <div className="flex items-center justify-between gap-2 min-h-7">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="size-5 rounded-md bg-slate-200 dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 text-[11px] font-medium font-mono inline-grid place-items-center shrink-0">
                        2
                      </span>
                      <span className="text-sm font-medium text-slate-900 dark:text-zinc-100 truncate">
                        {syncMode === 'BIDIRECTIONAL'
                          ? t('rules.playlistABidirectionalPeer')
                          : extraSourceSlots.length > 0
                            ? t('rules.primarySource1')
                            : t('rules.sourcePlaylist2')}
                      </span>
                    </div>
                    <span className="text-xs text-slate-500 dark:text-zinc-400 shrink-0">
                      {syncMode === 'BIDIRECTIONAL'
                        ? t('rules.readWrite')
                        : t('rules.readOnlySource')}
                    </span>
                  </div>

                  <FormField
                    label={
                      syncMode === 'BIDIRECTIONAL'
                        ? t('rules.peerAAccount')
                        : t('rules.sourceAccount')
                    }
                    htmlFor="rule-source-account"
                  >
                    <Select
                      id="rule-source-account"
                      value={sourceAccountId}
                      onChange={(e) => {
                        setSourceAccountId(e.target.value);
                        setSourcePlaylistId('');
                      }}
                      required
                      options={buildAccountSelectOptions(
                        syncMode === 'BIDIRECTIONAL'
                          ? t('rules.selectPeerAAccount')
                          : t('rules.selectSourceAccount'),
                      )}
                    />
                  </FormField>

                  {sourcePlaylists.length > 0 && (
                    <FormField
                      label={t('rules.selectPlaylist')}
                      htmlFor="rule-source-playlist-select"
                    >
                      <Select
                        id="rule-source-playlist-select"
                        value={sourcePlaylistId}
                        onChange={(e) => setSourcePlaylistId(e.target.value)}
                      >
                        <option value="">
                          {t('rules.chooseFromListOr')}
                        </option>
                        {sourcePlaylists.map((p) => (
                          <option key={p.id} value={p.id}>
                            {p.name}{' '}
                            {p.trackCount !== undefined
                              ? t('rules.tracks', { pTrackCount: p.trackCount })
                              : ''}
                          </option>
                        ))}
                      </Select>
                    </FormField>
                  )}

                  <FormField
                    label={t('rules.playlistIdPublicUrl')}
                    htmlFor="rule-source-playlist-id"
                  >
                    <Input
                      id="rule-source-playlist-id"
                      mono
                      value={sourcePlaylistId}
                      onChange={(e) => setSourcePlaylistId(e.target.value)}
                      required
                      placeholder={t('rules.pastePlaylistIdOr')}
                    />
                  </FormField>
                </div>

                {/* Extra Sources (N -> 1 Aggregation) */}
                {syncMode !== 'BIDIRECTIONAL' &&
                  extraSourceSlots.map((slot, idx) => {
                    const slotAcc = accounts.find((a) => a.id === slot.accountId);
                    const isPublicOnly = isPublicOnlyAccount(slotAcc);
                    const slotPlaylists = sourcePlaylistsByAccount[slot.accountId] ?? [];

                    return (
                      <div
                        key={slot.key}
                        className="rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 p-4 space-y-3.5"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="size-5 rounded-md bg-stone-200/80 dark:bg-zinc-800/70 text-[#b9481d] dark:text-[#f09a75] text-[11px] font-medium font-mono inline-grid place-items-center shrink-0">
                              +{idx + 1}
                            </span>
                            <span className="text-sm font-medium text-slate-900 dark:text-zinc-100 truncate">
                              {t('rules.extraSource', { idx2: idx + 2 })}
                            </span>
                            {slotAcc && <PlatformBadge platform={slotAcc.platform} />}
                          </div>
                          <Button
                            variant="ghost"
                            size="xs"
                            iconOnly
                            onClick={() => removeExtraSourceSlot(slot.key)}
                            aria-label={t('rules.removeExtraSourcePlaylist')}
                            title={t('rules.removeThisExtraSource')}
                          >
                            <X className="size-3.5" />
                          </Button>
                        </div>

                        <FormField
                          label={t('rules.extraSourceAccount')}
                          htmlFor={`extra-src-acc-${slot.key}`}
                        >
                          <Select
                            id={`extra-src-acc-${slot.key}`}
                            value={slot.accountId}
                            onChange={(e) =>
                              updateExtraSourceSlot(slot.key, {
                                accountId: e.target.value,
                                playlistId: '',
                                playlistName: undefined,
                              })
                            }
                            required
                            options={buildAccountSelectOptions(
                              t('rules.selectExtraSourceAccount'),
                            )}
                          />
                        </FormField>

                        {!isPublicOnly && slotPlaylists.length > 0 && (
                          <FormField
                            label={t('rules.selectPlaylist')}
                            htmlFor={`extra-src-pl-${slot.key}`}
                          >
                            <Select
                              id={`extra-src-pl-${slot.key}`}
                              value={slot.playlistId}
                              onChange={(e) => {
                                const plId = e.target.value;
                                const matched = slotPlaylists.find((p) => p.id === plId);
                                updateExtraSourceSlot(slot.key, {
                                  playlistId: plId,
                                  playlistName: matched?.name,
                                });
                              }}
                            >
                              <option value="">
                                {t('rules.chooseFromListOr')}
                              </option>
                              {slotPlaylists.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name}
                                  {p.trackCount !== undefined
                                    ? t('rules.tracks2', { pTrackCount: p.trackCount })
                                    : ''}
                                </option>
                              ))}
                            </Select>
                          </FormField>
                        )}

                        <FormField
                          label={
                            isPublicOnly
                              ? t('rules.publicPlaylistUrlId')
                              : t('rules.playlistIdPublicUrl')
                          }
                          htmlFor={`extra-src-pl-id-${slot.key}`}
                          help={
                            isPublicOnly
                              ? t('rules.publicReadOnlyMode')
                              : undefined
                          }
                        >
                          <Input
                            id={`extra-src-pl-id-${slot.key}`}
                            mono
                            value={slot.playlistId}
                            onChange={(e) =>
                              updateExtraSourceSlot(slot.key, { playlistId: e.target.value })
                            }
                            required
                            placeholder={
                              isPublicOnly
                                ? t('rules.pastePublicPlaylistUrl')
                                : t('rules.pastePlaylistIdOr2')
                            }
                          />
                        </FormField>
                      </div>
                    );
                  })}

                {syncMode !== 'BIDIRECTIONAL' && extraSourceSlots.length > 0 && (
                  <div className="rounded-lg bg-stone-100 dark:bg-zinc-800/40 border border-stone-200 dark:border-zinc-700/60 px-3.5 py-2.5 flex items-start gap-2 text-xs text-stone-900 dark:text-[#f09a75] leading-relaxed">
                    <Layers className="size-4 text-[#b9481d] dark:text-[#ee8358] shrink-0 mt-0.5" />
                    <span>
                      {t('rules.multiSourceAggregation1', { extraSourceSlotsLength: 1 + extraSourceSlots.length })}
                    </span>
                  </div>
                )}

                {syncMode !== 'BIDIRECTIONAL' ? (
                  <div className="space-y-1.5">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={targets.length > 1 || extraSourceSlots.length >= 9}
                      onClick={addExtraSourceSlot}
                      className="w-full"
                    >
                      <Plus className="size-3.5" />
                      {t('rules.addAnotherSourceAggregation')}
                    </Button>
                    {targets.length > 1 && (
                      <p className="text-[11.5px] text-slate-500 dark:text-zinc-400 px-1">
                        {t('rules.multiTargetFanOut', { targetsLength: targets.length })}
                      </p>
                    )}
                  </div>
                ) : (
                  <p className="text-[11.5px] text-slate-500 dark:text-zinc-400 px-1">
                    {t('rules.bidirectionalSyncOnlySupports2')}
                  </p>
                )}
              </div>

              {/* Targets / Peer B Panel (supports 1 -> N multi-platform fan-out!) */}
              <div className="space-y-3">
                {targets.map((slot, idx) => {
                  const slotPlaylists = playlistsByAccount[slot.accountId] ?? [];
                  const isCreating = creatingPlaylistKey === slot.key;

                  return (
                    <div
                      key={slot.key}
                      className="rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 p-4 space-y-3.5"
                    >
                      <div className="flex items-center justify-between gap-2 min-h-7">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="size-5 rounded-md bg-slate-200 dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 text-[11px] font-medium font-mono inline-grid place-items-center shrink-0">
                            {idx + 3}
                          </span>
                          <span className="text-sm font-medium text-slate-900 dark:text-zinc-100 truncate">
                            {syncMode === 'BIDIRECTIONAL'
                              ? t('rules.playlistBBidirectionalPeer')
                              : extraSourceSlots.length > 0
                                ? t('rules.combinedTargetPlaylist')
                                : t('rules.targetPlaylist2')}
                            {targets.length > 1 ? ` #${idx + 1}` : ''}
                          </span>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          {slot.accountId && (
                            <Button
                              variant="ghost"
                              size="xs"
                              loading={isCreating}
                              onClick={() => handleQuickCreatePlaylist(slot)}
                              className="text-[#b9481d] dark:text-[#ee8358]"
                            >
                              {!isCreating && <FolderPlus className="size-3.5" />}
                              {t('rules.newPlaylist')}
                            </Button>
                          )}
                          {targets.length > 1 && (
                            <Button
                              variant="ghost"
                              size="xs"
                              iconOnly
                              onClick={() => removeTargetSlot(slot.key)}
                              aria-label={t('rules.removeThisTarget')}
                            >
                              <X className="size-3.5" />
                            </Button>
                          )}
                        </div>
                      </div>

                      <FormField
                        label={
                          syncMode === 'BIDIRECTIONAL'
                            ? t('rules.peerBAccount')
                            : t('common.targetAccount')
                        }
                        htmlFor={`target-acc-${slot.key}`}
                      >
                        <Select
                          id={`target-acc-${slot.key}`}
                          value={slot.accountId}
                          onChange={(e) =>
                            updateTargetSlot(slot.key, {
                              accountId: e.target.value,
                              playlistId: '',
                            })
                          }
                          required
                          options={buildAccountSelectOptions(
                            syncMode === 'BIDIRECTIONAL'
                              ? t('rules.selectPeerBAccount')
                              : t('rules.selectTargetAccount'),
                          )}
                        />
                      </FormField>

                      {slotPlaylists.length > 0 && (
                        <FormField
                          label={
                            syncMode === 'BIDIRECTIONAL'
                              ? t('rules.selectEditablePlaylist')
                              : t('rules.selectEditableTargetPlaylist')
                          }
                          htmlFor={`target-pl-${slot.key}`}
                        >
                          <Select
                            id={`target-pl-${slot.key}`}
                            value={slot.playlistId}
                            onChange={(e) =>
                              updateTargetSlot(slot.key, { playlistId: e.target.value })
                            }
                          >
                            <option value="">{t('common.selectAPlaylist')}</option>
                            {slotPlaylists.map((p) => {
                              const isSameAsSource = activeCreateSources.some(
                                (src) =>
                                  Boolean(src.accountId && src.normId) &&
                                  slot.accountId === src.accountId &&
                                  p.id === src.normId,
                              );
                              return (
                                <option key={p.id} value={p.id} disabled={isSameAsSource}>
                                  {p.name}
                                  {p.trackCount !== undefined
                                    ? t('rules.tracks2', { pTrackCount: p.trackCount })
                                    : ''}
                                  {isSameAsSource
                                    ? t('rules.sameAsSource')
                                    : ''}
                                </option>
                              );
                            })}
                          </Select>
                        </FormField>
                      )}

                      <FormField
                        label={
                          syncMode === 'BIDIRECTIONAL'
                            ? t('rules.playlistId')
                            : t('rules.targetPlaylistId')
                        }
                        htmlFor={`target-pl-id-${slot.key}`}
                      >
                        <Input
                          id={`target-pl-id-${slot.key}`}
                          mono
                          value={slot.playlistId}
                          onChange={(e) =>
                            updateTargetSlot(slot.key, { playlistId: e.target.value })
                          }
                          required
                          placeholder={t('rules.spotifyPlaylistIdOr')}
                        />
                      </FormField>
                    </div>
                  );
                })}

                {extraSourceSlots.length === 0 ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={addTargetSlot}
                    className="w-full"
                  >
                    <Plus className="size-3.5" />
                    {syncMode === 'BIDIRECTIONAL'
                      ? t('rules.addAnotherBidirectionalPeer')
                      : t('rules.addAnotherTarget1')}
                  </Button>
                ) : (
                  <p className="text-[11.5px] text-slate-500 dark:text-zinc-400 px-1">
                    {t('rules.multiSourceAggregationN')}
                  </p>
                )}
              </div>
            </div>

            {hasSelfSyncTarget && (
              <AlertBanner
                tone="error"
                title={t('rules.sourceAndTargetPlaylists3')}
                description={t('rules.aPlaylistCannotBe')}
              />
            )}

            {isSourceReadOnlyBidirectional && (
              <AlertBanner
                tone="warning"
                title={t('rules.bidirectionalSyncRequiresWrite')}
                description={t('rules.sourceReadOnlyBiDesc', {
                  platform: selectedSourceAcc
                    ? getPlatformLabel(selectedSourceAcc.platform, isEn)
                    : t('common.thisPlatform'),
                })}
              />
            )}

            {hasReadOnlyTarget && (
              <AlertBanner
                tone="warning"
                title={t('rules.targetAccountIsIn')}
                description={t('rules.publicReadOnlyMode2')}
              />
            )}

            {hasYouTubeLikedTarget && (
              <AlertBanner
                tone="warning"
                title={t('rules.youtubeLikedTargetWarnTitle')}
                description={t('rules.youtubeLikedTargetWarnDesc')}
              />
            )}

            {hasAppleDeleteSide && (
              <AlertBanner
                tone="info"
                title={t('rules.appleMusicTrackRemoval')}
                description={t('rules.removingTracksFromApple')}
              />
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-1">
              <FormField
                label={t('rules.ruleNameOptional')}
                htmlFor="rule-name"
                help={t('rules.defaultsToACombination')}
              >
                <Input
                  id="rule-name"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder={t('rules.eGDailyFavorites')}
                />
              </FormField>

              <FormField
                label={t('rules.pollingIntervalMinutes')}
                htmlFor="rule-poll-interval"
                help={t('rules.range51440Minutes')}
              >
                <Input
                  id="rule-poll-interval"
                  type="number"
                  mono
                  min={5}
                  max={1440}
                  value={pollIntervalMinutes}
                  onChange={(e) => setPollIntervalMinutes(Number(e.target.value))}
                />
              </FormField>
            </div>

            <div className="rounded-xl border border-slate-200/90 dark:border-zinc-800 bg-slate-50/50 dark:bg-zinc-900/40 p-3.5 space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-900 dark:text-zinc-100">
                    <Moon className="size-3.5 text-[#b9481d] dark:text-[#ee8358] shrink-0" />
                    <span>{t('rules.idleSyncTitle')}</span>
                  </div>
                  <p className="text-[11.5px] text-slate-500 dark:text-zinc-400">
                    {t('rules.idleSyncDesc')}
                  </p>
                </div>
                <Switch
                  checked={idleSyncOnly}
                  onChange={setIdleSyncOnly}
                  ariaLabel={t('rules.idleSyncTitle')}
                />
              </div>

              {idleSyncOnly && (
                <div className="pt-2.5 border-t border-slate-200/80 dark:border-zinc-800 space-y-2.5">
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="w-32">
                      <FormField label={t('rules.idleStartTime')} htmlFor="rule-idle-start">
                        <TimePicker
                          id="rule-idle-start"
                          value={idleStartTime}
                          onChange={setIdleStartTime}
                        />
                      </FormField>
                    </div>
                    <div className="w-32">
                      <FormField label={t('rules.idleEndTime')} htmlFor="rule-idle-end">
                        <TimePicker
                          id="rule-idle-end"
                          value={idleEndTime}
                          onChange={setIdleEndTime}
                        />
                      </FormField>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {[
                        { label: t('rules.idlePresetMidnight'), start: '00:00', end: '07:00' },
                        { label: t('rules.idlePresetNight'), start: '23:00', end: '07:00' },
                        { label: t('rules.idlePresetEarly'), start: '02:00', end: '06:00' },
                        { label: t('rules.idlePresetWork'), start: '09:00', end: '18:00' },
                      ].map((preset) => {
                        const active =
                          idleStartTime === preset.start && idleEndTime === preset.end;
                        return (
                          <button
                            key={`${preset.start}-${preset.end}`}
                            type="button"
                            onClick={() => {
                              setIdleStartTime(preset.start);
                              setIdleEndTime(preset.end);
                            }}
                            className={cn(
                              'h-[34px] px-2.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer',
                              active
                                ? 'bg-stone-100 dark:bg-zinc-800/60 border-stone-400 dark:border-zinc-700 text-[#b9481d] dark:text-[#ee8358]'
                                : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-400 hover:bg-slate-50 dark:hover:bg-zinc-800',
                            )}
                          >
                            {preset.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                  <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                    {t('rules.idleCrossMidnightHint')}
                  </p>
                </div>
              )}
            </div>

            <VersionPriorityPicker value={versionPref} onChange={setVersionPref} />

            {(() => {
              const videoTargetAcc = targets
                .map((slot) => accounts.find((a) => a.id === slot.accountId))
                .find((acc): acc is PlatformAccountDto => Boolean(acc && isVideoPlatform(acc.platform)));
              if (!videoTargetAcc || !isVideoPlatform(videoTargetAcc.platform)) return null;
              return (
                <VideoMatchOptionsPanel
                  targetPlatform={videoTargetAcc.platform}
                  targetAccountId={videoTargetAcc.id}
                  value={videoOptions}
                  onChange={setVideoOptions}
                />
              );
            })()}

            {(() => {
              const srcAcc = accounts.find((a) => a.id === sourceAccountId);
              const hasMixedSource =
                (srcAcc &&
                  (isVideoPlatform(srcAcc.platform) || srcAcc.platform === 'youtube_music')) ||
                extraSourceSlots.some((s) => {
                  const a = accounts.find((acc) => acc.id === s.accountId);
                  return a && (isVideoPlatform(a.platform) || a.platform === 'youtube_music');
                });
              if (!hasMixedSource) return null;
              return (
                <label className="flex items-start gap-2.5 p-3 rounded-lg bg-stone-100/60 dark:bg-zinc-800/20 border border-stone-200/80 dark:border-zinc-700/50 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={skipNonMusic}
                    onChange={(e) => setSkipNonMusic(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 dark:border-zinc-600 text-[#b9481d] focus:ring-[#d85a2b]/30"
                  />
                  <div className="space-y-0.5">
                    <div className="text-xs font-medium text-slate-900 dark:text-zinc-100">
                      {t('rules.skipNonMusicTitle')}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                      {t('rules.skipNonMusicDesc')}
                    </div>
                  </div>
                </label>
              );
            })()}
            <div className="flex items-center justify-between gap-3 p-3 rounded-xl bg-stone-100/60 dark:bg-zinc-800/20 border border-stone-200/80 dark:border-zinc-700/50">
              <div className="min-w-0 space-y-0.5">
                <div className="text-xs font-medium text-stone-900 dark:text-zinc-100">
                  {t('rules.includeUnavailableTitle')}
                </div>
                <div className="text-[11px] text-stone-500 dark:text-zinc-400">
                  {t('rules.includeUnavailableDesc')}
                </div>
              </div>
              <Switch
                checked={includeUnavailable}
                onChange={setIncludeUnavailable}
                ariaLabel={t('rules.includeUnavailableTitle')}
              />
            </div>
          </CardBody>

          <CardFooter>
            <Button type="submit" variant="primary" loading={submitting} disabled={hasSelfSyncTarget}>
              {!submitting && <Plus className="size-4" />}
              {submitting
                ? t('rules.creating')
                : targets.length > 1
                  ? t('rules.createRules', { targetsLength: targets.length })
                  : extraSourceSlots.length > 0 && syncMode !== 'BIDIRECTIONAL'
                    ? t('rules.createAggregationRule1', { extraSourceSlotsLength: 1 + extraSourceSlots.length })
                    : t('rules.createSyncRule')}
            </Button>
          </CardFooter>
          </div>
          )}
        </Card>
      </form>
      )}

      {/* Configured Rules Studio Deck */}
      {rules.length === 0 ? (
        <EmptyState
          illustration={<SyncRulesEmblem />}
          title={t('rules.noSyncRulesYet')}
          description={t('rules.connectYourSourceAnd')}
        />
      ) : (
        <ReelToReelRulesDeck
          orderedRules={orderedRules}
          runs={runs}
          busyRuleIds={busyRuleIds}
          dryRunLoadingId={dryRunLoadingId}
          diffLoadingId={diffLoadingId}
          retryingNotFoundRuleId={retryingNotFoundRuleId}
          draggingRuleId={draggingRuleId}
          dragOverRuleId={dragOverRuleId}
          reorderingRules={reorderingRules}
          isEn={isEn}
          locale={locale}
          syncModeLabels={syncModeLabels}
          t={t}
          onDragStartRule={setDraggingRuleId}
          onDragOverRule={(id) => {
            if (dragOverRuleId !== id) setDragOverRuleId(id);
          }}
          onDragLeaveRule={(id) => {
            if (dragOverRuleId === id) setDragOverRuleId(null);
          }}
          onDropRule={handleRuleDrop}
          onDragEndRule={() => {
            setDraggingRuleId(null);
            setDragOverRuleId(null);
          }}
          onMoveRuleByOffset={moveRuleByOffset}
          onToggleRule={(rule) => void handleToggle(rule)}
          onOpenDiff={(id) => void handleOpenDiff(id)}
          onDryRun={(id) => void handleDryRun(id)}
          onRetryNotFound={(rule) => void handleRetryRuleNotFound(rule)}
          onSyncRule={onSyncRule}
          onCancelSyncRule={onCancelSyncRule}
          onCloneRule={handleCloneRule}
          onEditRule={openEditModal}
          onDeleteRule={(rule) => void handleDelete(rule)}
        />
      )}

      {/* Edit Rule Modal */}
      {(() => {
        const editSrcAcc = accounts.find((a) => a.id === editSourceAccountId);
        const editDstAcc = accounts.find((a) => a.id === editTargetAccountId);
        const editNormSrcPl = normalizePlaylistInput(editSrcAcc?.platform, editSourcePlaylistId);
        const editNormDstPl = normalizePlaylistInput(editDstAcc?.platform, editTargetPlaylistId);
        const activeEditExtras = editSyncMode === 'BIDIRECTIONAL' ? [] : editExtraSourceSlots;
        const allEditNormalizedSources = [
          { accountId: editSourceAccountId, normId: editNormSrcPl },
          ...activeEditExtras.map((s) => {
            const acc = accounts.find((a) => a.id === s.accountId);
            return {
              accountId: s.accountId,
              normId: normalizePlaylistInput(acc?.platform, s.playlistId),
            };
          }),
        ];
        const editHasSelfSync = Boolean(
          editTargetAccountId &&
            editNormDstPl &&
            allEditNormalizedSources.some(
              (src) =>
                Boolean(src.accountId && src.normId) &&
                src.accountId === editTargetAccountId &&
                src.normId === editNormDstPl,
            ),
        );
        const prevExtraSig = (editingRule?.extraSources ?? [])
          .map((s) => `${s.accountId}:${s.playlistId.trim()}`)
          .join('|');
        const nextExtraSig = activeEditExtras
          .filter((s) => s.accountId && s.playlistId.trim())
          .map((s) => `${s.accountId}:${s.playlistId.trim()}`)
          .join('|');
        const editEndpointsChanged = Boolean(
          editingRule &&
            (editSourceAccountId !== editingRule.sourceAccountId ||
              editTargetAccountId !== editingRule.targetAccountId ||
              editSourcePlaylistId.trim() !== editingRule.sourcePlaylistId.trim() ||
              editTargetPlaylistId.trim() !== editingRule.targetPlaylistId.trim() ||
              prevExtraSig !== nextExtraSig),
        );
        const editSourcePlatforms = [
          ...new Set(
            [
              editSrcAcc?.platform,
              ...activeEditExtras.map((s) => accounts.find((a) => a.id === s.accountId)?.platform),
            ].filter((p): p is NonNullable<typeof p> => Boolean(p)),
          ),
        ];
        const editSourceReadOnlyBi =
          editSyncMode === 'BIDIRECTIONAL' && isPublicOnlyAccount(editSrcAcc);
        const editHasYouTubeLikedTarget = Boolean(
          editDstAcc &&
            (editDstAcc.platform === 'youtube' || editDstAcc.platform === 'youtube_music') &&
            /^(ll|vlll|lm|vllm|liked)$/i.test(
              normalizePlaylistInput(editDstAcc.platform, editTargetPlaylistId),
            ),
        );
        const editHasAppleDelete =
          (editSyncMode === 'MIRROR' || editSyncMode === 'BIDIRECTIONAL') &&
          (editDstAcc?.platform === 'apple_music' ||
            (editSyncMode === 'BIDIRECTIONAL' && editSrcAcc?.platform === 'apple_music'));

        return (
          <Modal
            open={Boolean(editingRule)}
            onClose={() => setEditingRule(null)}
            size="xl"
            title={t('rules.editSyncRule')}
            description={
              editingRule
                ? t('rules.editRuleSettingsSource')
                : undefined
            }
            footer={
              <>
                <Button variant="secondary" onClick={() => setEditingRule(null)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  type="submit"
                  form="edit-rule-form"
                  variant="primary"
                  loading={savingEdit}
                  disabled={editHasSelfSync}
                >
                  {savingEdit ? t('common.saving') : t('rules.saveChanges')}
                </Button>
              </>
            }
          >
            <form id="edit-rule-form" onSubmit={handleSaveEdit} className="space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <SegmentedControl<'basic' | 'endpoints' | 'advanced'>
                  value={editTab}
                  onChange={setEditTab}
                  options={[
                    { value: 'basic', label: t('rules.generalPolicy') },
                    { value: 'endpoints', label: t('rules.sourceTarget') },
                    { value: 'advanced', label: t('rules.filtersSafetyReset') },
                  ]}
                />
                {editingRule && (
                  <div className="flex items-center gap-2 flex-wrap text-xs text-slate-500 dark:text-zinc-400">
                    {editSourcePlatforms.map((platform) => (
                      <PlatformBadge key={platform} platform={platform} />
                    ))}
                    {activeEditExtras.length > 0 && (
                      <Pill tone="info" mono>
                        {t('rules.multiSource12', { activeEditExtrasLength: 1 + activeEditExtras.length })}
                      </Pill>
                    )}
                    {editSyncMode === 'BIDIRECTIONAL' ? (
                      <ArrowLeftRight className="size-3.5 text-[#b9481d] dark:text-[#ee8358]" />
                    ) : (
                      <ArrowRight className="size-3.5 text-slate-400 dark:text-zinc-500" />
                    )}
                    {editDstAcc && <PlatformBadge platform={editDstAcc.platform} />}
                  </div>
                )}
              </div>

              {editHasSelfSync && (
                <AlertBanner
                  tone="error"
                  title={t('rules.sourceAndTargetPlaylists3')}
                  description={t('rules.aPlaylistCannotBe2')}
                />
              )}

              {/* Tab 1: Basic & Strategy */}
              {editTab === 'basic' && (
                <div className="space-y-4">
                  <div className="grid grid-cols-1 md:grid-cols-3 gap-4 items-start">
                    <div className="md:col-span-2">
                      <FormField label={t('rules.ruleName')} htmlFor="edit-rule-name">
                        <Input
                          id="edit-rule-name"
                          value={editName}
                          onChange={(e) => setEditName(e.target.value)}
                          required
                          placeholder={t('rules.eGDailyFavorites')}
                        />
                      </FormField>
                    </div>

                    <FormField label={t('rules.scheduledPolling')} htmlFor="edit-rule-enabled">
                      <div className="w-full h-9 px-3 rounded-lg border border-stone-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 text-xs font-medium flex items-center justify-between gap-2">
                        <span
                          className={cn(
                            'truncate',
                            editEnabled
                              ? 'text-stone-900 dark:text-zinc-100'
                              : 'text-stone-500 dark:text-zinc-400',
                          )}
                        >
                          {editEnabled
                            ? t('rules.scheduledSyncEnabled')
                            : t('rules.scheduledSyncPaused')}
                        </span>
                        <Switch
                          id="edit-rule-enabled"
                          size="sm"
                          checked={editEnabled}
                          onChange={setEditEnabled}
                          ariaLabel={t('rules.scheduledPolling')}
                        />
                      </div>
                    </FormField>
                  </div>

                  <div className="space-y-4">
                    <FormField label={t('rules.syncMode')}>
                      {renderSyncModeCards(editSyncMode, handleEditSyncModeChange)}
                    </FormField>

                    <VersionPriorityPicker value={editVersionPref} onChange={setEditVersionPref} />

                    {editDstAcc && isVideoPlatform(editDstAcc.platform) && (
                      <VideoMatchOptionsPanel
                        targetPlatform={editDstAcc.platform}
                        targetAccountId={editDstAcc.id}
                        value={editVideoOptions}
                        onChange={setEditVideoOptions}
                      />
                    )}
                  </div>

                  {editSourceReadOnlyBi && (
                    <AlertBanner
                      tone="warning"
                      title={t('rules.bidirectionalSyncRequiresWrite')}
                      description={t('rules.editSourceReadOnlyBiDesc', {
                        platform: editSrcAcc
                          ? getPlatformLabel(editSrcAcc.platform, isEn)
                          : t('common.thisPlatform'),
                      })}
                    />
                  )}

                  {editHasYouTubeLikedTarget && (
                    <AlertBanner
                      tone="warning"
                      title={t('rules.youtubeLikedTargetWarnTitle')}
                      description={t('rules.youtubeLikedTargetWarnDesc')}
                    />
                  )}

                  {editHasAppleDelete && (
                    <AlertBanner
                      tone="info"
                      title={t('rules.appleMusicTrackRemoval')}
                      description={t('rules.removesTracksOnlyFrom')}
                    />
                  )}

                  <FormField
                    label={t('rules.pollingIntervalMinutes')}
                    htmlFor="edit-rule-poll"
                    help={t('rules.range51440Minutes')}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <div className="w-32">
                        <Input
                          id="edit-rule-poll"
                          type="number"
                          mono
                          min={5}
                          max={1440}
                          value={editPollInterval}
                          onChange={(e) => setEditPollInterval(Number(e.target.value))}
                        />
                      </div>
                      {[
                        { label: t('rules.n15m'), value: 15 },
                        { label: t('rules.n30m'), value: 30 },
                        { label: t('rules.n1h'), value: 60 },
                        { label: t('rules.n6h'), value: 360 },
                        { label: t('rules.n24h'), value: 1440 },
                      ].map((preset) => (
                        <button
                          key={preset.value}
                          type="button"
                          onClick={() => setEditPollInterval(preset.value)}
                          className={cn(
                            'h-8 px-2.5 rounded-md text-xs font-medium border transition-colors',
                            editPollInterval === preset.value
                              ? 'bg-stone-100 dark:bg-zinc-800/60 border-stone-400 dark:border-zinc-700 text-[#b9481d] dark:text-[#ee8358]'
                              : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-400 hover:bg-slate-50 dark:hover:bg-zinc-800',
                          )}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </FormField>

                  <div className="rounded-xl border border-slate-200/90 dark:border-zinc-800 bg-slate-50/50 dark:bg-zinc-900/40 p-3.5 space-y-3">
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 space-y-0.5">
                        <div className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-900 dark:text-zinc-100">
                          <Moon className="size-3.5 text-[#b9481d] dark:text-[#ee8358] shrink-0" />
                          <span>{t('rules.idleSyncTitle')}</span>
                        </div>
                        <p className="text-[11.5px] text-slate-500 dark:text-zinc-400">
                          {t('rules.idleSyncDesc')}
                        </p>
                      </div>
                      <Switch
                        checked={editIdleSyncOnly}
                        onChange={setEditIdleSyncOnly}
                        ariaLabel={t('rules.idleSyncTitle')}
                      />
                    </div>

                    {editIdleSyncOnly && (
                      <div className="pt-2.5 border-t border-slate-200/80 dark:border-zinc-800 space-y-2.5">
                        <div className="flex flex-wrap items-end gap-3">
                          <div className="w-32">
                            <FormField label={t('rules.idleStartTime')} htmlFor="edit-idle-start">
                              <TimePicker
                                id="edit-idle-start"
                                value={editIdleStartTime}
                                onChange={setEditIdleStartTime}
                              />
                            </FormField>
                          </div>
                          <div className="w-32">
                            <FormField label={t('rules.idleEndTime')} htmlFor="edit-idle-end">
                              <TimePicker
                                id="edit-idle-end"
                                value={editIdleEndTime}
                                onChange={setEditIdleEndTime}
                              />
                            </FormField>
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {[
                              { label: t('rules.idlePresetMidnight'), start: '00:00', end: '07:00' },
                              { label: t('rules.idlePresetNight'), start: '23:00', end: '07:00' },
                              { label: t('rules.idlePresetEarly'), start: '02:00', end: '06:00' },
                              { label: t('rules.idlePresetWork'), start: '09:00', end: '18:00' },
                            ].map((preset) => {
                              const active =
                                editIdleStartTime === preset.start &&
                                editIdleEndTime === preset.end;
                              return (
                                <button
                                  key={`${preset.start}-${preset.end}`}
                                  type="button"
                                  onClick={() => {
                                    setEditIdleStartTime(preset.start);
                                    setEditIdleEndTime(preset.end);
                                  }}
                                  className={cn(
                                    'h-[34px] px-2.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer',
                                    active
                                      ? 'bg-stone-100 dark:bg-zinc-800/60 border-stone-400 dark:border-zinc-700 text-[#b9481d] dark:text-[#ee8358]'
                                      : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-400 hover:bg-slate-50 dark:hover:bg-zinc-800',
                                  )}
                                >
                                  {preset.label}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                        <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                          {t('rules.idleCrossMidnightHint')}
                        </p>
                      </div>
                    )}
                  </div>

                  <FormField
                    label={t('rules.notesOptional')}
                    htmlFor="edit-rule-notes"
                    help={t('rules.recordThePurposeOr')}
                  >
                    <Textarea
                      id="edit-rule-notes"
                      rows={2}
                      value={editNotes}
                      onChange={(e) => setEditNotes(e.target.value)}
                      placeholder={t('rules.eGDailyCommute')}
                    />
                  </FormField>
                </div>
              )}

              {/* Tab 2: Source & Target Playlists */}
              {editTab === 'endpoints' && (
                <div className="space-y-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs text-slate-500 dark:text-zinc-400">
                      {t('rules.changeSourceTargetAccounts')}
                    </span>
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      disabled={activeEditExtras.length > 0}
                      title={
                        activeEditExtras.length > 0
                          ? t('rules.multiSourceAggregationRules')
                          : t('rules.swapSourceAndTarget')
                      }
                      onClick={handleSwapEditEndpoints}
                    >
                      <ArrowLeftRight className="size-3.5" />
                      {t('rules.swapDirection')}
                    </Button>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 items-start">
                    {/* Edit Source Panel + Extra Sources */}
                    <div className="space-y-3">
                      <div className="rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 p-4 space-y-3.5">
                        <div className="flex items-center justify-between gap-2 min-h-7">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-medium text-slate-900 dark:text-zinc-100">
                              {activeEditExtras.length > 0
                                ? t('rules.primarySource1')
                                : t('rules.sourcePlaylist3')}
                            </span>
                            {editSrcAcc && <PlatformBadge platform={editSrcAcc.platform} />}
                          </div>
                        </div>

                        <FormField label={t('rules.sourceAccount')} htmlFor="edit-src-account">
                          <Select
                            id="edit-src-account"
                            value={editSourceAccountId}
                            onChange={(e) => {
                              setEditSourceAccountId(e.target.value);
                              setEditSourcePlaylistId('');
                              setEditSourcePlaylistName('');
                            }}
                            required
                            options={buildAccountSelectOptions(
                              t('rules.selectSourceAccount'),
                            )}
                          />
                        </FormField>

                        {editSourcePlaylists.length > 0 && (
                          <FormField
                            label={t('rules.selectFromAccountPlaylists')}
                            htmlFor="edit-src-playlist-select"
                          >
                            <Select
                              id="edit-src-playlist-select"
                              value={editSourcePlaylistId}
                              onChange={(e) => {
                                const plId = e.target.value;
                                setEditSourcePlaylistId(plId);
                                const matched = editSourcePlaylists.find((p) => p.id === plId);
                                if (matched) setEditSourcePlaylistName(matched.name);
                              }}
                            >
                              <option value="">
                                {t('rules.chooseFromListOr')}
                              </option>
                              {editSourcePlaylists.map((p) => (
                                <option key={p.id} value={p.id}>
                                  {p.name}
                                  {p.trackCount !== undefined
                                    ? t('rules.tracks2', { pTrackCount: p.trackCount })
                                    : ''}
                                </option>
                              ))}
                            </Select>
                          </FormField>
                        )}

                        <FormField
                          label={t('rules.sourcePlaylistIdUrl')}
                          htmlFor="edit-src-playlist-id"
                        >
                          <Input
                            id="edit-src-playlist-id"
                            mono
                            value={editSourcePlaylistId}
                            onChange={(e) => setEditSourcePlaylistId(e.target.value)}
                            required
                            placeholder={t('rules.playlistIdOrPublic')}
                          />
                        </FormField>

                        <FormField
                          label={t('rules.sourceDisplayNameOptional')}
                          htmlFor="edit-src-playlist-name"
                        >
                          <Input
                            id="edit-src-playlist-name"
                            value={editSourcePlaylistName}
                            onChange={(e) => setEditSourcePlaylistName(e.target.value)}
                            placeholder={t('rules.leaveBlankToShow')}
                          />
                        </FormField>
                      </div>

                      {editSyncMode !== 'BIDIRECTIONAL' &&
                        editExtraSourceSlots.map((slot, idx) => {
                          const slotAcc = accounts.find((a) => a.id === slot.accountId);
                          const isPublicOnly = isPublicOnlyAccount(slotAcc);
                          const slotPlaylists = sourcePlaylistsByAccount[slot.accountId] ?? [];

                          return (
                            <div
                              key={slot.key}
                              className="rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 p-4 space-y-3.5"
                            >
                              <div className="flex items-center justify-between gap-2 min-h-7">
                                <div className="flex items-center gap-2 min-w-0">
                                  <span className="text-sm font-medium text-slate-900 dark:text-zinc-100 truncate">
                                    {t('rules.extraSource', { idx2: idx + 2 })}
                                  </span>
                                  {slotAcc && <PlatformBadge platform={slotAcc.platform} />}
                                </div>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="xs"
                                  iconOnly
                                  onClick={() => removeEditExtraSourceSlot(slot.key)}
                                  aria-label={t('rules.removeExtraSourcePlaylist')}
                                  title={t('rules.removeThisExtraSource')}
                                >
                                  <X className="size-3.5" />
                                </Button>
                              </div>

                              <FormField
                                label={t('rules.extraSourceAccount')}
                                htmlFor={`edit-extra-acc-${slot.key}`}
                              >
                                <Select
                                  id={`edit-extra-acc-${slot.key}`}
                                  value={slot.accountId}
                                  onChange={(e) =>
                                    updateEditExtraSourceSlot(slot.key, {
                                      accountId: e.target.value,
                                      playlistId: '',
                                      playlistName: '',
                                    })
                                  }
                                  required
                                  options={buildAccountSelectOptions(
                                    t('rules.selectExtraSourceAccount'),
                                  )}
                                />
                              </FormField>

                              {!isPublicOnly && slotPlaylists.length > 0 && (
                                <FormField
                                  label={t('rules.selectFromAccountPlaylists')}
                                  htmlFor={`edit-extra-pl-${slot.key}`}
                                >
                                  <Select
                                    id={`edit-extra-pl-${slot.key}`}
                                    value={slot.playlistId}
                                    onChange={(e) => {
                                      const plId = e.target.value;
                                      const matched = slotPlaylists.find((p) => p.id === plId);
                                      updateEditExtraSourceSlot(slot.key, {
                                        playlistId: plId,
                                        playlistName: matched?.name ?? slot.playlistName ?? '',
                                      });
                                    }}
                                  >
                                    <option value="">
                                      {t('rules.chooseFromListOr')}
                                    </option>
                                    {slotPlaylists.map((p) => (
                                      <option key={p.id} value={p.id}>
                                        {p.name}
                                        {p.trackCount !== undefined
                                          ? t('rules.tracks2', { pTrackCount: p.trackCount })
                                          : ''}
                                      </option>
                                    ))}
                                  </Select>
                                </FormField>
                              )}

                              <FormField
                                label={
                                  isPublicOnly
                                    ? t('rules.publicPlaylistUrlId')
                                    : t('rules.sourcePlaylistIdUrl')
                                }
                                htmlFor={`edit-extra-pl-id-${slot.key}`}
                                help={
                                  isPublicOnly
                                    ? t('rules.publicReadOnlyMode3')
                                    : undefined
                                }
                              >
                                <Input
                                  id={`edit-extra-pl-id-${slot.key}`}
                                  mono
                                  value={slot.playlistId}
                                  onChange={(e) =>
                                    updateEditExtraSourceSlot(slot.key, {
                                      playlistId: e.target.value,
                                    })
                                  }
                                  required
                                  placeholder={
                                    isPublicOnly
                                      ? t('rules.pastePublicPlaylistUrl')
                                      : t('rules.playlistIdOrPublic')
                                  }
                                />
                              </FormField>

                              <FormField
                                label={t('rules.extraSourceDisplayName')}
                                htmlFor={`edit-extra-pl-name-${slot.key}`}
                              >
                                <Input
                                  id={`edit-extra-pl-name-${slot.key}`}
                                  value={slot.playlistName ?? ''}
                                  onChange={(e) =>
                                    updateEditExtraSourceSlot(slot.key, {
                                      playlistName: e.target.value,
                                    })
                                  }
                                  placeholder={t('rules.leaveBlankToUse')}
                                />
                              </FormField>
                            </div>
                          );
                        })}

                      {editSyncMode !== 'BIDIRECTIONAL' && editExtraSourceSlots.length > 0 && (
                        <div className="rounded-lg bg-stone-100 dark:bg-zinc-800/40 border border-stone-200 dark:border-zinc-700/60 px-3.5 py-2.5 flex items-start gap-2 text-xs text-stone-900 dark:text-[#f09a75] leading-relaxed">
                          <Layers className="size-4 text-[#b9481d] dark:text-[#ee8358] shrink-0 mt-0.5" />
                          <span>
                            {t('rules.multiSourceAggregation12', { editExtraSourceSlotsLength: 1 + editExtraSourceSlots.length })}
                          </span>
                        </div>
                      )}

                      {editSyncMode !== 'BIDIRECTIONAL' ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          disabled={editExtraSourceSlots.length >= 9}
                          onClick={addEditExtraSourceSlot}
                          className="w-full"
                        >
                          <Plus className="size-3.5" />
                          {t('rules.addAnotherSourceAggregation')}
                        </Button>
                      ) : (
                        <p className="text-[11.5px] text-slate-500 dark:text-zinc-400 px-1">
                          {t('rules.bidirectionalSyncOnlySupports3')}
                        </p>
                      )}
                    </div>

                    {/* Edit Target Panel */}
                    <div className="rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 p-4 space-y-3.5">
                      <div className="flex items-center justify-between gap-2 min-h-7">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-medium text-slate-900 dark:text-zinc-100">
                            {t('rules.targetPlaylist2')}
                          </span>
                          {editDstAcc && <PlatformBadge platform={editDstAcc.platform} />}
                        </div>
                        {editTargetAccountId && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            loading={editCreatingTargetPlaylist}
                            onClick={handleCreateEditTargetPlaylist}
                            className="text-[#b9481d] dark:text-[#ee8358]"
                          >
                            {!editCreatingTargetPlaylist && <FolderPlus className="size-3.5" />}
                            {t('rules.newPlaylist')}
                          </Button>
                        )}
                      </div>

                      <FormField label={t('common.targetAccount')} htmlFor="edit-dst-account">
                        <Select
                          id="edit-dst-account"
                          value={editTargetAccountId}
                          onChange={(e) => {
                            setEditTargetAccountId(e.target.value);
                            setEditTargetPlaylistId('');
                            setEditTargetPlaylistName('');
                          }}
                          required
                          options={buildAccountSelectOptions(
                            t('rules.selectTargetAccount'),
                          )}
                        />
                      </FormField>

                      {editTargetPlaylists.length > 0 && (
                        <FormField
                          label={t('rules.selectEditablePlaylist2')}
                          htmlFor="edit-dst-playlist-select"
                        >
                          <Select
                            id="edit-dst-playlist-select"
                            value={editTargetPlaylistId}
                            onChange={(e) => {
                              const plId = e.target.value;
                              setEditTargetPlaylistId(plId);
                              const matched = editTargetPlaylists.find((p) => p.id === plId);
                              if (matched) setEditTargetPlaylistName(matched.name);
                            }}
                          >
                            <option value="">
                              {t('common.selectTargetPlaylist')}
                            </option>
                            {editTargetPlaylists.map((p) => {
                              const isSame = allEditNormalizedSources.some(
                                (src) =>
                                  Boolean(src.accountId && src.normId) &&
                                  editTargetAccountId === src.accountId &&
                                  p.id === src.normId,
                              );
                              return (
                                <option key={p.id} value={p.id} disabled={isSame}>
                                  {p.name}
                                  {p.trackCount !== undefined
                                    ? t('rules.tracks2', { pTrackCount: p.trackCount })
                                    : ''}
                                  {isSame ? t('rules.sameAsSource') : ''}
                                </option>
                              );
                            })}
                          </Select>
                        </FormField>
                      )}

                      <FormField
                        label={t('rules.targetPlaylistId')}
                        htmlFor="edit-dst-playlist-id"
                      >
                        <Input
                          id="edit-dst-playlist-id"
                          mono
                          value={editTargetPlaylistId}
                          onChange={(e) => setEditTargetPlaylistId(e.target.value)}
                          required
                          placeholder={t('rules.spotifyPlaylistIdOr')}
                        />
                      </FormField>

                      <FormField
                        label={t('rules.targetDisplayNameOptional')}
                        htmlFor="edit-dst-playlist-name"
                      >
                        <Input
                          id="edit-dst-playlist-name"
                          value={editTargetPlaylistName}
                          onChange={(e) => setEditTargetPlaylistName(e.target.value)}
                          placeholder={t('rules.leaveBlankToShow')}
                        />
                      </FormField>
                    </div>
                  </div>

                  {editEndpointsChanged && (
                    <div className="rounded-lg bg-stone-100 dark:bg-zinc-800/40 border border-stone-200 dark:border-zinc-700/60 p-3.5 space-y-2">
                      <div className="text-xs font-medium text-stone-900 dark:text-[#f09a75]">
                        {t('rules.sourceOrTargetPlaylist')}
                      </div>
                      <p className="text-xs text-stone-900/90 dark:text-[#f09a75]/90 leading-relaxed">
                        {t('rules.oldPlaylistSnapshotsWill')}
                      </p>
                      <label className="flex items-center gap-2 text-xs text-stone-900 dark:text-[#f09a75] cursor-pointer pt-0.5">
                        <input
                          type="checkbox"
                          checked={editResetMappingsOnEndpointChange}
                          onChange={(e) => setEditResetMappingsOnEndpointChange(e.target.checked)}
                          className="rounded border-stone-400 text-[#b9481d] focus:ring-[#d85a2b]/30"
                        />
                        <span>
                          {t('rules.alsoClearOldTrack')}
                        </span>
                      </label>
                    </div>
                  )}
                </div>
              )}

              {/* Tab 3: Filters, Safety & Maintenance */}
              {editTab === 'advanced' && (
                <div className="space-y-5">
                  {/* Track Filter Options */}
                  <div className="rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 p-4 space-y-3.5">
                    <div>
                      <div className="text-sm font-medium text-slate-900 dark:text-zinc-100">
                        {t('rules.trackFilters')}
                      </div>
                      <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                        {t('rules.automaticallySkipsFilteredTracks')}
                      </p>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <label className="flex items-start gap-2.5 p-3 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 cursor-pointer hover:border-slate-300 dark:hover:border-zinc-700">
                        <input
                          type="checkbox"
                          checked={editSkipInstrumental}
                          onChange={(e) => setEditSkipInstrumental(e.target.checked)}
                          className="mt-0.5 rounded border-slate-300 dark:border-zinc-600 text-[#b9481d] focus:ring-[#d85a2b]/30"
                        />
                        <div className="space-y-0.5">
                          <div className="text-xs font-medium text-slate-900 dark:text-zinc-100">
                            {t('rules.skipInstrumentalKaraoke')}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                            {t('rules.filtersOutTracksTagged')}
                          </div>
                        </div>
                      </label>

                      <label className="flex items-start gap-2.5 p-3 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 cursor-pointer hover:border-slate-300 dark:hover:border-zinc-700">
                        <input
                          type="checkbox"
                          checked={editSkipRemix}
                          onChange={(e) => setEditSkipRemix(e.target.checked)}
                          className="mt-0.5 rounded border-slate-300 dark:border-zinc-600 text-[#b9481d] focus:ring-[#d85a2b]/30"
                        />
                        <div className="space-y-0.5">
                          <div className="text-xs font-medium text-slate-900 dark:text-zinc-100">
                            {t('rules.skipRemixDjEdits')}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                            {t('rules.filtersOutRemixDj')}
                          </div>
                        </div>
                      </label>

                      <label className="flex items-start gap-2.5 p-3 rounded-lg bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 cursor-pointer hover:border-slate-300 dark:hover:border-zinc-700 sm:col-span-2">
                        <input
                          type="checkbox"
                          checked={editSkipNonMusic}
                          onChange={(e) => setEditSkipNonMusic(e.target.checked)}
                          className="mt-0.5 rounded border-slate-300 dark:border-zinc-600 text-[#b9481d] focus:ring-[#d85a2b]/30"
                        />
                        <div className="space-y-0.5">
                          <div className="text-xs font-medium text-slate-900 dark:text-zinc-100">
                            {t('rules.skipNonMusicTitle')}
                          </div>
                          <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                            {t('rules.skipNonMusicDesc')}
                          </div>
                        </div>
                      </label>

                      <div className="flex items-center justify-between gap-3 p-3 rounded-xl bg-stone-100/60 dark:bg-zinc-800/20 border border-stone-200/80 dark:border-zinc-700/50 sm:col-span-2">
                        <div className="min-w-0 space-y-0.5">
                          <div className="text-xs font-medium text-stone-900 dark:text-zinc-100">
                            {t('rules.includeUnavailableTitle')}
                          </div>
                          <div className="text-[11px] text-stone-500 dark:text-zinc-400">
                            {t('rules.includeUnavailableDesc')}
                          </div>
                        </div>
                        <Switch
                          checked={editIncludeUnavailable}
                          onChange={setEditIncludeUnavailable}
                          ariaLabel={t('rules.includeUnavailableTitle')}
                        />
                      </div>
                    </div>

                    <FormField
                      label={t('rules.excludedKeywordsOptional')}
                      htmlFor="edit-exclude-keywords"
                      help={t('rules.separateMultipleKeywordsWith')}
                    >
                      <Textarea
                        id="edit-exclude-keywords"
                        rows={2}
                        value={editExcludeKeywords}
                        onChange={(e) => setEditExcludeKeywords(e.target.value)}
                        placeholder={t('rules.eGRingtoneDj')}
                      />
                    </FormField>
                  </div>

                  {/* Safety & Retry Parameters */}
                  <div className="rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 p-4 space-y-4">
                    <div className="text-sm font-medium text-slate-900 dark:text-zinc-100">
                      {t('rules.safetyCircuitBreakerRetry')}
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      <FormField
                        label={t('rules.deletionCircuitBreakerThreshold')}
                        htmlFor="edit-circuit-ratio"
                        help={t('rules.pausesDeletionsIf5')}
                      >
                        <div className="space-y-2">
                          <Input
                            id="edit-circuit-ratio"
                            type="number"
                            mono
                            min={10}
                            max={100}
                            value={editDeleteCircuitRatio}
                            onChange={(e) => setEditDeleteCircuitRatio(Number(e.target.value))}
                          />
                          <div className="flex flex-wrap gap-1.5">
                            {[15, 30, 50, 80, 100].map((pct) => (
                              <button
                                key={pct}
                                type="button"
                                onClick={() => setEditDeleteCircuitRatio(pct)}
                                className={cn(
                                  'h-7 px-2 rounded text-[11px] font-mono border transition-colors',
                                  editDeleteCircuitRatio === pct
                                    ? 'bg-stone-100 dark:bg-zinc-800/60 border-stone-400 dark:border-zinc-700 text-[#b9481d] dark:text-[#ee8358]'
                                    : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-400 hover:bg-slate-50 dark:hover:bg-zinc-800',
                                )}
                              >
                                {pct === 30
                                  ? t('rules.n30Default')
                                  : pct === 100
                                    ? '100%'
                                    : `${pct}%`}
                              </button>
                            ))}
                          </div>
                        </div>
                      </FormField>

                      <FormField
                        label={t('rules.notFoundRetryCooldown')}
                        htmlFor="edit-retry-days"
                        help={t('rules.range190Days')}
                      >
                        <div className="space-y-2">
                          <Input
                            id="edit-retry-days"
                            type="number"
                            mono
                            min={1}
                            max={90}
                            value={editNotFoundRetryDays}
                            onChange={(e) => setEditNotFoundRetryDays(Number(e.target.value))}
                          />
                          <div className="flex flex-wrap gap-1.5">
                            {[1, 3, 7, 14, 30].map((days) => (
                              <button
                                key={days}
                                type="button"
                                onClick={() => setEditNotFoundRetryDays(days)}
                                className={cn(
                                  'h-7 px-2 rounded text-[11px] font-mono border transition-colors',
                                  editNotFoundRetryDays === days
                                    ? 'bg-stone-100 dark:bg-zinc-800/60 border-stone-400 dark:border-zinc-700 text-[#b9481d] dark:text-[#ee8358]'
                                    : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-400 hover:bg-slate-50 dark:hover:bg-zinc-800',
                                )}
                              >
                                {days === 7
                                  ? t('rules.n7dDefault')
                                  : t('rules.d', { days })}
                              </button>
                            ))}
                          </div>
                        </div>
                      </FormField>
                    </div>
                  </div>

                  {/* Rule Maintenance Actions */}
                  <div className="rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 p-4 space-y-3">
                    <div>
                      <div className="text-sm font-medium text-slate-900 dark:text-zinc-100">
                        {t('rules.syncStateMaintenance')}
                      </div>
                      <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                        {t('rules.theseActionsOnlyReset')}
                      </p>
                    </div>

                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        loading={resettingStateMode === 'unmatched'}
                        onClick={() => handleResetRuleState('unmatched')}
                      >
                        {resettingStateMode !== 'unmatched' && <RotateCcw className="size-3.5" />}
                        {t('rules.resetUnmatchedPending')}
                      </Button>

                      <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        loading={resettingStateMode === 'snapshots'}
                        onClick={() => handleResetRuleState('snapshots')}
                      >
                        {resettingStateMode !== 'snapshots' && <RefreshCw className="size-3.5" />}
                        {t('rules.rebuildSnapshots')}
                      </Button>

                      <Button
                        type="button"
                        variant="danger-soft"
                        size="sm"
                        loading={resettingStateMode === 'all'}
                        onClick={() => handleResetRuleState('all')}
                      >
                        {resettingStateMode !== 'all' && <Trash2 className="size-3.5" />}
                        {t('rules.clearAllMappingsSnapshots')}
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </form>
          </Modal>
        );
      })()}

      {/* Live Playlist Diff Modal */}
      <Modal
        open={Boolean(diffResult)}
        onClose={() => setDiffResult(null)}
        size="xl"
        title={
          diffResult
            ? t('rules.livePlaylistDiff', { diffResultRuleName: diffResult.ruleName })
            : t('rules.playlistDiff')
        }
        description={
          diffResult
            ? t('rules.liveComparisonFetchedFrom', { toLocaleTimeStringLocale: new Date(diffResult.checkedAt).toLocaleTimeString(locale) })
            : undefined
        }
        footer={
          diffResult && (
            <>
              <Button
                variant="secondary"
                size="sm"
                loading={diffLoadingId === diffResult.ruleId}
                onClick={() => handleOpenDiff(diffResult.ruleId)}
              >
                {diffLoadingId !== diffResult.ruleId && <RefreshCw className="size-3.5" />}
                {t('rules.refreshDiff')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => handleExportDiffMarkdown(diffResult)}
              >
                <Download className="size-3.5" />
                {t('rules.exportDiffMd')}
              </Button>
              <Button variant="primary" size="sm" onClick={() => setDiffResult(null)}>
                {t('common.close')}
              </Button>
            </>
          )
        }
      >
        {diffResult && diffComputed && (() => {
          const {
            allDuplicates,
            missingItems,
            visibleSourceList,
            visibleTargetList,
            visibleDupList,
            visibleMissingIds,
            visibleTargetIds,
            dupKeyMap,
          } = diffComputed;
          const makeDupKey = makeDiffDupKey;

          const allVisibleMissingSelected =
            visibleMissingIds.length > 0 &&
            visibleMissingIds.every((id) => selectedSourceSet.has(id));

          const allVisibleTargetSelected =
            visibleTargetIds.length > 0 &&
            visibleTargetIds.every((id) => selectedTargetSet.has(id));
          const selectedTargetTracks = diffResult.onlyInTarget
            .filter((x) => selectedTargetSet.has(x.track.trackId))
            .map((x) => x.track);
          const diffSourceAccount = accounts.find((a) => a.id === diffResult.sourceAccountId);
          const isDiffSourceReadOnly = isPublicOnlyAccount(diffSourceAccount);

          const allVisibleDupsSelected =
            visibleDupList.length > 0 &&
            visibleDupList.every((item, idx) => selectedDupSet.has(makeDupKey(item, idx)));

          const selectedDupItems = selectedDupKeys
            .map((k) => dupKeyMap.get(k))
            .filter((x): x is RuleDiffDuplicateItem => Boolean(x));
          const selectedDupTargetItems = selectedDupItems.filter((x) => x.side === 'TARGET');
          const selectedDupSourceItems = selectedDupItems.filter((x) => x.side === 'SOURCE');

          const isRefreshingDiff = diffLoadingId === diffResult.ruleId;
          const isMultiSourceDiff = (diffResult.sources?.length ?? 1) > 1;
          const diffSourceLabel = isMultiSourceDiff
            ? t('rules.primarySource')
            : t('rules.source3');

          return (
            <div className="space-y-4">
              {isRefreshingDiff && (
                <div className="rounded-lg border border-stone-200/80 dark:border-zinc-700/60 bg-stone-100/80 dark:bg-zinc-800/30 px-3.5 py-2.5 flex items-center gap-2 text-xs text-[#b9481d] dark:text-[#f09a75]">
                  <RefreshCw className="size-3.5 animate-spin shrink-0" />
                  <span>
                    {t('rules.fetchingBothPlaylistsAnd')}
                  </span>
                </div>
              )}

              {/* Multi-source merged header */}
              {isMultiSourceDiff && diffResult.sources && (
                <div className="rounded-lg bg-stone-100/70 dark:bg-zinc-800/30 border border-stone-200/80 dark:border-zinc-700/60 px-3.5 py-2.5 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Pill tone="info" mono>
                      {t('rules.sourcesMerged', { sourcesLength: diffResult.sources.length })}
                    </Pill>
                    {(diffResult.crossSourceDedupCount ?? 0) > 0 && (
                      <Pill tone="success" mono>
                        {t('rules.crossSourceDeduped', { value: diffResult.crossSourceDedupCount })}
                      </Pill>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-zinc-300">
                    {diffResult.sources.map((src, i) => (
                      <span
                        key={`${src.accountId}-${src.playlistId}-${i}`}
                        className="inline-flex items-center gap-1.5 rounded-md bg-white/80 dark:bg-zinc-900/80 border border-slate-200/80 dark:border-zinc-800 px-2 py-0.5 text-[11.5px]"
                      >
                        <PlatformLogo platform={src.platform} className="size-3.5" />
                        <span className="truncate max-w-[180px]">
                          {src.playlistName || src.playlistId}
                        </span>
                        {i === 0 && (
                          <span className="text-[10px] text-[#b9481d] dark:text-[#ee8358] font-medium">
                            {t('rules.primary')}
                          </span>
                        )}
                        {src.trackCount != null && (
                          <span className="font-mono text-slate-500 dark:text-zinc-400">
                            {t('rules.tracks5', { srcTrackCount: src.trackCount })}
                          </span>
                        )}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {/* KPI Strip */}
              <div
                className={cn(
                  'space-y-4 transition-opacity',
                  isRefreshingDiff && 'opacity-60 pointer-events-none',
                )}
              >
              <div className="flex flex-wrap items-baseline gap-x-8 gap-y-3 border-b border-slate-200 dark:border-zinc-800 pb-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-zinc-400">
                    {isMultiSourceDiff && diffResult.sources ? (
                      <>
                        <span className="inline-flex items-center gap-1">
                          {[...new Set(diffResult.sources.map((s) => s.platform))].map((p) => (
                            <PlatformLogo key={p} platform={p} className="size-3.5" />
                          ))}
                        </span>
                        <span>
                          {t('rules.mergedSources', { sourcesLength: diffResult.sources.length })}
                        </span>
                      </>
                    ) : (
                      <>
                        <PlatformBadge platform={diffResult.sourcePlatform} />
                        <span>{t('rules.source3')}</span>
                      </>
                    )}
                  </div>
                  <div className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-zinc-100 tabular-nums">
                    {diffResult.sourceCount}
                  </div>
                </div>

                <div className="space-y-1">
                  <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-zinc-400">
                    <PlatformBadge platform={diffResult.targetPlatform} />
                    <span>{t('rules.target3')}</span>
                  </div>
                  <div className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-zinc-100 tabular-nums">
                    {diffResult.targetCount}
                  </div>
                </div>

                <div className="space-y-1">
                  <StatusDot
                    tone="success"
                    label={
                      <span className="text-xs text-slate-500 dark:text-zinc-400">
                        {t('rules.matched')}
                      </span>
                    }
                  />
                  <div className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-zinc-100 tabular-nums">
                    {diffResult.matchedCount}
                  </div>
                </div>

                <div className="space-y-1">
                  <StatusDot
                    tone="warning"
                    label={
                      <span className="text-xs text-slate-500 dark:text-zinc-400">
                        {t('rules.onlyInSource3')}
                      </span>
                    }
                  />
                  <div className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-zinc-100 tabular-nums">
                    {diffResult.onlyInSource.length}
                  </div>
                </div>

                <div className="space-y-1">
                  <StatusDot
                    tone="info"
                    label={
                      <span className="text-xs text-slate-500 dark:text-zinc-400">
                        {t('rules.onlyInTarget3')}
                      </span>
                    }
                  />
                  <div className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-zinc-100 tabular-nums">
                    {diffResult.onlyInTarget.length}
                  </div>
                </div>

                {allDuplicates.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setDiffTab('duplicates')}
                    className="space-y-1 text-left group"
                    title={t('rules.viewDuplicateAlternateEdition')}
                  >
                    <StatusDot
                      tone="neutral"
                      label={
                        <span className="text-xs text-slate-500 dark:text-zinc-400 group-hover:text-[#b9481d] dark:group-hover:text-[#ee8358]">
                          {t('rules.duplicatesAlternates')}
                        </span>
                      }
                    />
                    <div className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-zinc-100 group-hover:text-[#b9481d] dark:group-hover:text-[#ee8358] tabular-nums">
                      {allDuplicates.length}
                    </div>
                  </button>
                )}
              </div>

              {/* Filter & Tab Toolbar */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <SegmentedControl<'onlyInSource' | 'onlyInTarget' | 'duplicates'>
                  value={diffTab}
                  onChange={setDiffTab}
                  options={[
                    {
                      value: 'onlyInSource',
                      label: t('rules.onlyInSource4', { onlyInSourceLength: diffResult.onlyInSource.length }),
                    },
                    {
                      value: 'onlyInTarget',
                      label: t('rules.onlyInTarget4', { onlyInTargetLength: diffResult.onlyInTarget.length }),
                    },
                    {
                      value: 'duplicates',
                      label: t('rules.duplicates', { allDuplicatesLength: allDuplicates.length }),
                    },
                  ]}
                />

                <div className="relative w-full sm:w-64">
                  <Search className="size-3.5 text-slate-400 dark:text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <Input
                    size="sm"
                    value={diffSearch}
                    onChange={(e) => setDiffSearch(e.target.value)}
                    placeholder={t('rules.searchTitleArtistAlbum')}
                    className="pl-8"
                  />
                </div>
              </div>

              {/* Action Bar for Tab 1: Missing-on-target batch resync */}
              {diffTab === 'onlyInSource' && missingItems.length > 0 && (
                <div className="rounded-lg bg-stone-100 dark:bg-zinc-800/40 border border-stone-200 dark:border-zinc-700/60 px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="text-xs text-stone-900 dark:text-[#f09a75] leading-relaxed">
                    {t('rules.diffMissingBannerPrefix')}{' '}
                    <span className="font-mono font-semibold">{missingItems.length}</span>{' '}
                    {t('rules.diffMissingBannerSuffix')}
                  </div>
                  <div className="flex items-center gap-2 flex-wrap shrink-0">
                    <Button
                      size="xs"
                      variant="primary"
                      loading={resyncingMissingMode === 'restore_mapped'}
                      onClick={() => handleResyncMissing('restore_mapped')}
                    >
                      {resyncingMissingMode !== 'restore_mapped' && (
                        <Play className="size-3" />
                      )}
                      {selectedSourceIds.length > 0
                        ? t('rules.restoreSelected', { selectedSourceIdsLength: selectedSourceIds.length })
                        : t('rules.restoreMissing', { missingItemsLength: missingItems.length })}
                    </Button>
                    <Button
                      size="xs"
                      variant="secondary"
                      loading={resyncingMissingMode === 'reset_and_resync'}
                      onClick={() => handleResyncMissing('reset_and_resync')}
                    >
                      {resyncingMissingMode !== 'reset_and_resync' && (
                        <RotateCcw className="size-3" />
                      )}
                      {selectedSourceIds.length > 0
                        ? t('rules.resetReSearch', { selectedSourceIdsLength: selectedSourceIds.length })
                        : t('rules.resetReSearchAll')}
                    </Button>
                  </div>
                </div>
              )}

              {/* Action Bar for Tab 2: Only-in-target batch copy to source / other playlist */}
              {diffTab === 'onlyInTarget' && diffResult.onlyInTarget.length > 0 && (
                <div className="rounded-lg bg-stone-100 dark:bg-zinc-800/40 border border-stone-200 dark:border-zinc-700/60 px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="text-xs text-stone-900 dark:text-[#f09a75] leading-relaxed">
                    {isDiffSourceReadOnly ? (
                      <>
                        {t('rules.diffSourceReadOnlyDesc', {
                          sourceLabel: diffSourceLabel,
                          platform: diffSourceAccount
                            ? getPlatformLabel(diffSourceAccount.platform, isEn)
                            : t('common.thisPlatform'),
                        })}
                      </>
                    ) : (
                      <>
                        {t('rules.diffOnlyInTargetPrefix')}{' '}
                        <span className="font-mono font-semibold">
                          {diffResult.onlyInTarget.length}
                        </span>{' '}
                        {t('rules.diffOnlyInTargetSuffix', {
                          origin: isMultiSourceDiff
                            ? t('rules.diffOriginMulti')
                            : t('rules.diffOriginSingle'),
                          sourceLabel: diffSourceLabel,
                          playlist: diffResult.sourcePlaylistName,
                        })}
                      </>
                    )}
                  </div>
                  <div className="flex items-center gap-2 flex-wrap shrink-0">
                    <Button
                      size="xs"
                      variant="primary"
                      disabled={isDiffSourceReadOnly}
                      loading={copyingToSourceKey === 'batch'}
                      onClick={() =>
                        handleCopyOnlyInTargetToSource(
                          selectedTargetTracks.length > 0
                            ? selectedTargetTracks
                            : visibleTargetList.map((x) => x.track),
                          'batch',
                        )
                      }
                    >
                      {copyingToSourceKey !== 'batch' && <ArrowLeftRight className="size-3" />}
                      {selectedTargetTracks.length > 0
                        ? t('rules.copySelectedTo', { diffSourceLabel, selectedTargetTracksLength: selectedTargetTracks.length })
                        : t('rules.copyAllTo', { diffSourceLabel, visibleTargetListLength: visibleTargetList.length })}
                    </Button>
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() =>
                        openCopyModal(
                          'TARGET',
                          selectedTargetTracks.length > 0
                            ? selectedTargetTracks
                            : visibleTargetList.map((x) => x.track),
                        )
                      }
                    >
                      <FolderOutput className="size-3" />
                      {selectedTargetTracks.length > 0
                        ? t('rules.copySelectedElsewhere', { selectedTargetTracksLength: selectedTargetTracks.length })
                        : t('rules.copyToAnotherPlaylist')}
                    </Button>
                    {selectedTargetTracks.length > 0 && (
                      <Button
                        size="xs"
                        variant="danger-soft"
                        loading={removingDiffKey === 'batch-only-target'}
                        onClick={() =>
                          handleRemoveDiffTracks(
                            'TARGET',
                            selectedTargetTracks.map((track) => track.trackId),
                            false,
                            'batch-only-target',
                          )
                        }
                      >
                        {removingDiffKey !== 'batch-only-target' && <Trash2 className="size-3" />}
                        {t('rules.removeSelected', { selectedTargetTracksLength: selectedTargetTracks.length })}
                      </Button>
                    )}
                  </div>
                </div>
              )}

              {/* Action Bar for Tab 3: Duplicate / alternate edition batch actions */}
              {diffTab === 'duplicates' && allDuplicates.length > 0 && (() => {
                const targetDups = diffResult.duplicateInTarget ?? [];
                const sourceDups = diffResult.duplicateInSource ?? [];
                const sameIdTargetDups = targetDups.filter((x) => x.sameTrackIdDuplicate);
                const sameIdSourceDups = sourceDups.filter((x) => x.sameTrackIdDuplicate);
                return (
                  <div className="rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 px-3.5 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="text-xs text-slate-600 dark:text-zinc-400 leading-relaxed">
                      {t('rules.theseTracksAlreadyExist')}
                    </div>
                    <div className="flex items-center gap-2 flex-wrap shrink-0">
                      {selectedDupItems.length === 0 && (
                        <>
                          {sameIdTargetDups.length > 0 &&
                            sameIdTargetDups.length < targetDups.length && (
                              <Button
                                size="xs"
                                variant="primary"
                                loading={removingDiffKey === 'dedup-same-id-target'}
                                onClick={() =>
                                  handleDeduplicateItems(
                                    'TARGET',
                                    sameIdTargetDups,
                                    'dedup-same-id-target',
                                  )
                                }
                              >
                                {removingDiffKey !== 'dedup-same-id-target' && (
                                  <RotateCcw className="size-3" />
                                )}
                                {t('rules.dedupTargetSameId', { sameIdTargetDupsLength: sameIdTargetDups.length })}
                              </Button>
                            )}
                          {targetDups.length > 0 && (
                            <Button
                              size="xs"
                              variant={
                                sameIdTargetDups.length > 0 &&
                                sameIdTargetDups.length < targetDups.length
                                  ? 'secondary'
                                  : 'primary'
                              }
                              loading={removingDiffKey === 'dedup-all-target'}
                              onClick={() =>
                                handleDeduplicateItems('TARGET', targetDups, 'dedup-all-target')
                              }
                            >
                              {removingDiffKey !== 'dedup-all-target' && (
                                <RotateCcw className="size-3" />
                              )}
                              {sameIdTargetDups.length === targetDups.length
                                ? t('rules.dedupAllTargetKeep', { targetDupsLength: targetDups.length })
                                : t('rules.dedupAllTarget', { targetDupsLength: targetDups.length })}
                            </Button>
                          )}
                          {sameIdSourceDups.length > 0 &&
                            sameIdSourceDups.length < sourceDups.length && (
                              <Button
                                size="xs"
                                variant={targetDups.length === 0 ? 'primary' : 'secondary'}
                                loading={removingDiffKey === 'dedup-same-id-source'}
                                onClick={() =>
                                  handleDeduplicateItems(
                                    'SOURCE',
                                    sameIdSourceDups,
                                    'dedup-same-id-source',
                                  )
                                }
                              >
                                {removingDiffKey !== 'dedup-same-id-source' && (
                                  <RotateCcw className="size-3" />
                                )}
                                {t('rules.dedupSourceSameId', { sameIdSourceDupsLength: sameIdSourceDups.length })}
                              </Button>
                            )}
                          {sourceDups.length > 0 && (
                            <Button
                              size="xs"
                              variant={
                                targetDups.length === 0 &&
                                !(
                                  sameIdSourceDups.length > 0 &&
                                  sameIdSourceDups.length < sourceDups.length
                                )
                                  ? 'primary'
                                  : 'secondary'
                              }
                              loading={removingDiffKey === 'dedup-all-source'}
                              onClick={() =>
                                handleDeduplicateItems('SOURCE', sourceDups, 'dedup-all-source')
                              }
                            >
                              {removingDiffKey !== 'dedup-all-source' && (
                                <RotateCcw className="size-3" />
                              )}
                              {sameIdSourceDups.length === sourceDups.length
                                ? t('rules.dedupAllSourceKeep', { sourceDupsLength: sourceDups.length })
                                : t('rules.dedupAllSource', { sourceDupsLength: sourceDups.length })}
                            </Button>
                          )}
                        </>
                      )}
                      {selectedDupTargetItems.length > 0 && (
                        <>
                          <Button
                            size="xs"
                            variant="secondary"
                            onClick={() =>
                              openCopyModal(
                                'TARGET',
                                selectedDupTargetItems.map((x) => x.track),
                              )
                            }
                          >
                            <FolderOutput className="size-3" />
                            {t('rules.copySelectedTarget', { selectedDupTargetItemsLength: selectedDupTargetItems.length })}
                          </Button>
                          <Button
                            size="xs"
                            variant="primary"
                            loading={removingDiffKey === 'batch-target-dedup'}
                            onClick={() =>
                              handleDeduplicateItems(
                                'TARGET',
                                selectedDupTargetItems,
                                'batch-target-dedup',
                              )
                            }
                          >
                            {removingDiffKey !== 'batch-target-dedup' && (
                              <RotateCcw className="size-3" />
                            )}
                            {selectedDupTargetItems.every((x) => x.sameTrackIdDuplicate)
                              ? t('rules.dedupSelectedTargetKeep', { selectedDupTargetItemsLength: selectedDupTargetItems.length })
                              : t('rules.dedupSelectedTarget', { selectedDupTargetItemsLength: selectedDupTargetItems.length })}
                          </Button>
                        </>
                      )}
                      {selectedDupSourceItems.length > 0 && (
                        <>
                          <Button
                            size="xs"
                            variant="secondary"
                            onClick={() =>
                              openCopyModal(
                                'SOURCE',
                                selectedDupSourceItems.map((x) => x.track),
                              )
                            }
                          >
                            <FolderOutput className="size-3" />
                            {t('rules.copySelectedSource', { selectedDupSourceItemsLength: selectedDupSourceItems.length })}
                          </Button>
                          <Button
                            size="xs"
                            variant="primary"
                            loading={removingDiffKey === 'batch-source-dedup'}
                            onClick={() =>
                              handleDeduplicateItems(
                                'SOURCE',
                                selectedDupSourceItems,
                                'batch-source-dedup',
                              )
                            }
                          >
                            {removingDiffKey !== 'batch-source-dedup' && (
                              <RotateCcw className="size-3" />
                            )}
                            {selectedDupSourceItems.every((x) => x.sameTrackIdDuplicate)
                              ? t('rules.dedupSelectedSourceKeep', { selectedDupSourceItemsLength: selectedDupSourceItems.length })
                              : t('rules.dedupSelectedSource', { selectedDupSourceItemsLength: selectedDupSourceItems.length })}
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* Diff Table */}
              <div className="rounded-xl border border-slate-200 dark:border-zinc-800 overflow-hidden bg-white dark:bg-zinc-900">
                <div className="overflow-x-auto max-h-[420px] overflow-y-auto">
                  {diffTab === 'onlyInSource' && (
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="bg-slate-50 dark:bg-zinc-950/60 border-b border-slate-200 dark:border-zinc-800 sticky top-0 z-10">
                          <th className="pl-4 pr-2 py-2.5 w-8">
                            {visibleMissingIds.length > 0 && (
                              <input
                                type="checkbox"
                                checked={allVisibleMissingSelected}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setSelectedSourceIds((prev) => [
                                      ...new Set([...prev, ...visibleMissingIds]),
                                    ]);
                                  } else {
                                    setSelectedSourceIds((prev) =>
                                      prev.filter((id) => !visibleMissingIds.includes(id)),
                                    );
                                  }
                                }}
                                aria-label={t('rules.selectAllMissingTarget')}
                                className="rounded border-slate-300 dark:border-zinc-600 text-[#b9481d] focus:ring-[#d85a2b]/30"
                              />
                            )}
                          </th>
                          <th className="px-3 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                            {t('rules.track')}
                          </th>
                          <th className="px-3 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                            {t('common.status')}
                          </th>
                          <th className="px-3 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                            {t('rules.details')}
                          </th>
                          <th className="px-4 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 text-right whitespace-nowrap">
                            {t('rules.actionDuration')}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-zinc-800">
                        {visibleSourceList.length === 0 ? (
                          <tr>
                            <td
                              colSpan={5}
                              className="px-4 py-8 text-center text-xs text-slate-500 dark:text-zinc-400"
                            >
                              {diffResult.onlyInSource.length === 0
                                ? t('rules.allSourceTracksAre')
                                : t('rules.noMatchingTracksFound')}
                            </td>
                          </tr>
                        ) : (
                          visibleSourceList.slice(0, diffRenderLimit).map((item, idx) => {
                            const checked = selectedSourceSet.has(item.track.trackId);
                            return (
                              <tr
                                key={`${item.track.trackId}-${idx}`}
                                className="hover:bg-slate-50 dark:hover:bg-zinc-800/50 align-top"
                              >
                                <td className="pl-4 pr-2 py-3">
                                  {item.missingOnTarget && (
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={(e) => {
                                        const id = item.track.trackId;
                                        setSelectedSourceIds((prev) =>
                                          e.target.checked
                                            ? [...new Set([...prev, id])]
                                            : prev.filter((x) => x !== id),
                                        );
                                      }}
                                      aria-label={t('common.select', { trackTitle: item.track.title })}
                                      className="mt-0.5 rounded border-slate-300 dark:border-zinc-600 text-[#b9481d] focus:ring-[#d85a2b]/30"
                                    />
                                  )}
                                </td>
                                <td className="px-3 py-3 min-w-[200px]">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="text-[13px] font-medium text-slate-900 dark:text-zinc-100 break-words">
                                      {item.track.title}
                                    </span>
                                    <TrackOpenLinks track={item.track} compact />
                                  </div>
                                  <div className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5 truncate max-w-[260px]">
                                    {item.track.artists.join(' / ')}
                                    {item.track.album ? ` · ${item.track.album}` : ''}
                                  </div>
                                </td>
                                <td className="px-3 py-3 whitespace-nowrap">
                                  {item.mappingStatus && item.mappingStatus !== 'UNSYNCED' ? (
                                    <MappingStatusBadge status={item.mappingStatus} />
                                  ) : (
                                    <Pill tone="neutral">{t('rules.unsynced')}</Pill>
                                  )}
                                </td>
                                <td className="px-3 py-3 text-xs text-slate-500 dark:text-zinc-400 max-w-[280px] break-words leading-relaxed">
                                  {localizeMatchReason(item.note || item.matchReason, isEn) || '-'}
                                </td>
                                <td className="px-4 py-3 text-right whitespace-nowrap">
                                  <div className="flex items-center justify-end gap-2">
                                    {item.missingOnTarget && (
                                      <Button
                                        size="xs"
                                        variant="secondary"
                                        disabled={resyncingMissingMode !== null}
                                        onClick={() =>
                                          handleResyncMissing('restore_mapped', [
                                            item.track.trackId,
                                          ])
                                        }
                                      >
                                        <Play className="size-3 text-[#b9481d] dark:text-[#ee8358]" />
                                        {t('rules.restore')}
                                      </Button>
                                    )}
                                    <span className="text-xs text-slate-500 dark:text-zinc-400 font-mono">
                                      {formatDuration(item.track.durationMs)}
                                    </span>
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                        {visibleSourceList.length > diffRenderLimit && (
                          <tr>
                            <td colSpan={5} className="px-4 py-3 text-center">
                              <Button
                                size="xs"
                                variant="secondary"
                                onClick={() => setDiffRenderLimit((n) => n + 200)}
                              >
                                {t('smartPlaylists.viewAllTracks', { count: visibleSourceList.length })}
                              </Button>
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  )}

                  {diffTab === 'onlyInTarget' && (
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="bg-slate-50 dark:bg-zinc-950/60 border-b border-slate-200 dark:border-zinc-800 sticky top-0 z-10">
                          <th className="pl-4 pr-2 py-2.5 w-8">
                            {visibleTargetIds.length > 0 && (
                              <input
                                type="checkbox"
                                checked={allVisibleTargetSelected}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setSelectedTargetIds((prev) => [
                                      ...new Set([...prev, ...visibleTargetIds]),
                                    ]);
                                  } else {
                                    setSelectedTargetIds((prev) =>
                                      prev.filter((id) => !visibleTargetIds.includes(id)),
                                    );
                                  }
                                }}
                                aria-label={t('rules.selectAllTargetOnly')}
                                className="rounded border-slate-300 dark:border-zinc-600 text-[#b9481d] focus:ring-[#d85a2b]/30"
                              />
                            )}
                          </th>
                          <th className="px-3 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                            {t('rules.track')}
                          </th>
                          <th className="px-3 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                            {t('common.status')}
                          </th>
                          <th className="px-3 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                            {t('rules.details')}
                          </th>
                          <th className="px-4 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 text-right whitespace-nowrap">
                            {t('rules.actions')}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-zinc-800">
                        {visibleTargetList.length === 0 ? (
                          <tr>
                            <td
                              colSpan={5}
                              className="px-4 py-8 text-center text-xs text-slate-500 dark:text-zinc-400"
                            >
                              {diffResult.onlyInTarget.length === 0
                                ? t('rules.noExtraTracksIn')
                                : t('rules.noMatchingTracksFound')}
                            </td>
                          </tr>
                        ) : (
                          visibleTargetList.slice(0, diffRenderLimit).map((item, idx) => {
                            const rowKey = `onlyT-${item.track.trackId}-${idx}`;
                            const checked = selectedTargetSet.has(item.track.trackId);
                            return (
                              <tr
                                key={rowKey}
                                className="hover:bg-slate-50 dark:hover:bg-zinc-800/50 align-top"
                              >
                                <td className="pl-4 pr-2 py-3">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(e) => {
                                      const id = item.track.trackId;
                                      setSelectedTargetIds((prev) =>
                                        e.target.checked
                                          ? [...new Set([...prev, id])]
                                          : prev.filter((x) => x !== id),
                                      );
                                    }}
                                    aria-label={t('common.select', { trackTitle: item.track.title })}
                                    className="mt-0.5 rounded border-slate-300 dark:border-zinc-600 text-[#b9481d] focus:ring-[#d85a2b]/30"
                                  />
                                </td>
                                <td className="px-3 py-3 min-w-[200px]">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="text-[13px] font-medium text-slate-900 dark:text-zinc-100 break-words">
                                      {item.track.title}
                                    </span>
                                    <TrackOpenLinks track={item.track} compact />
                                  </div>
                                  <div className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5 truncate max-w-[260px]">
                                    {item.track.artists.join(' / ')}
                                    {item.track.album ? ` · ${item.track.album}` : ''}
                                  </div>
                                </td>
                                <td className="px-3 py-3 whitespace-nowrap">
                                  {item.mappingStatus && item.mappingStatus !== 'UNSYNCED' ? (
                                    <MappingStatusBadge status={item.mappingStatus} />
                                  ) : (
                                    <Pill tone="neutral">{t('rules.targetOnly')}</Pill>
                                  )}
                                </td>
                                <td className="px-3 py-3 text-xs text-slate-500 dark:text-zinc-400 max-w-[240px] break-words leading-relaxed">
                                  {localizeMatchReason(item.note || item.matchReason, isEn) || '-'}
                                </td>
                                <td className="px-4 py-3 text-right whitespace-nowrap">
                                  <div className="flex items-center justify-end gap-1.5">
                                    {!isDiffSourceReadOnly && (
                                      <Button
                                        size="xs"
                                        variant="secondary"
                                        loading={copyingToSourceKey === rowKey}
                                        onClick={() =>
                                          handleCopyOnlyInTargetToSource([item.track], rowKey)
                                        }
                                        title={t('rules.copyTo', { diffSourceLabel, diffResultSourcePlaylistName: diffResult.sourcePlaylistName })}
                                      >
                                        {copyingToSourceKey !== rowKey && (
                                          <ArrowLeftRight className="size-3 text-[#b9481d] dark:text-[#ee8358]" />
                                        )}
                                        {isMultiSourceDiff
                                          ? t('rules.toPrimary')
                                          : t('rules.toSource')}
                                      </Button>
                                    )}
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      onClick={() => openCopyModal('TARGET', [item.track])}
                                      title={t('rules.copyToAnotherPlaylist2')}
                                    >
                                      <FolderOutput className="size-3" />
                                      {t('rules.other')}
                                    </Button>
                                    <Button
                                      size="xs"
                                      variant="ghost"
                                      loading={removingDiffKey === rowKey}
                                      onClick={() =>
                                        handleRemoveDiffTracks(
                                          'TARGET',
                                          [item.track.trackId],
                                          false,
                                          rowKey,
                                        )
                                      }
                                      className="text-slate-500 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/50"
                                      title={t('rules.removeFromTargetPlaylist')}
                                    >
                                      {removingDiffKey !== rowKey && <Trash2 className="size-3" />}
                                      {t('rules.remove')}
                                    </Button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                        {visibleTargetList.length > diffRenderLimit && (
                          <tr>
                            <td colSpan={5} className="px-4 py-3 text-center">
                              <Button
                                size="xs"
                                variant="secondary"
                                onClick={() => setDiffRenderLimit((n) => n + 200)}
                              >
                                {t('smartPlaylists.viewAllTracks', { count: visibleTargetList.length })}
                              </Button>
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  )}

                  {diffTab === 'duplicates' && (
                    <table className="w-full text-left border-collapse">
                      <thead>
                        <tr className="bg-slate-50 dark:bg-zinc-950/60 border-b border-slate-200 dark:border-zinc-800 sticky top-0 z-10">
                          <th className="pl-4 pr-2 py-2.5 w-8">
                            {visibleDupList.length > 0 && (
                              <input
                                type="checkbox"
                                checked={allVisibleDupsSelected}
                                onChange={(e) => {
                                  const allKeys = visibleDupList.map((item, idx) =>
                                    makeDupKey(item, idx),
                                  );
                                  if (e.target.checked) {
                                    setSelectedDupKeys((prev) => [
                                      ...new Set([...prev, ...allKeys]),
                                    ]);
                                  } else {
                                    setSelectedDupKeys((prev) =>
                                      prev.filter((k) => !allKeys.includes(k)),
                                    );
                                  }
                                }}
                                aria-label={t('rules.selectAllVisibleDuplicates')}
                                className="rounded border-slate-300 dark:border-zinc-600 text-[#b9481d] focus:ring-[#d85a2b]/30"
                              />
                            )}
                          </th>
                          <th className="px-3 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                            {t('rules.duplicateTrack')}
                          </th>
                          <th className="px-3 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                            {t('rules.reason')}
                          </th>
                          <th className="px-4 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 text-right whitespace-nowrap">
                            {t('rules.actions')}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-200 dark:divide-zinc-800">
                        {visibleDupList.length === 0 ? (
                          <tr>
                            <td
                              colSpan={4}
                              className="px-4 py-8 text-center text-xs text-slate-500 dark:text-zinc-400"
                            >
                              {allDuplicates.length === 0
                                ? t('rules.noDuplicatesOrAlternate')
                                : t('rules.noMatchingDuplicatesFound')}
                            </td>
                          </tr>
                        ) : (
                          visibleDupList.slice(0, diffRenderLimit).map((item, idx) => {
                            const key = makeDupKey(item, idx);
                            const checked = selectedDupSet.has(key);
                            return (
                              <tr
                                key={key}
                                className="hover:bg-slate-50 dark:hover:bg-zinc-800/50 align-top"
                              >
                                <td className="pl-4 pr-2 py-3">
                                  <input
                                    type="checkbox"
                                    checked={checked}
                                    onChange={(e) => {
                                      setSelectedDupKeys((prev) =>
                                        e.target.checked
                                          ? [...new Set([...prev, key])]
                                          : prev.filter((k) => k !== key),
                                      );
                                    }}
                                    aria-label={t('rules.selectDuplicate', { trackTitle: item.track.title })}
                                    className="mt-0.5 rounded border-slate-300 dark:border-zinc-600 text-[#b9481d] focus:ring-[#d85a2b]/30"
                                  />
                                </td>
                                <td className="px-3 py-3 min-w-[210px]">
                                  <div className="flex items-center gap-1.5 flex-wrap">
                                    <span className="text-[13px] font-medium text-slate-900 dark:text-zinc-100 break-words">
                                      {item.track.title}
                                    </span>
                                    <TrackOpenLinks track={item.track} compact />
                                    <Pill tone={item.side === 'TARGET' ? 'info' : 'warning'}>
                                      {item.side === 'TARGET'
                                        ? t('rules.target3')
                                        : t('rules.source3')}
                                    </Pill>
                                    {item.sameTrackIdDuplicate && (
                                      <Pill tone="error">{t('rules.sameId')}</Pill>
                                    )}
                                  </div>
                                  <div className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5 truncate max-w-[260px]">
                                    {item.track.artists.join(' / ')}
                                    {item.track.album ? ` · ${item.track.album}` : ''}
                                  </div>
                                </td>
                                <td className="px-3 py-3 text-xs text-slate-600 dark:text-zinc-300 max-w-[340px] break-words leading-relaxed">
                                  <div>{localizeMatchReason(item.reason, isEn)}</div>
                                  <div className="text-[11px] text-slate-400 dark:text-zinc-500 mt-1">
                                    {t('rules.matchedTrack')}
                                    {item.matchedCounterpart.title} -{' '}
                                    {item.matchedCounterpart.artists.join(' / ')}
                                    {item.primarySameSideTrack && !item.sameTrackIdDuplicate
                                      ? t('rules.keptOnThisSide', {
                                          title: item.primarySameSideTrack.title,
                                          albumPart: item.primarySameSideTrack.album
                                            ? isEn
                                              ? ` (${item.primarySameSideTrack.album})`
                                              : `（${item.primarySameSideTrack.album}）`
                                            : '',
                                        })
                                      : ''}
                                  </div>
                                </td>
                                <td className="px-4 py-3 text-right whitespace-nowrap">
                                  <div className="flex items-center justify-end gap-1.5">
                                    <Button
                                      size="xs"
                                      variant="secondary"
                                      onClick={() => openCopyModal(item.side, [item.track])}
                                    >
                                      <FolderOutput className="size-3" />
                                      {t('rules.copy2')}
                                    </Button>
                                    <Button
                                      size="xs"
                                      variant="secondary"
                                      loading={removingDiffKey === key}
                                      onClick={() =>
                                        handleDeduplicateItems(item.side, [item], key)
                                      }
                                      title={
                                        item.sameTrackIdDuplicate
                                          ? t('rules.removeExtraSameId')
                                          : item.primarySameSideTrack
                                            ? t('rules.removeThisExtraCopy', { primarySameSideTrackTitle: item.primarySameSideTrack.title })
                                            : t('rules.removeThisDuplicateFrom')
                                      }
                                    >
                                      {removingDiffKey !== key && (
                                        <RotateCcw className="size-3 text-[#b9481d] dark:text-[#ee8358]" />
                                      )}
                                      {item.sameTrackIdDuplicate
                                        ? t('rules.dedupKeep1')
                                        : t('rules.dedup')}
                                    </Button>
                                  </div>
                                </td>
                              </tr>
                            );
                          })
                        )}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
              </div>
            </div>
          );
        })()}
      </Modal>

      {/* Copy / Move Diff Tracks to Another Playlist Modal */}
      {(() => {
        const originAcc = copyModalPayload
          ? accounts.find(
              (a) =>
                a.id ===
                (copyModalPayload.sourceSide === 'TARGET'
                  ? diffResult?.targetAccountId
                  : diffResult?.sourceAccountId),
            )
          : undefined;
        const destAcc = accounts.find((a) => a.id === copyDestAccountId);
        const isCrossPlatform = Boolean(
          originAcc && destAcc && originAcc.platform !== destAcc.platform,
        );

        return (
          <Modal
            open={Boolean(copyModalPayload)}
            onClose={() => setCopyModalPayload(null)}
            size="md"
            title={t('rules.copyMoveToAnother')}
            description={
              copyModalPayload
                ? t('rules.readyToWriteTrack', { tracksLength: copyModalPayload.tracks.length })
                : undefined
            }
            footer={
              <>
                <Button variant="secondary" onClick={() => setCopyModalPayload(null)}>
                  {t('common.cancel')}
                </Button>
                <Button
                  type="submit"
                  form="copy-diff-tracks-form"
                  variant="primary"
                  loading={copySubmitting}
                  disabled={!copyDestAccountId || !copyDestPlaylistId.trim()}
                >
                  {copySubmitting
                    ? t('rules.copying')
                    : copyRemoveAfter
                      ? t('rules.copyRemoveFromOrigin')
                      : t('rules.startCopy')}
                </Button>
              </>
            }
          >
            {copyModalPayload && (
              <form
                id="copy-diff-tracks-form"
                onSubmit={handleConfirmCopyToPlaylist}
                className="space-y-4"
              >
                <div className="rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 px-3 py-2.5 text-xs text-slate-600 dark:text-zinc-300 space-y-1">
                  <div className="font-medium text-slate-900 dark:text-zinc-100">
                    {t('rules.selectedTracks', { tracksLength: copyModalPayload.tracks.length })}
                  </div>
                  <div className="text-slate-500 dark:text-zinc-400 line-clamp-2">
                    {copyModalPayload.tracks
                      .slice(0, 5)
                      .map((track) => `${track.title} - ${track.artists.join('/')}`)
                      .join(t('rules.label'))}
                    {copyModalPayload.tracks.length > 5
                      ? t('rules.total', { tracksLength: copyModalPayload.tracks.length })
                      : ''}
                  </div>
                </div>

                <FormField label={t('rules.destinationAccount')} htmlFor="copy-dest-account">
                  <Select
                    id="copy-dest-account"
                    value={copyDestAccountId}
                    onChange={(e) => {
                      setCopyDestAccountId(e.target.value);
                      setCopyDestPlaylistId('');
                    }}
                    required
                    options={buildAccountSelectOptions(
                      t('rules.selectDestinationAccount'),
                    )}
                  />
                </FormField>

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-medium text-slate-700 dark:text-zinc-300">
                      {t('rules.selectDestinationPlaylist')}
                    </span>
                    {copyDestAccountId && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        loading={copyCreatingPlaylist}
                        onClick={handleCreateCopyDestPlaylist}
                        className="text-[#b9481d] dark:text-[#ee8358]"
                      >
                        {!copyCreatingPlaylist && <FolderPlus className="size-3.5" />}
                        {t('rules.newPlaylist')}
                      </Button>
                    )}
                  </div>

                  {copyDestPlaylists.length > 0 && (
                    <Select
                      id="copy-dest-playlist-select"
                      value={copyDestPlaylistId}
                      onChange={(e) => setCopyDestPlaylistId(e.target.value)}
                    >
                      <option value="">
                        {t('rules.selectFromAccountPlaylists2')}
                      </option>
                      {copyDestPlaylists.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                          {p.trackCount !== undefined
                            ? t('rules.tracks2', { pTrackCount: p.trackCount })
                            : ''}
                        </option>
                      ))}
                    </Select>
                  )}

                  <Input
                    id="copy-dest-playlist-id"
                    mono
                    value={copyDestPlaylistId}
                    onChange={(e) => setCopyDestPlaylistId(e.target.value)}
                    required
                    placeholder={t('rules.orEnterDestinationPlaylist')}
                  />
                </div>

                {isCrossPlatform && (
                  <AlertBanner
                    tone="info"
                    title={t('rules.crossPlatformCopyMode')}
                    description={t('rules.theDestinationAccountIs')}
                  />
                )}

                <label className="flex items-start gap-2.5 p-3 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={copyRemoveAfter}
                    onChange={(e) => setCopyRemoveAfter(e.target.checked)}
                    className="mt-0.5 rounded border-slate-300 dark:border-zinc-600 text-[#b9481d] focus:ring-[#d85a2b]/30"
                  />
                  <div className="space-y-0.5">
                    <div className="text-xs font-medium text-slate-900 dark:text-zinc-100">
                      {t('rules.removeFromOriginPlaylist')}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                      {t('rules.onlyRemovesTracksThat')}
                    </div>
                  </div>
                </label>
              </form>
            )}
          </Modal>
        );
      })()}

      {/* Dry Run Preview Modal */}
      <Modal
        open={Boolean(dryRunResult)}
        onClose={() => setDryRunResult(null)}
        size="xl"
        title={t('rules.dryRunMatchPreview')}
        description={
          dryRunResult
            ? t('rules.dryRunDesc', {
                sourceSummary:
                  (dryRunResult.sourceBreakdown?.length ?? 0) > 1
                    ? t('rules.dryRunMultiSource', { count: dryRunResult.totalSourceTracks })
                    : t('rules.dryRunSingleSource', { count: dryRunResult.totalSourceTracks }),
                previewCount: dryRunResult.items.length,
                removePart: dryRunResult.summary.toRemove
                  ? t('rules.dryRunRemovePart', { count: dryRunResult.summary.toRemove })
                  : '',
              })
            : undefined
        }
        footer={
          <Button variant="secondary" onClick={() => setDryRunResult(null)}>
            {t('rules.closePreview')}
          </Button>
        }
      >
        {dryRunResult && (
          <div className="space-y-4">
            {/* Multi-Source Breakdown & Cross-Source Dedup Summary */}
            {((dryRunResult.crossSourceDedupCount ?? 0) > 0 ||
              (dryRunResult.sourceBreakdown && dryRunResult.sourceBreakdown.length > 1)) && (
              <div className="rounded-lg bg-stone-100/70 dark:bg-zinc-800/30 border border-stone-200/80 dark:border-zinc-700/60 px-3.5 py-2.5 space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  {dryRunResult.sourceBreakdown && dryRunResult.sourceBreakdown.length > 1 && (
                    <Pill tone="info" mono>
                      {t('rules.multiSource13', { sourceBreakdownLength: dryRunResult.sourceBreakdown.length })}
                    </Pill>
                  )}
                  {(dryRunResult.crossSourceDedupCount ?? 0) > 0 && (
                    <Pill tone="success" mono>
                      {t('rules.crossSourceDeduped', { value: dryRunResult.crossSourceDedupCount })}
                    </Pill>
                  )}
                </div>
                {dryRunResult.sourceBreakdown && dryRunResult.sourceBreakdown.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 dark:text-zinc-300">
                    {dryRunResult.sourceBreakdown.map((src, i) => (
                      <span
                        key={`${src.accountId}-${src.playlistId}-${i}`}
                        className="inline-flex items-center gap-1.5 rounded-md bg-white/80 dark:bg-zinc-900/80 border border-slate-200/80 dark:border-zinc-800 px-2 py-0.5 text-[11.5px]"
                      >
                        <PlatformLogo platform={src.platform} className="size-3.5" />
                        <span className="truncate max-w-[160px]">
                          {src.playlistName || src.playlistId}
                        </span>
                        <span className="font-mono text-slate-500 dark:text-zinc-400">
                          {t('rules.tracks6', { srcRawCount: src.rawCount })}
                        </span>
                      </span>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Summary KPI Strip */}
            <div className="flex flex-wrap items-baseline gap-x-8 gap-y-3 border-b border-slate-200 dark:border-zinc-800 pb-4">
              <div className="space-y-1">
                <div className="text-xs text-slate-500 dark:text-zinc-400">
                  {t('rules.previewed')}
                </div>
                <div className="flex items-baseline gap-2">
                  <span className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-zinc-100 tabular-nums">
                    {dryRunResult.items.length}
                  </span>
                  <span className="text-xs text-slate-500 dark:text-zinc-400 font-mono">
                    {t('rules.label2', { value: dryRunResult.totalSourceTracks })}
                  </span>
                </div>
              </div>

              <div className="space-y-1">
                <StatusDot
                  tone="success"
                  label={
                    <span className="text-xs text-slate-500 dark:text-zinc-400">
                      {t('common.synced')}
                    </span>
                  }
                />
                <div className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-zinc-100 tabular-nums">
                  {dryRunResult.summary.synced}
                </div>
              </div>

              <div className="space-y-1">
                <StatusDot
                  tone="warning"
                  label={
                    <span className="text-xs text-slate-500 dark:text-zinc-400">
                      {t('common.degraded2')}
                    </span>
                  }
                />
                <div className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-zinc-100 tabular-nums">
                  {dryRunResult.summary.degraded}
                </div>
              </div>

              <div className="space-y-1">
                <StatusDot
                  tone="info"
                  label={
                    <span className="text-xs text-slate-500 dark:text-zinc-400">
                      {t('rules.needsReview')}
                    </span>
                  }
                />
                <div className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-zinc-100 tabular-nums">
                  {dryRunResult.summary.needsReview}
                </div>
              </div>

              <div className="space-y-1">
                <StatusDot
                  tone="error"
                  label={
                    <span className="text-xs text-slate-500 dark:text-zinc-400">
                      {t('common.notFound')}
                    </span>
                  }
                />
                <div className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-zinc-100 tabular-nums">
                  {dryRunResult.summary.notFound}
                </div>
              </div>

              {Boolean(dryRunResult.summary.toRemove) && (
                <div className="space-y-1">
                  <StatusDot
                    tone="error"
                    label={
                      <span className="text-xs text-slate-500 dark:text-zinc-400">
                        {t('rules.toRemove')}
                      </span>
                    }
                  />
                  <div className="text-2xl font-semibold tracking-tight text-rose-600 dark:text-rose-400 tabular-nums">
                    -{dryRunResult.summary.toRemove}
                  </div>
                </div>
              )}
            </div>

            {dryRunResult.toRemoveTracks && dryRunResult.toRemoveTracks.length > 0 && (
              <AlertBanner
                tone="warning"
                title={t('rules.mirrorModeWillRemove', { toRemoveTracksLength: dryRunResult.toRemoveTracks.length })}
                description={dryRunResult.toRemoveTracks
                  .map((track) => `${track.title} - ${track.artists.join('/')}`)
                  .join(t('rules.label'))}
              />
            )}

            {/* Preview Table */}
            <div className="rounded-xl border border-slate-200 dark:border-zinc-800 overflow-hidden bg-white dark:bg-zinc-900">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-slate-50 dark:bg-zinc-950/60 border-b border-slate-200 dark:border-zinc-800">
                      <th className="px-4 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                        {t('common.sourceTrack')}
                      </th>
                      <th className="px-4 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                        {t('rules.matchStatus')}
                      </th>
                      <th className="px-4 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                        {t('rules.targetCandidate')}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-200 dark:divide-zinc-800">
                    {dryRunResult.items.length === 0 ? (
                      <tr>
                        <td
                          colSpan={3}
                          className="px-4 py-8 text-center text-xs text-slate-500 dark:text-zinc-400"
                        >
                          {t('rules.noPendingSourceTracks')}
                        </td>
                      </tr>
                    ) : (
                      dryRunResult.items.map((item, idx) => {
                        const getVideoWatchUrl = (track: CanonicalTrack): string | null => {
                          if (!isVideoPlatform(track.platform)) return null;
                          if (track.externalUrl) return track.externalUrl;
                          return track.platform === 'bilibili'
                            ? `https://www.bilibili.com/video/${encodeURIComponent(track.trackId)}`
                            : `https://www.youtube.com/watch?v=${encodeURIComponent(track.trackId)}`;
                        };
                        const sourceVideoUrl = getVideoWatchUrl(item.sourceTrack);
                        const candTrack = item.selectedCandidate?.track ?? null;
                        const candVideoUrl = candTrack ? getVideoWatchUrl(candTrack) : null;

                        return (
                        <tr
                          key={`${item.sourceTrack.trackId}-${idx}`}
                          className="hover:bg-slate-50 dark:hover:bg-zinc-800/50 align-top"
                        >
                          <td className="px-4 py-3 min-w-[200px]">
                            <div className="space-y-1">
                              <div className="flex items-center gap-2 flex-wrap">
                                {sourceVideoUrl ? (
                                  <a
                                    href={sourceVideoUrl}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="text-[13px] font-medium text-slate-900 dark:text-zinc-100 hover:text-[#b9481d] dark:hover:text-[#ee8358] hover:underline inline-flex items-center gap-1"
                                  >
                                    <span>{item.sourceTrack.title}</span>
                                    <ExternalLink className="size-3 shrink-0 opacity-70" />
                                  </a>
                                ) : (
                                  <span className="text-[13px] font-medium text-slate-900 dark:text-zinc-100">
                                    {item.sourceTrack.title}
                                  </span>
                                )}
                                <VersionBadge version={item.sourceVersion} />
                                <TrackOpenLinks track={item.sourceTrack} compact />
                              </div>
                              <div className="text-xs text-slate-500 dark:text-zinc-400">
                                {item.sourceTrack.artists.join(' / ')}
                                {item.sourceTrack.album ? ` · ${item.sourceTrack.album}` : ''}
                              </div>
                            </div>
                          </td>

                          <td className="px-4 py-3 whitespace-nowrap">
                            <div className="flex flex-col items-start gap-1">
                              <MappingStatusBadge status={item.status} />
                              {item.alreadyInTarget && (
                                <span className="text-[11px] text-slate-400 dark:text-zinc-500">
                                  {t('rules.alreadyInTargetSkipped')}
                                </span>
                              )}
                            </div>
                          </td>

                          <td className="px-4 py-3 min-w-[240px]">
                            <div className="space-y-1">
                              {item.selectedCandidate && candTrack ? (
                                <>
                                  <div className="flex items-center gap-2 flex-wrap">
                                    {candVideoUrl ? (
                                      <a
                                        href={candVideoUrl}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="text-[13px] font-medium text-slate-900 dark:text-zinc-100 hover:text-[#b9481d] dark:hover:text-[#ee8358] hover:underline"
                                      >
                                        {candTrack.title}
                                      </a>
                                    ) : (
                                      <span className="text-[13px] font-medium text-slate-900 dark:text-zinc-100">
                                        {candTrack.title}
                                      </span>
                                    )}
                                    <VersionBadge version={item.selectedCandidate.versionType} />
                                    <Pill tone="info" mono>
                                      {(item.selectedCandidate.score * 100).toFixed(0)}%
                                    </Pill>
                                    {candVideoUrl ? (
                                      <a
                                        href={candVideoUrl}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="inline-flex items-center gap-1 rounded-md border border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 dark:text-zinc-300 hover:border-stone-400 hover:text-[#b9481d] dark:hover:border-[#e26d3f] dark:hover:text-[#ee8358] transition-colors"
                                      >
                                        <ExternalLink className="size-3 shrink-0" />
                                        <span>{t('videoLibrary.watchVideo')}</span>
                                      </a>
                                    ) : (
                                      <TrackOpenLinks track={candTrack} compact />
                                    )}
                                  </div>
                                  <div className="flex items-center gap-1.5 flex-wrap text-xs text-slate-500 dark:text-zinc-400">
                                    {candTrack.isOfficialChannel && (
                                      <BadgeCheck className="size-3.5 text-sky-500 shrink-0" />
                                    )}
                                    <span>{candTrack.channelName || candTrack.artists.join(' / ')}</span>
                                    {candTrack.album ? <span>· {candTrack.album}</span> : null}
                                    {candVideoUrl && candTrack.durationMs ? (
                                      <span className="font-mono text-[11px] text-slate-400 dark:text-zinc-500">
                                        · {formatDuration(candTrack.durationMs)}
                                      </span>
                                    ) : null}
                                    {candVideoUrl && (
                                      <span className="font-mono text-[11px] text-slate-400 dark:text-zinc-500">
                                        · {candTrack.trackId}
                                      </span>
                                    )}
                                  </div>
                                </>
                              ) : (
                                <div className="text-xs font-medium text-rose-600 dark:text-rose-400">
                                  {t('rules.noCandidateAutoSelected')}
                                </div>
                              )}
                              {item.reason && (
                                <div className="text-[11.5px] text-slate-400 dark:text-zinc-500 leading-relaxed">
                                  {localizeMatchReason(item.reason, isEn)}
                                </div>
                              )}
                            </div>
                          </td>
                        </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </Modal>
      </>
      )}
    </div>
  );
}
