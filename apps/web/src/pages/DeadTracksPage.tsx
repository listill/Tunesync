import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  ArrowUpDown,
  CalendarClock,
  CalendarDays,
  Check,
  CheckCircle2,
  Clock,
  EyeOff,
  FolderSearch,
  History,
  Layers,
  ListMusic,
  Loader2,
  Music2,
  Pause,
  Play,
  Radar,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Sparkles,
  Trash2,
  Volume2,
} from 'lucide-react';
import type {
  CanonicalTrack,
  DeadTrackAlternativesDto,
  DeadTrackFindingDto,
  DeadTrackMonitorSettings,
  DeadTrackMonitorStatusDto,
  DeadTrackReason,
  DeadTrackScanRecord,
  DeadTrackScanScope,
  DeadTrackStatus,
  Platform,
  PlatformAccountDto,
  PlaylistSummary,
} from '@tunesync/shared';
import { api } from '../api';
import {
  formatDuration,
  getPlatformLabel,
  PlatformBadge,
  VersionBadge,
} from '../components/Badges';
import {
  localizeAlertMessage,
  localizeDeadDetail,
  localizeMatchReason,
  useI18n,
  type TranslationKey,
} from '../lib/i18n';
import { PlatformLogo } from '../components/PlatformLogos';
import { PlaylistPolishPanel } from '../components/PlaylistPolishPanel';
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
  Pill,
  Select,
  StatCard,
  Switch,
  cn,
  type SelectOption,
  type SemanticTone,
} from '../components/ui';

interface DeadTracksPageProps {
  accounts: PlatformAccountDto[];
  initialStatus?: DeadTrackMonitorStatusDto | null;
  onNotify: (msg: string, isError?: boolean) => void;
  onRefreshBadge: (nextStatus?: DeadTrackMonitorStatusDto) => Promise<void> | void;
}

type MonitorTab = 'findings' | 'polish' | 'upgrade' | 'schedule';
type StatusFilter = 'ALL' | DeadTrackStatus;

const ALL_PLATFORMS: Platform[] = [
  'qqmusic',
  'netease',
  'spotify',
  'apple_music',
  'youtube_music',
  'tidal',
  'deezer',
  'qobuz',
  'bilibili',
  'youtube',
  'navidrome',
  'jellyfin',
  'plex',
];

function isPublicOnlyAccount(acc: PlatformAccountDto | null | undefined): boolean {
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

const DEFAULT_SETTINGS: DeadTrackMonitorSettings = {
  enabled: false,
  frequency: 'weekly',
  timeOfDay: '04:00',
  dayOfWeek: 0,
  scanScope: 'RULE_PLAYLISTS',
  notifyOnNewDeadTracks: true,
  enableDeadTrackScan: true,
  enableDuplicateScan: false,
  enableVersionUpgradeScan: false,
};

const BASE_MINUTE_VALUES = ['00', '15', '30', '45'];

const DAY_OF_WEEK_LABELS: Array<{ value: string; key: TranslationKey }> = [
  { value: '0', key: 'deadTracks.dayOfWeek.0' },
  { value: '1', key: 'deadTracks.dayOfWeek.1' },
  { value: '2', key: 'deadTracks.dayOfWeek.2' },
  { value: '3', key: 'deadTracks.dayOfWeek.3' },
  { value: '4', key: 'deadTracks.dayOfWeek.4' },
  { value: '5', key: 'deadTracks.dayOfWeek.5' },
  { value: '6', key: 'deadTracks.dayOfWeek.6' },
];

const REASON_META: Record<DeadTrackReason, { key: TranslationKey; tone: SemanticTone }> = {
  COPYRIGHT_REMOVED: { key: 'deadTracks.reason.COPYRIGHT_REMOVED', tone: 'error' },
  REGION_RESTRICTED: { key: 'deadTracks.reason.REGION_RESTRICTED', tone: 'warning' },
  DELETED_OR_PRIVATE: { key: 'deadTracks.reason.DELETED_OR_PRIVATE', tone: 'error' },
  NO_CATALOG_MATCH: { key: 'deadTracks.reason.NO_CATALOG_MATCH', tone: 'warning' },
  UNPLAYABLE: { key: 'deadTracks.reason.UNPLAYABLE', tone: 'warning' },
};

const STATUS_META: Record<DeadTrackStatus, { key: TranslationKey; tone: SemanticTone }> = {
  OPEN: { key: 'deadTracks.status.OPEN', tone: 'warning' },
  REPLACED: { key: 'deadTracks.status.REPLACED', tone: 'success' },
  RECOVERED: { key: 'deadTracks.status.RECOVERED', tone: 'info' },
  IGNORED: { key: 'deadTracks.status.IGNORED', tone: 'neutral' },
};

const STATUS_FILTERS: Array<{ value: StatusFilter; key: TranslationKey }> = [
  { value: 'OPEN', key: 'deadTracks.status.OPEN' },
  { value: 'ALL', key: 'deadTracks.status.ALL' },
  { value: 'REPLACED', key: 'deadTracks.status.REPLACED' },
  { value: 'RECOVERED', key: 'deadTracks.status.RECOVERED' },
  { value: 'IGNORED', key: 'deadTracks.status.IGNORED' },
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function formatShortDateTime(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatDurationMs(
  startedAt: number,
  finishedAt: number,
  t: (key: TranslationKey, params?: Record<string, string | number>) => string,
): string {
  const sec = Math.max(0, Math.round((finishedAt - startedAt) / 1000));
  if (sec < 60) return t('deadTracks.durationSec', { sec });
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return t('deadTracks.durationMinSec', { min, sec: rem });
}

function parseTimeOfDay(timeOfDay: string): { hour: string; minute: string } {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(timeOfDay);
  if (!match) return { hour: '04', minute: '00' };
  return { hour: match[1]!, minute: match[2]! };
}

function getScoreTone(score: number): SemanticTone {
  if (score >= 0.8) return 'success';
  if (score >= 0.6) return 'info';
  return 'warning';
}

function getDefaultAltQuery(finding: DeadTrackFindingDto): string {
  return `${finding.track.title} ${finding.track.artists.join(' ')}`.trim();
}

function ToggleRow({
  checked,
  onChange,
  label,
  description,
  disabled = false,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  description?: string;
  disabled?: boolean;
}) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0 space-y-0.5">
        <div className="text-[13px] font-medium text-slate-900 dark:text-zinc-100">{label}</div>
        {description && (
          <p className="text-xs text-slate-500 dark:text-zinc-400 leading-relaxed">{description}</p>
        )}
      </div>
      <Switch
        checked={checked}
        onChange={onChange}
        ariaLabel={label}
        disabled={disabled}
        className="mt-0.5"
      />
    </div>
  );
}

function TrackCover({
  coverUrl,
  title,
  size = 'md',
}: {
  coverUrl?: string;
  title: string;
  size?: 'sm' | 'md';
}) {
  const [imgFailed, setImgFailed] = useState(false);
  useEffect(() => {
    setImgFailed(false);
  }, [coverUrl]);
  const dim = size === 'sm' ? 'size-10 rounded-lg' : 'size-12 rounded-lg';

  if (coverUrl && !imgFailed) {
    return (
      <img
        src={coverUrl}
        alt={title}
        loading="lazy"
        onError={() => setImgFailed(true)}
        className={cn(
          dim,
          'object-cover shrink-0 border border-slate-200/80 dark:border-zinc-800 bg-slate-100 dark:bg-zinc-800',
        )}
      />
    );
  }

  return (
    <div
      aria-hidden="true"
      className={cn(
        dim,
        'shrink-0 grid place-items-center border border-slate-200/80 dark:border-zinc-800 bg-slate-100 dark:bg-zinc-800/80 text-slate-400 dark:text-zinc-500',
      )}
    >
      <Music2 className={size === 'sm' ? 'size-4' : 'size-5'} />
    </div>
  );
}

export function DeadTracksPage({
  accounts,
  initialStatus = null,
  onNotify,
  onRefreshBadge,
}: DeadTracksPageProps) {
  const { t, isEn } = useI18n();
  const [activeTab, setActiveTab] = useState<MonitorTab>('findings');
  const [status, setStatus] = useState<DeadTrackMonitorStatusDto | null>(initialStatus);
  const [findings, setFindings] = useState<DeadTrackFindingDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Filters
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('OPEN');
  const [platformFilter, setPlatformFilter] = useState<Platform | 'ALL'>('ALL');
  const [searchText, setSearchText] = useState('');

  // Batch selection
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [busyFindingId, setBusyFindingId] = useState<string | null>(null);
  const selectAllRef = useRef<HTMLInputElement | null>(null);

  // Scan state
  const [scanningAll, setScanningAll] = useState(false);

  // Targeted playlist scan modal state
  const [targetScanOpen, setTargetScanOpen] = useState(false);
  const [targetScanAccountId, setTargetScanAccountId] = useState('');
  const [targetScanPlaylists, setTargetScanPlaylists] = useState<PlaylistSummary[]>([]);
  const [targetScanLoadingPl, setTargetScanLoadingPl] = useState(false);
  const [targetScanPlaylistId, setTargetScanPlaylistId] = useState('');
  const [targetScanRunning, setTargetScanRunning] = useState(false);

  // Schedule settings form state
  const [settingsForm, setSettingsForm] = useState<DeadTrackMonitorSettings>(
    initialStatus?.settings ?? DEFAULT_SETTINGS,
  );
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [savingSettings, setSavingSettings] = useState(false);

  // Replacement modal state
  const [replaceModalFinding, setReplaceModalFinding] = useState<DeadTrackFindingDto | null>(null);
  const [altTargetAccountId, setAltTargetAccountId] = useState('');
  const [altTargetPlaylists, setAltTargetPlaylists] = useState<PlaylistSummary[]>([]);
  const [altLoadingPlaylists, setAltLoadingPlaylists] = useState(false);
  const [altTargetPlaylistId, setAltTargetPlaylistId] = useState('');
  const [altQuery, setAltQuery] = useState('');
  const [altRemoveOriginal, setAltRemoveOriginal] = useState(true);
  const [altSearching, setAltSearching] = useState(false);
  const [altError, setAltError] = useState<string | null>(null);
  const [altResult, setAltResult] = useState<DeadTrackAlternativesDto | null>(null);
  const [replacingTrackId, setReplacingTrackId] = useState<string | null>(null);
  const altQueryRef = useRef('');
  const altSearchSeqRef = useRef(0);

  useEffect(() => {
    altQueryRef.current = altQuery;
  }, [altQuery]);

  // Audio preview state inside replacement modal
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playingPreviewUrl, setPlayingPreviewUrl] = useState<string | null>(null);

  const stopPreviewAudio = useCallback(() => {
    const audio = audioRef.current;
    if (audio) {
      audio.onended = null;
      audio.onerror = null;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      audioRef.current = null;
    }
    setPlayingPreviewUrl(null);
  }, []);

  useEffect(() => {
    return () => {
      stopPreviewAudio();
    };
  }, [stopPreviewAudio]);

  const togglePreviewAudio = useCallback(
    (previewUrl: string) => {
      if (playingPreviewUrl === previewUrl) {
        stopPreviewAudio();
        return;
      }
      stopPreviewAudio();
      const audio = new Audio(previewUrl);
      audioRef.current = audio;
      setPlayingPreviewUrl(previewUrl);
      audio.onended = () => {
        setPlayingPreviewUrl((cur) => (cur === previewUrl ? null : cur));
      };
      audio.onerror = () => {
        setPlayingPreviewUrl((cur) => (cur === previewUrl ? null : cur));
        onNotify(
          t('common.audioPreviewIsCurrently'),
          true,
        );
      };
      void audio.play().catch(() => {
        setPlayingPreviewUrl((cur) => (cur === previewUrl ? null : cur));
        onNotify(
          t('common.browserBlockedOrFailed'),
          true,
        );
      });
    },
    [playingPreviewUrl, stopPreviewAudio, onNotify, t],
  );

  const loadAll = useCallback(
    async (opts: { syncForm?: boolean; propagateBadge?: boolean } = {}) => {
      try {
        const [nextStatus, nextFindings] = await Promise.all([
          api.getDeadTrackStatus(),
          api.listDeadTracks(),
        ]);
        setStatus(nextStatus);
        setFindings(nextFindings);
        setLoadError(null);
        if (opts.syncForm || !settingsDirty) {
          setSettingsForm({ ...DEFAULT_SETTINGS, ...nextStatus.settings });
          if (opts.syncForm) setSettingsDirty(false);
        }
        if (opts.propagateBadge !== false) {
          await onRefreshBadge(nextStatus);
        }
        return { nextStatus, nextFindings };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setLoadError(msg);
        throw err;
      } finally {
        setLoading(false);
      }
    },
    [onRefreshBadge, settingsDirty],
  );

  useEffect(() => {
    void loadAll({ syncForm: true, propagateBadge: false }).catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Keep selections valid when findings change
  useEffect(() => {
    const validIds = new Set(findings.map((f) => f.id));
    setSelectedIds((prev) => {
      const next = prev.filter((id) => validIds.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [findings]);

  // Derived filtered findings
  const queryLower = searchText.trim().toLowerCase();
  const filteredFindings = useMemo(() => {
    return findings.filter((item) => {
      if (statusFilter !== 'ALL' && item.status !== statusFilter) return false;
      if (platformFilter !== 'ALL' && item.platform !== platformFilter) return false;
      if (queryLower) {
        const hay = [
          item.track.title,
          ...item.track.artists,
          item.track.album ?? '',
          item.playlistName,
          item.accountName,
          item.detail ?? '',
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(queryLower)) return false;
      }
      return true;
    });
  }, [findings, statusFilter, platformFilter, queryLower]);

  const statusCounts = useMemo(() => {
    const counts = { ALL: findings.length, OPEN: 0, REPLACED: 0, RECOVERED: 0, IGNORED: 0 };
    for (const f of findings) {
      counts[f.status] += 1;
    }
    return counts;
  }, [findings]);

  const summary = status?.summary ?? {
    open: statusCounts.OPEN,
    replaced: statusCounts.REPLACED,
    ignored: statusCounts.IGNORED,
    recovered: statusCounts.RECOVERED,
    total: statusCounts.ALL,
    byPlatform: {},
  };

  // Batch selection derived state
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const filteredIds = useMemo(() => filteredFindings.map((f) => f.id), [filteredFindings]);
  const selectedInFiltered = useMemo(
    () => filteredFindings.filter((f) => selectedSet.has(f.id)),
    [filteredFindings, selectedSet],
  );
  const selectedOpenIds = useMemo(
    () => selectedInFiltered.filter((f) => f.status === 'OPEN').map((f) => f.id),
    [selectedInFiltered],
  );
  const selectedIgnoredIds = useMemo(
    () => selectedInFiltered.filter((f) => f.status === 'IGNORED').map((f) => f.id),
    [selectedInFiltered],
  );
  const allFilteredSelected =
    filteredIds.length > 0 && selectedInFiltered.length === filteredIds.length;
  const someFilteredSelected =
    selectedInFiltered.length > 0 && selectedInFiltered.length < filteredIds.length;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = someFilteredSelected;
    }
  }, [someFilteredSelected]);

  const toggleSelectAllFiltered = () => {
    if (allFilteredSelected) {
      const fSet = new Set(filteredIds);
      setSelectedIds((prev) => prev.filter((id) => !fSet.has(id)));
    } else {
      setSelectedIds((prev) => [...new Set([...prev, ...filteredIds])]);
    }
  };

  const toggleSelectOne = (id: string) => {
    setSelectedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  // Run full / default scope scan
  const handleRunScanNow = async () => {
    setScanningAll(true);
    try {
      const res = await api.runDeadTrackScan();
      await loadAll({ syncForm: false, propagateBadge: true });
      const { scan } = res;
      if (scan.status === 'FAILED') {
        onNotify(scan.errorMessage || t('deadTracks.libraryScanFailed'), true);
      } else {
        const parts = [
          t('deadTracks.scannedPlaylistsTracks', { scanPlaylistsScanned: scan.playlistsScanned, scanTracksScanned: scan.tracksScanned }),
          t('deadTracks.foundUnavailable', { scanDeadFoundCount: scan.deadFoundCount }),
        ];
        if (scan.newDeadCount > 0) {
          parts.push(t('deadTracks.new', { scanNewDeadCount: scan.newDeadCount }));
        }
        if (scan.recoveredCount > 0) {
          parts.push(t('deadTracks.recovered', { scanRecoveredCount: scan.recoveredCount }));
        }
        onNotify(parts.join(isEn ? ', ' : '，'), scan.status === 'PARTIAL');
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setScanningAll(false);
    }
  };

  // Targeted playlist scan modal handlers
  const selectedTargetScanAccount = useMemo(
    () => accounts.find((a) => a.id === targetScanAccountId) ?? null,
    [accounts, targetScanAccountId],
  );
  const isTargetScanPublicOnly = isPublicOnlyAccount(selectedTargetScanAccount);

  const openTargetScanModal = () => {
    const firstAcc = accounts[0]?.id ?? '';
    setTargetScanAccountId(firstAcc);
    setTargetScanPlaylistId('');
    setTargetScanPlaylists([]);
    setTargetScanOpen(true);
  };

  useEffect(() => {
    if (!targetScanOpen || !targetScanAccountId) {
      setTargetScanPlaylists([]);
      setTargetScanPlaylistId('');
      setTargetScanLoadingPl(false);
      return;
    }
    if (isTargetScanPublicOnly) {
      setTargetScanPlaylists([]);
      setTargetScanPlaylistId('');
      setTargetScanLoadingPl(false);
      return;
    }
    let active = true;
    setTargetScanLoadingPl(true);
    setTargetScanPlaylistId('');
    api
      .getPlaylists(targetScanAccountId)
      .then((pls) => {
        if (!active) return;
        setTargetScanPlaylists(pls);
        if (pls.length > 0) setTargetScanPlaylistId(pls[0]!.id);
      })
      .catch((err) => {
        if (!active) return;
        setTargetScanPlaylists([]);
        onNotify(
          err instanceof Error ? err.message : t('deadTracks.failedToLoadPlaylists'),
          true,
        );
      })
      .finally(() => {
        if (active) setTargetScanLoadingPl(false);
      });
    return () => {
      active = false;
    };
  }, [targetScanOpen, targetScanAccountId, isTargetScanPublicOnly, onNotify, t]);

  const handleRunTargetedScan = async () => {
    const trimmedPlaylistId = targetScanPlaylistId.trim();
    if (!targetScanAccountId || !trimmedPlaylistId) {
      onNotify(
        isTargetScanPublicOnly
          ? t('deadTracks.pleaseEnterAPublic')
          : t('deadTracks.pleaseSelectAnAccount'),
        true,
      );
      return;
    }
    const chosenPl = targetScanPlaylists.find((p) => p.id === trimmedPlaylistId);
    setTargetScanRunning(true);
    try {
      const res = await api.runDeadTrackScan({
        accountId: targetScanAccountId,
        playlistId: trimmedPlaylistId,
        playlistName: chosenPl?.name,
      });
      await loadAll({ syncForm: false, propagateBadge: true });
      setTargetScanOpen(false);
      const { scan } = res;
      if (scan.status === 'FAILED') {
        onNotify(scan.errorMessage || t('deadTracks.targetedScanFailed'), true);
      } else {
        const targetLabel = chosenPl?.name ?? trimmedPlaylistId;
        onNotify(
          t('deadTracks.targetedScanCompleted', {
            target: targetLabel,
            scanned: scan.tracksScanned,
            dead: scan.deadFoundCount,
            newPart:
              scan.newDeadCount > 0
                ? t('deadTracks.targetedScanNewPart', { count: scan.newDeadCount })
                : '',
            recoveredPart:
              scan.recoveredCount > 0
                ? t('deadTracks.targetedScanRecoveredPart', { count: scan.recoveredCount })
                : '',
          }),
        );
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setTargetScanRunning(false);
    }
  };

  // Single finding status / delete mutations
  const handleToggleStatus = async (finding: DeadTrackFindingDto, nextStatus: 'OPEN' | 'IGNORED') => {
    setBusyFindingId(finding.id);
    try {
      await api.updateDeadTrackStatus(finding.id, nextStatus);
      await loadAll({ syncForm: false, propagateBadge: true });
      onNotify(
        nextStatus === 'IGNORED'
          ? t('deadTracks.ignored', { trackTitle: finding.track.title })
          : t('deadTracks.reopened', { trackTitle: finding.track.title }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyFindingId(null);
    }
  };

  const handleDeleteFinding = async (finding: DeadTrackFindingDto) => {
    if (
      !confirm(
        t('deadTracks.deleteTheDeadTrack', { trackTitle: finding.track.title }),
      )
    )
      return;
    setBusyFindingId(finding.id);
    try {
      await api.deleteDeadTrack(finding.id);
      await loadAll({ syncForm: false, propagateBadge: true });
      onNotify(
        t('deadTracks.deletedRecordFor', { trackTitle: finding.track.title }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyFindingId(null);
    }
  };

  const handleBatchStatus = async (ids: string[], nextStatus: 'OPEN' | 'IGNORED') => {
    if (ids.length === 0) return;
    if (
      nextStatus === 'IGNORED' &&
      !confirm(
        t('deadTracks.ignoreSelectedDeadTrack', { idsLength: ids.length }),
      )
    ) {
      return;
    }
    setBatchBusy(true);
    try {
      let totalUpdated = 0;
      for (let i = 0; i < ids.length; i += 200) {
        const res = await api.batchUpdateDeadTrackStatus(ids.slice(i, i + 200), nextStatus);
        totalUpdated += res.updated;
      }
      setSelectedIds((prev) => prev.filter((id) => !ids.includes(id)));
      await loadAll({ syncForm: false, propagateBadge: true });
      onNotify(
        nextStatus === 'IGNORED'
          ? t('deadTracks.ignoredRecords', { totalUpdated })
          : t('deadTracks.reopenedRecords', { totalUpdated }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBatchBusy(false);
    }
  };

  // Schedule settings save
  const { hour, minute } = useMemo(
    () => parseTimeOfDay(settingsForm.timeOfDay),
    [settingsForm.timeOfDay],
  );

  const hourOptions = useMemo<SelectOption[]>(
    () =>
      Array.from({ length: 24 }, (_, idx) => {
        const val = String(idx).padStart(2, '0');
        return { value: val, label: t('deadTracks.hourOption', { val }) };
      }),
    [t],
  );

  const dayOfWeekOptions = useMemo<SelectOption[]>(
    () => DAY_OF_WEEK_LABELS.map((item) => ({ value: item.value, label: t(item.key) })),
    [t],
  );

  const minuteOptions = useMemo<SelectOption[]>(() => {
    const set = new Set(BASE_MINUTE_VALUES);
    set.add(minute);
    return Array.from(set)
      .sort()
      .map((val) => ({ value: val, label: t('deadTracks.minuteOption', { val }) }));
  }, [minute, t]);

  const updateSettings = (patch: Partial<DeadTrackMonitorSettings>) => {
    setSettingsDirty(true);
    setSettingsForm((prev) => ({ ...prev, ...patch }));
  };

  const handleSaveSettings = async (e: FormEvent) => {
    e.preventDefault();
    setSavingSettings(true);
    try {
      const nextStatus = await api.saveDeadTrackSettings(settingsForm);
      setStatus(nextStatus);
      setSettingsForm({ ...DEFAULT_SETTINGS, ...nextStatus.settings });
      setSettingsDirty(false);
      await onRefreshBadge(nextStatus);
      onNotify(
        nextStatus.settings.enabled && nextStatus.nextRunAt
          ? t('deadTracks.scanSettingsSavedNext', { nextStatusNextRunAt: formatShortDateTime(nextStatus.nextRunAt) })
          : t('deadTracks.scanSettingsSaved'),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingSettings(false);
    }
  };

  // Alternative search & replacement modal handlers
  const runAlternativeSearch = useCallback(
    async (
      finding: DeadTrackFindingDto,
      targetAccountId: string,
      queryText: string,
      targetPlaylistId?: string,
    ) => {
      const resolvedAccountId = targetAccountId || finding.accountId;
      const resolvedPlaylistId =
        resolvedAccountId === finding.accountId
          ? finding.playlistId
          : targetPlaylistId || undefined;
      const defaultQuery = getDefaultAltQuery(finding);
      const trimmedQuery = queryText.trim();
      const customQuery =
        trimmedQuery && trimmedQuery.toLowerCase() !== defaultQuery.toLowerCase()
          ? trimmedQuery
          : undefined;

      const seq = ++altSearchSeqRef.current;
      setAltSearching(true);
      setAltError(null);
      stopPreviewAudio();
      try {
        const res = await api.searchDeadTrackAlternatives(finding.id, {
          targetAccountId: resolvedAccountId,
          targetPlaylistId: resolvedPlaylistId,
          query: customQuery,
          limit: 15,
        });
        if (seq !== altSearchSeqRef.current) return;
        setAltResult(res);
      } catch (err) {
        if (seq !== altSearchSeqRef.current) return;
        const msg = err instanceof Error ? err.message : String(err);
        setAltError(msg);
        setAltResult(null);
      } finally {
        if (seq === altSearchSeqRef.current) {
          setAltSearching(false);
        }
      }
    },
    [stopPreviewAudio],
  );

  const openReplaceModal = (finding: DeadTrackFindingDto) => {
    stopPreviewAudio();
    const defaultQuery = getDefaultAltQuery(finding);
    altQueryRef.current = defaultQuery;
    setReplaceModalFinding(finding);
    setAltTargetAccountId(finding.accountId);
    setAltTargetPlaylists([]);
    setAltTargetPlaylistId('');
    setAltQuery(defaultQuery);
    setAltRemoveOriginal(true);
    setAltError(null);
    setAltResult(null);
    void runAlternativeSearch(finding, finding.accountId, defaultQuery, finding.playlistId);
  };

  const closeReplaceModal = useCallback(() => {
    altSearchSeqRef.current += 1;
    stopPreviewAudio();
    setReplaceModalFinding(null);
    setReplacingTrackId(null);
  }, [stopPreviewAudio]);

  const isCrossPlatformTarget =
    Boolean(replaceModalFinding) &&
    Boolean(altTargetAccountId) &&
    altTargetAccountId !== replaceModalFinding?.accountId;

  // Load target account playlists when cross-platform account selected, then search with dedup check
  useEffect(() => {
    if (!replaceModalFinding || !isCrossPlatformTarget || !altTargetAccountId) {
      setAltTargetPlaylists([]);
      setAltTargetPlaylistId('');
      return;
    }
    let active = true;
    setAltLoadingPlaylists(true);
    setAltTargetPlaylistId('');
    api
      .getPlaylists(altTargetAccountId)
      .then((pls) => {
        if (!active) return;
        setAltTargetPlaylists(pls);
        const firstId = pls.length > 0 ? pls[0]!.id : '';
        setAltTargetPlaylistId(firstId);
        void runAlternativeSearch(
          replaceModalFinding,
          altTargetAccountId,
          altQueryRef.current,
          firstId || undefined,
        );
      })
      .catch((err) => {
        if (!active) return;
        setAltTargetPlaylists([]);
        onNotify(
          err instanceof Error
            ? err.message
            : t('common.failedToLoadTarget'),
          true,
        );
        void runAlternativeSearch(
          replaceModalFinding,
          altTargetAccountId,
          altQueryRef.current,
          undefined,
        );
      })
      .finally(() => {
        if (active) setAltLoadingPlaylists(false);
      });
    return () => {
      active = false;
    };
  }, [replaceModalFinding, isCrossPlatformTarget, altTargetAccountId, onNotify, runAlternativeSearch, t]);

  const handleSwitchTargetAccount = (nextAccountId: string) => {
    setAltTargetAccountId(nextAccountId);
    if (!replaceModalFinding) return;
    if (nextAccountId === replaceModalFinding.accountId) {
      void runAlternativeSearch(
        replaceModalFinding,
        nextAccountId,
        altQuery,
        replaceModalFinding.playlistId,
      );
    } else {
      altSearchSeqRef.current += 1;
      setAltResult(null);
      setAltError(null);
      setAltSearching(true);
    }
  };

  const handleSwitchTargetPlaylist = (nextPlaylistId: string) => {
    setAltTargetPlaylistId(nextPlaylistId);
    if (replaceModalFinding) {
      void runAlternativeSearch(
        replaceModalFinding,
        altTargetAccountId,
        altQuery,
        nextPlaylistId || undefined,
      );
    }
  };

  const handleConfirmReplace = async (candidateTrack: CanonicalTrack) => {
    if (!replaceModalFinding) return;
    if (isCrossPlatformTarget && !altTargetPlaylistId) {
      onNotify(
        t('deadTracks.pleaseSelectATarget'),
        true,
      );
      return;
    }
    const chosenPlaylist = isCrossPlatformTarget
      ? altTargetPlaylists.find((p) => p.id === altTargetPlaylistId)
      : undefined;

    stopPreviewAudio();
    setReplacingTrackId(candidateTrack.trackId);
    try {
      const res = await api.replaceDeadTrack(replaceModalFinding.id, {
        targetAccountId: altTargetAccountId || replaceModalFinding.accountId,
        targetPlaylistId: isCrossPlatformTarget ? altTargetPlaylistId : undefined,
        targetPlaylistName: isCrossPlatformTarget ? chosenPlaylist?.name : undefined,
        replacementTrack: candidateTrack,
        removeDeadTrack: isCrossPlatformTarget ? false : altRemoveOriginal,
      });
      await loadAll({ syncForm: false, propagateBadge: true });
      closeReplaceModal();
      const notice = res.warning
        ? t('deadTracks.note', { resMessage: res.message, resWarning: res.warning })
        : res.message;
      onNotify(notice, false);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setReplacingTrackId(null);
    }
  };

  // Select options for accounts & playlists
  const targetedAccountOptions = useMemo<SelectOption[]>(
    () =>
      accounts.map((acc) => ({
        value: acc.id,
        label: `${getPlatformLabel(acc.platform, isEn)} · ${acc.displayName}`,
        icon: <PlatformLogo platform={acc.platform} className="size-3.5" />,
        badge: isPublicOnlyAccount(acc)
          ? t('common.readOnly')
          : acc.healthStatus !== 'ACTIVE'
            ? t('common.error')
            : undefined,
      })),
    [accounts, isEn, t],
  );

  const targetedPlaylistOptions = useMemo<SelectOption[]>(
    () =>
      targetScanPlaylists.map((pl) => ({
        value: pl.id,
        label: pl.name,
        badge:
          pl.trackCount !== undefined
            ? t('common.tracks', { plTrackCount: pl.trackCount })
            : undefined,
      })),
    [targetScanPlaylists, t],
  );

  const modalAccountOptions = useMemo<SelectOption[]>(() => {
    if (!replaceModalFinding) return [];
    const ownAcc = accounts.find((a) => a.id === replaceModalFinding.accountId);
    const ownLabel = `${getPlatformLabel(replaceModalFinding.platform, isEn)} ${ownAcc?.displayName ?? replaceModalFinding.accountName}`;
    const list: SelectOption[] = [
      {
        value: replaceModalFinding.accountId,
        label: t('deadTracks.currentAccountInPlace', { ownLabel }),
        icon: <PlatformLogo platform={replaceModalFinding.platform} className="size-3.5" />,
      },
    ];
    for (const acc of accounts) {
      if (acc.id === replaceModalFinding.accountId) continue;
      if (isPublicOnlyAccount(acc)) continue;
      const accLabel = `${getPlatformLabel(acc.platform, isEn)} ${acc.displayName}`;
      list.push({
        value: acc.id,
        label: t('deadTracks.crossPlatformRescue', { accLabel }),
        icon: <PlatformLogo platform={acc.platform} className="size-3.5" />,
      });
    }
    return list;
  }, [accounts, replaceModalFinding, isEn, t]);

  const modalTargetPlaylistOptions = useMemo<SelectOption[]>(
    () =>
      altTargetPlaylists.map((pl) => ({
        value: pl.id,
        label: pl.name,
        badge:
          pl.trackCount !== undefined
            ? t('common.tracks', { plTrackCount: pl.trackCount })
            : undefined,
      })),
    [altTargetPlaylists, t],
  );

  const scheduleHeaderPill = useMemo(() => {
    if (loading && !status) {
      return <Pill tone="neutral">{t('common.loading')}</Pill>;
    }
    if (status?.settings.enabled) {
      return (
        <Pill tone="success">
          <CalendarClock className="size-3" />
          {status.nextRunAt
            ? t('common.enabledNext', { statusNextRunAt: formatShortDateTime(status.nextRunAt) })
            : t('common.enabled')}
        </Pill>
      );
    }
    return <Pill tone="neutral">{t('common.disabled')}</Pill>;
  }, [loading, status, t]);

  const renderScanStatusPill = (scanStatus: DeadTrackScanRecord['status']) => {
    if (scanStatus === 'SUCCESS') return <Pill tone="success">{t('common.success')}</Pill>;
    if (scanStatus === 'PARTIAL') return <Pill tone="warning">{t('deadTracks.partial')}</Pill>;
    return <Pill tone="error">{t('common.failed')}</Pill>;
  };

  const hasNeverScanned = !loading && !status?.lastScan && findings.length === 0;
  const isScanning = scanningAll || Boolean(status?.running);

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('deadTracks.deadGrayedOutTrack')}
        description={t('deadTracks.periodicallyScanPlaylistsFor')}
        actions={
          <>
            <Button
              variant="secondary"
              size="md"
              disabled={accounts.length === 0 || isScanning}
              onClick={openTargetScanModal}
            >
              <FolderSearch className="size-4" />
              {t('deadTracks.scanSinglePlaylist')}
            </Button>
            <Button
              variant="primary"
              size="md"
              loading={isScanning}
              disabled={accounts.length === 0}
              onClick={handleRunScanNow}
            >
              {!isScanning && <Radar className="size-4" />}
              {isScanning ? t('deadTracks.scanning') : t('deadTracks.scanNow')}
            </Button>
          </>
        }
      />

      {loadError && (
        <AlertBanner
          tone="error"
          title={t('deadTracks.failedToLoadDead')}
          description={loadError}
          action={
            <Button
              variant="secondary"
              size="xs"
              onClick={() => void loadAll({ syncForm: false }).catch(() => {})}
            >
              {t('common.retry')}
            </Button>
          }
        />
      )}

      {/* 4 Summary Stat Cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 sm:gap-4">
        <StatCard
          label={t('deadTracks.openIssues')}
          value={
            <span
              className={cn(
                summary.open > 0
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-slate-900 dark:text-zinc-100',
              )}
            >
              {summary.open}
            </span>
          }
          meta={
            summary.open > 0
              ? t('deadTracks.findPlayableReplacementsSoon')
              : status?.lastScan
                ? t('deadTracks.lastScan', { lastScanFinishedAt: formatShortDateTime(status.lastScan.finishedAt) })
                : t('deadTracks.neverScanned')
          }
          icon={
            <AlertTriangle
              className={cn(
                'size-4',
                summary.open > 0
                  ? 'text-amber-600 dark:text-amber-400'
                  : 'text-slate-500 dark:text-zinc-400',
              )}
            />
          }
          className={cn(
            summary.open > 0 &&
              'border-amber-200/90 dark:border-amber-900/70 bg-amber-50/30 dark:bg-amber-950/15',
          )}
          onClick={() => {
            setActiveTab('findings');
            setStatusFilter('OPEN');
          }}
        />

        <StatCard
          label={t('deadTracks.replaced')}
          value={
            <span className="text-emerald-600 dark:text-emerald-400">{summary.replaced}</span>
          }
          meta={t('deadTracks.inPlaceOrCross')}
          icon={<CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" />}
          onClick={() => {
            setActiveTab('findings');
            setStatusFilter('REPLACED');
          }}
        />

        <StatCard
          label={t('deadTracks.autoRecovered')}
          value={<span className="text-blue-600 dark:text-blue-400">{summary.recovered}</span>}
          meta={t('deadTracks.rightsRestoredDuringScan')}
          icon={<Sparkles className="size-4 text-blue-600 dark:text-blue-400" />}
          onClick={() => {
            setActiveTab('findings');
            setStatusFilter('RECOVERED');
          }}
        />

        <StatCard
          label={t('deadTracks.ignored2')}
          value={summary.ignored}
          meta={t('deadTracks.skippedInFutureAlerts')}
          icon={<EyeOff className="size-4 text-slate-500 dark:text-zinc-400" />}
          onClick={() => {
            setActiveTab('findings');
            setStatusFilter('IGNORED');
          }}
        />
      </div>

      {/* 2 Clean Top Tabs (matching SettingsPage tab bar style) */}
      <div>
        <div
          role="tablist"
          aria-label={t('deadTracks.deadTrackMonitorViews')}
          className="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl bg-slate-100/90 dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 w-full sm:w-auto"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'findings'}
            onClick={() => setActiveTab('findings')}
            className={cn(
              'flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-lg text-[13px] font-medium transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
              activeTab === 'findings'
                ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs ring-1 ring-slate-200/80 dark:ring-zinc-700'
                : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200 hover:bg-white/60 dark:hover:bg-zinc-800/50',
            )}
          >
            <ShieldAlert
              className={cn(
                'size-4 shrink-0',
                activeTab === 'findings'
                  ? 'text-blue-600 dark:text-blue-400'
                  : 'text-slate-400 dark:text-zinc-500',
              )}
            />
            <span>{t('deadTracks.deadTracks')}</span>
            <span
              className={cn(
                'text-[10.5px] font-mono px-1.5 py-0.5 rounded-full leading-none',
                summary.open > 0
                  ? 'bg-amber-100 text-amber-700 dark:bg-amber-950/70 dark:text-amber-300'
                  : 'bg-slate-200/80 text-slate-600 dark:bg-zinc-700 dark:text-zinc-300',
              )}
            >
              {summary.open > 0 ? summary.open : summary.total}
            </span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'polish'}
            onClick={() => setActiveTab('polish')}
            className={cn(
              'flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-lg text-[13px] font-medium transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
              activeTab === 'polish'
                ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs ring-1 ring-slate-200/80 dark:ring-zinc-700'
                : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200 hover:bg-white/60 dark:hover:bg-zinc-800/50',
            )}
          >
            <ArrowUpDown
              className={cn(
                'size-4 shrink-0',
                activeTab === 'polish'
                  ? 'text-blue-600 dark:text-blue-400'
                  : 'text-slate-400 dark:text-zinc-500',
              )}
            />
            <span>{t('playlistPolish.tabPolish')}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'upgrade'}
            onClick={() => setActiveTab('upgrade')}
            className={cn(
              'flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-lg text-[13px] font-medium transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
              activeTab === 'upgrade'
                ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs ring-1 ring-slate-200/80 dark:ring-zinc-700'
                : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200 hover:bg-white/60 dark:hover:bg-zinc-800/50',
            )}
          >
            <Sparkles
              className={cn(
                'size-4 shrink-0',
                activeTab === 'upgrade'
                  ? 'text-blue-600 dark:text-blue-400'
                  : 'text-slate-400 dark:text-zinc-500',
              )}
            />
            <span>{t('playlistPolish.tabUpgrade')}</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'schedule'}
            onClick={() => setActiveTab('schedule')}
            className={cn(
              'flex-1 sm:flex-none inline-flex items-center justify-center gap-2 px-3.5 py-2 rounded-lg text-[13px] font-medium transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
              activeTab === 'schedule'
                ? 'bg-white dark:bg-zinc-800 text-slate-900 dark:text-zinc-100 shadow-xs ring-1 ring-slate-200/80 dark:ring-zinc-700'
                : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-zinc-200 hover:bg-white/60 dark:hover:bg-zinc-800/50',
            )}
          >
            <Clock
              className={cn(
                'size-4 shrink-0',
                activeTab === 'schedule'
                  ? 'text-blue-600 dark:text-blue-400'
                  : 'text-slate-400 dark:text-zinc-500',
              )}
            />
            <span>{t('deadTracks.scheduleHistory')}</span>
            {status?.settings.enabled && (
              <span
                className="size-1.5 rounded-full bg-emerald-500 dark:bg-emerald-400 shrink-0"
                aria-hidden="true"
              />
            )}
          </button>
        </div>
      </div>

      {/* Tab: Playlist Polish & Version Upgrade */}
      {activeTab === 'polish' && (
        <PlaylistPolishPanel mode="polish" accounts={accounts} onNotify={onNotify} />
      )}
      {activeTab === 'upgrade' && (
        <PlaylistPolishPanel mode="upgrade" accounts={accounts} onNotify={onNotify} />
      )}

      {/* Tab 1: Abnormal Tracks Findings List */}
      {activeTab === 'findings' && (
        <div className="space-y-4">
          {/* Filter Bar Card */}
          <Card className="p-4 sm:px-5 space-y-3.5">
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              {/* Status Filter Pills */}
              <div className="flex items-center gap-1.5 flex-wrap">
                {STATUS_FILTERS.map((sf) => {
                  const active = statusFilter === sf.value;
                  const count = statusCounts[sf.value];
                  return (
                    <button
                      key={sf.value}
                      type="button"
                      onClick={() => setStatusFilter(sf.value)}
                      className={cn(
                        'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
                        active
                          ? 'bg-slate-900 text-white dark:bg-zinc-100 dark:text-zinc-900'
                          : 'bg-slate-100 text-slate-600 hover:bg-slate-200/80 dark:bg-zinc-800 dark:text-zinc-300 dark:hover:bg-zinc-700',
                      )}
                    >
                      <span>{t(sf.key)}</span>
                      <span
                        className={cn(
                          'text-[10.5px] font-mono leading-none',
                          active
                            ? 'text-slate-300 dark:text-zinc-600'
                            : 'text-slate-400 dark:text-zinc-500',
                        )}
                      >
                        {count}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Search Input */}
              <div className="relative w-full lg:w-72 shrink-0">
                <Search className="size-3.5 text-slate-400 dark:text-zinc-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <Input
                  size="sm"
                  value={searchText}
                  onChange={(e) => setSearchText(e.target.value)}
                  placeholder={t('deadTracks.searchTitleArtistAlbum')}
                  className="pl-8"
                />
              </div>
            </div>

            {/* Platform Filter Pills */}
            <div className="flex items-center gap-1.5 flex-wrap pt-2.5 border-t border-slate-200/70 dark:border-zinc-800">
              <button
                type="button"
                onClick={() => setPlatformFilter('ALL')}
                className={cn(
                  'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium border cursor-pointer transition-colors',
                  platformFilter === 'ALL'
                    ? 'border-blue-500 dark:border-blue-400 bg-blue-50/70 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                    : 'border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-400 hover:border-slate-300 dark:hover:border-zinc-700',
                )}
              >
                {t('common.allPlatforms')}
              </button>
              {ALL_PLATFORMS.map((p) => {
                const active = platformFilter === p;
                const openCount = summary.byPlatform?.[p] ?? 0;
                return (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setPlatformFilter(p)}
                    className={cn(
                      'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium border cursor-pointer transition-colors',
                      active
                        ? 'border-blue-500 dark:border-blue-400 bg-blue-50/70 dark:bg-blue-950/40 text-blue-700 dark:text-blue-300'
                        : 'border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-400 hover:border-slate-300 dark:hover:border-zinc-700',
                    )}
                  >
                    <PlatformLogo platform={p} className="size-3.5" />
                    <span>{getPlatformLabel(p, isEn)}</span>
                    {openCount > 0 && (
                      <span className="text-[10.5px] font-mono px-1 rounded bg-amber-100 text-amber-700 dark:bg-amber-950/70 dark:text-amber-300 leading-tight">
                        {openCount}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            {/* Batch Actions Bar */}
            {filteredFindings.length > 0 && (
              <div className="pt-2.5 border-t border-slate-200/70 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-3 flex-wrap">
                  <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-zinc-300 cursor-pointer select-none">
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      checked={allFilteredSelected}
                      onChange={toggleSelectAllFiltered}
                      disabled={batchBusy}
                      className="rounded border-slate-300 dark:border-zinc-600 text-blue-600 focus:ring-blue-500 cursor-pointer"
                    />
                    <span>
                      {t('deadTracks.selectAllInList', { filteredFindingsLength: filteredFindings.length })}
                    </span>
                  </label>
                  {selectedInFiltered.length > 0 && (
                    <button
                      type="button"
                      disabled={batchBusy}
                      onClick={() => setSelectedIds([])}
                      className="text-xs text-slate-400 dark:text-zinc-500 hover:text-slate-700 dark:hover:text-zinc-300 cursor-pointer"
                    >
                      {t('common.clearSelection')}
                    </button>
                  )}
                </div>

                {selectedInFiltered.length > 0 && (
                  <div className="flex items-center gap-2 flex-wrap">
                    <Pill tone="info" mono>
                      {t('common.selected', { selectedInFilteredLength: selectedInFiltered.length })}
                    </Pill>
                    {selectedOpenIds.length > 0 && (
                      <Button
                        variant="danger-soft"
                        size="xs"
                        loading={batchBusy}
                        onClick={() => void handleBatchStatus(selectedOpenIds, 'IGNORED')}
                      >
                        {!batchBusy && <EyeOff className="size-3.5" />}
                        {t('deadTracks.ignoreSelected', { selectedOpenIdsLength: selectedOpenIds.length })}
                      </Button>
                    )}
                    {selectedIgnoredIds.length > 0 && (
                      <Button
                        variant="secondary"
                        size="xs"
                        loading={batchBusy}
                        onClick={() => void handleBatchStatus(selectedIgnoredIds, 'OPEN')}
                      >
                        {!batchBusy && <RotateCcw className="size-3.5" />}
                        {t('deadTracks.reopenSelected', { selectedIgnoredIdsLength: selectedIgnoredIds.length })}
                      </Button>
                    )}
                  </div>
                )}
              </div>
            )}
          </Card>

          {/* Findings Content */}
          {loading ? (
            <Card padded className="flex items-center justify-center py-12">
              <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-zinc-400">
                <Loader2 className="size-4 animate-spin text-blue-600 dark:text-blue-400" />
                <span>{t('deadTracks.loadingDeadTracks')}</span>
              </div>
            </Card>
          ) : hasNeverScanned ? (
            <EmptyState
              icon={<Radar className="size-5 text-blue-600 dark:text-blue-400" />}
              title={t('deadTracks.noLibraryScansYet')}
              description={t('deadTracks.scanYourPlaylistsTo')}
              action={
                <Button
                  variant="primary"
                  size="md"
                  loading={isScanning}
                  disabled={accounts.length === 0}
                  onClick={handleRunScanNow}
                >
                  {!isScanning && <Radar className="size-4" />}
                  {t('deadTracks.runFirstScan')}
                </Button>
              }
            />
          ) : filteredFindings.length === 0 ? (
            <EmptyState
              compact={findings.length > 0}
              icon={
                findings.length === 0 ? (
                  <CheckCircle2 className="size-5 text-emerald-600 dark:text-emerald-400" />
                ) : (
                  <Search className="size-5" />
                )
              }
              title={
                findings.length === 0
                  ? t('deadTracks.libraryIsHealthyNo')
                  : statusFilter === 'OPEN' && platformFilter === 'ALL' && !queryLower
                    ? t('deadTracks.noOpenDeadTracks')
                    : t('deadTracks.noDeadTracksMatch')
              }
              description={
                findings.length === 0
                  ? t('deadTracks.allTracksInScanned')
                  : t('deadTracks.switchStatusOrPlatform')
              }
              action={
                findings.length > 0 ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setStatusFilter('ALL');
                      setPlatformFilter('ALL');
                      setSearchText('');
                    }}
                  >
                    {t('deadTracks.viewAllRecords')}
                  </Button>
                ) : (
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={isScanning}
                    disabled={accounts.length === 0}
                    onClick={handleRunScanNow}
                  >
                    {!isScanning && <RefreshCw className="size-3.5" />}
                    {t('deadTracks.scanAgain')}
                  </Button>
                )
              }
            />
          ) : (
            <Card divided>
              {filteredFindings.map((finding) => {
                const reasonEntry = REASON_META[finding.reason];
                const reasonMeta = reasonEntry
                  ? { label: t(reasonEntry.key), tone: reasonEntry.tone }
                  : { label: finding.reason, tone: 'warning' as SemanticTone };
                const statusEntry = STATUS_META[finding.status];
                const statusMeta = statusEntry
                  ? { label: t(statusEntry.key), tone: statusEntry.tone }
                  : { label: finding.status, tone: 'neutral' as SemanticTone };
                const isSelected = selectedSet.has(finding.id);
                const isBusy = busyFindingId === finding.id || batchBusy;

                return (
                  <div
                    key={finding.id}
                    className={cn(
                      'p-4 sm:px-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 transition-colors',
                      isSelected
                        ? 'bg-blue-50/40 dark:bg-blue-950/20'
                        : 'hover:bg-slate-50/70 dark:hover:bg-zinc-800/30',
                    )}
                  >
                    {/* Left: Checkbox + Cover + Track Metadata */}
                    <div className="flex items-start gap-3 min-w-0 flex-1">
                      <input
                        type="checkbox"
                        checked={isSelected}
                        disabled={batchBusy}
                        onChange={() => toggleSelectOne(finding.id)}
                        aria-label={t('common.select', { trackTitle: finding.track.title })}
                        className="mt-1.5 rounded border-slate-300 dark:border-zinc-600 text-blue-600 focus:ring-blue-500 cursor-pointer shrink-0"
                      />

                      <TrackCover
                        coverUrl={finding.track.coverUrl}
                        title={finding.track.title}
                      />

                      <div className="min-w-0 flex-1 space-y-1.5">
                        {/* Title & Reason & Status */}
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-medium text-slate-900 dark:text-zinc-100 break-words">
                            {finding.track.title}
                          </span>
                          <Pill tone={reasonMeta.tone}>{reasonMeta.label}</Pill>
                          <Pill tone={statusMeta.tone}>{statusMeta.label}</Pill>
                          {finding.track.durationMs ? (
                            <span className="text-[11.5px] font-mono text-slate-400 dark:text-zinc-500">
                              {formatDuration(finding.track.durationMs)}
                            </span>
                          ) : null}
                          <TrackOpenLinks track={finding.track} compact />
                        </div>

                        {/* Artists & Album */}
                        <div className="text-xs text-slate-600 dark:text-zinc-300 truncate">
                          {finding.track.artists.join(' / ') || t('common.unknownArtist')}
                          {finding.track.album ? (
                            <span className="text-slate-400 dark:text-zinc-500">
                              {' '}
                              · {finding.track.album}
                            </span>
                          ) : null}
                        </div>

                        {/* Platform + Playlist + Detection time */}
                        <div className="flex items-center gap-2 flex-wrap text-xs text-slate-500 dark:text-zinc-400">
                          <PlatformBadge platform={finding.platform} />
                          <span className="inline-flex items-center gap-1 min-w-0 truncate max-w-[260px]">
                            <ListMusic className="size-3 shrink-0 text-slate-400 dark:text-zinc-500" />
                            <span className="truncate font-medium text-slate-700 dark:text-zinc-300">
                              {finding.playlistName}
                            </span>
                          </span>
                          <span className="text-slate-300 dark:text-zinc-700">·</span>
                          <span className="truncate max-w-[160px]">{finding.accountName}</span>
                          <span className="text-slate-300 dark:text-zinc-700">·</span>
                          <span className="font-mono text-[11.5px] text-slate-400 dark:text-zinc-500">
                            {t('deadTracks.detected', { findingLastDetectedAt: formatShortDateTime(finding.lastDetectedAt) })}
                          </span>
                        </div>

                        {finding.detail && (
                          <p className="text-[11.5px] text-slate-400 dark:text-zinc-500 leading-relaxed">
                            {t('deadTracks.details')}
                            {localizeDeadDetail(finding.detail, isEn)}
                          </p>
                        )}

                        {/* Replacement Summary */}
                        {finding.status === 'REPLACED' && finding.replacementTrack && (
                          <div className="mt-2 inline-flex items-center gap-2 flex-wrap rounded-lg bg-emerald-50/70 dark:bg-emerald-950/30 border border-emerald-200/70 dark:border-emerald-900/60 px-2.5 py-1.5 text-xs">
                            <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
                            <span className="font-medium text-emerald-800 dark:text-emerald-300">
                              {t('deadTracks.replacedWith')}
                            </span>
                            <span className="text-slate-800 dark:text-zinc-100 font-medium">
                              {finding.replacementTrack.title}
                            </span>
                            <span className="text-slate-500 dark:text-zinc-400">
                              ({finding.replacementTrack.artists.join(' / ')})
                            </span>
                            <ArrowRight className="size-3 text-slate-400 shrink-0" />
                            <PlatformBadge platform={finding.replacementTrack.platform} />
                            {finding.replacementPlaylistName && (
                              <span className="text-slate-600 dark:text-zinc-300">
                                {finding.replacementPlaylistName}
                              </span>
                            )}
                            {finding.resolvedAt && (
                              <span className="font-mono text-[11px] text-slate-400 dark:text-zinc-500">
                                · {formatShortDateTime(finding.resolvedAt)}
                              </span>
                            )}
                          </div>
                        )}
                      </div>
                    </div>

                    {/* Right: Actions */}
                    <div className="flex items-center gap-2 shrink-0 pl-7 lg:pl-0 flex-wrap">
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => openReplaceModal(finding)}
                        className="inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg text-xs font-medium bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200/80 dark:border-blue-800/70 hover:bg-blue-100 dark:hover:bg-blue-950 transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40 whitespace-nowrap"
                      >
                        <Search className="size-3.5" />
                        {t('deadTracks.findAlternatives')}
                      </button>

                      {finding.status === 'OPEN' && (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void handleToggleStatus(finding, 'IGNORED')}
                        >
                          <EyeOff className="size-3.5" />
                          {t('deadTracks.ignore')}
                        </Button>
                      )}

                      {finding.status === 'IGNORED' && (
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={isBusy}
                          onClick={() => void handleToggleStatus(finding, 'OPEN')}
                        >
                          <RotateCcw className="size-3.5" />
                          {t('deadTracks.reopen')}
                        </Button>
                      )}

                      <Button
                        variant="ghost"
                        size="sm"
                        iconOnly
                        disabled={isBusy}
                        onClick={() => void handleDeleteFinding(finding)}
                        title={t('deadTracks.deleteRecord')}
                        aria-label={t('deadTracks.deleteRecord')}
                        className="text-slate-400 dark:text-zinc-500 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40"
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </Card>
          )}
        </div>
      )}

      {/* Tab 2: Schedule Settings & Scan History */}
      {activeTab === 'schedule' && (
        <div className="max-w-3xl space-y-6">
          {/* Scheduled Scan Settings Card */}
          <Card>
            <CardHeader
              title={t('deadTracks.scheduledScanSettings')}
              description={t('deadTracks.automaticallyCheckTrackAvailability')}
              action={scheduleHeaderPill}
            />
            <form onSubmit={handleSaveSettings}>
              <CardBody className="space-y-6">
                {/* Toggles */}
                <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/50 p-4 space-y-4">
                  <ToggleRow
                    checked={settingsForm.enabled}
                    onChange={(enabled) => updateSettings({ enabled })}
                    label={t('deadTracks.enableScheduledScans')}
                    description={t('deadTracks.automaticallyCheckPlaylistsIn')}
                  />

                  <div className="pt-3 border-t border-slate-200/80 dark:border-zinc-800">
                    <ToggleRow
                      checked={settingsForm.notifyOnNewDeadTracks}
                      onChange={(notifyOnNewDeadTracks) =>
                        updateSettings({ notifyOnNewDeadTracks })
                      }
                      label={t('deadTracks.notifyOnNewDead')}
                      description={t('deadTracks.usesEnabledChannelsIn')}
                    />
                  </div>
                </div>

                {/* Scheduled Audit Modules */}
                <section className="space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-slate-700 dark:text-zinc-300">
                    <ShieldAlert className="size-3.5 text-blue-600 dark:text-blue-400" />
                    {t('deadTracks.auditModulesTitle')}
                  </div>
                  <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-4 space-y-3.5">
                    <ToggleRow
                      checked={settingsForm.enableDeadTrackScan !== false}
                      onChange={(enableDeadTrackScan) =>
                        updateSettings({ enableDeadTrackScan })
                      }
                      label={t('deadTracks.moduleDeadTrackLabel')}
                      description={t('deadTracks.moduleDeadTrackDesc')}
                    />
                    <div className="pt-3 border-t border-slate-100 dark:border-zinc-800">
                      <ToggleRow
                        checked={Boolean(settingsForm.enableDuplicateScan)}
                        onChange={(enableDuplicateScan) =>
                          updateSettings({ enableDuplicateScan })
                        }
                        label={t('deadTracks.moduleDuplicateLabel')}
                        description={t('deadTracks.moduleDuplicateDesc')}
                      />
                    </div>
                    <div className="pt-3 border-t border-slate-100 dark:border-zinc-800">
                      <ToggleRow
                        checked={Boolean(settingsForm.enableVersionUpgradeScan)}
                        onChange={(enableVersionUpgradeScan) =>
                          updateSettings({ enableVersionUpgradeScan })
                        }
                        label={t('deadTracks.moduleUpgradeLabel')}
                        description={t('deadTracks.moduleUpgradeDesc')}
                      />
                    </div>
                  </div>
                </section>

                {/* Frequency Selector Cards */}
                <section className="space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-slate-700 dark:text-zinc-300">
                    <CalendarClock className="size-3.5 text-blue-600 dark:text-blue-400" />
                    {t('deadTracks.frequencyExecutionTime')}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {(
                      [
                        {
                          value: 'daily' as const,
                          title: t('deadTracks.daily'),
                          desc: t('deadTracks.runOnceEveryDay'),
                          icon: CalendarClock,
                        },
                        {
                          value: 'weekly' as const,
                          title: t('deadTracks.weekly'),
                          desc: t('deadTracks.runOnceAWeek'),
                          icon: CalendarDays,
                        },
                      ] as const
                    ).map((opt) => {
                      const Icon = opt.icon;
                      const active = settingsForm.frequency === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => updateSettings({ frequency: opt.value })}
                          className={cn(
                            'p-3.5 rounded-xl border text-left flex flex-col gap-2 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
                            active
                              ? 'border-blue-500 dark:border-blue-400 bg-blue-50/50 dark:bg-blue-950/30 ring-1 ring-blue-500/25'
                              : 'border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:border-slate-300 dark:hover:border-zinc-700',
                          )}
                        >
                          <div className="flex items-center justify-between gap-2 w-full">
                            <span className="inline-flex items-center gap-2 text-xs font-medium text-slate-900 dark:text-zinc-100">
                              <span
                                className={cn(
                                  'size-7 rounded-lg inline-grid place-items-center shrink-0',
                                  active
                                    ? 'bg-blue-100 dark:bg-blue-950/70 text-blue-600 dark:text-blue-400'
                                    : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400',
                                )}
                              >
                                <Icon className="size-3.5" />
                              </span>
                              {opt.title}
                            </span>
                            <span
                              className={cn(
                                'size-4 rounded-full border inline-grid place-items-center shrink-0',
                                active
                                  ? 'border-blue-600 dark:border-blue-500 bg-blue-600 dark:bg-blue-500 text-white'
                                  : 'border-slate-300 dark:border-zinc-600 bg-white dark:bg-zinc-900',
                              )}
                              aria-hidden="true"
                            >
                              {active && <Check className="size-2.5" />}
                            </span>
                          </div>
                          <p className="text-[11.5px] leading-relaxed text-slate-500 dark:text-zinc-400">
                            {opt.desc}
                          </p>
                        </button>
                      );
                    })}
                  </div>

                  <div
                    className={cn(
                      'grid grid-cols-1 gap-3 pt-1',
                      settingsForm.frequency === 'weekly' ? 'sm:grid-cols-3' : 'sm:grid-cols-2',
                    )}
                  >
                    {settingsForm.frequency === 'weekly' && (
                      <FormField label={t('common.dayOfWeek')} htmlFor="deadtrack-dow">
                        <Select
                          id="deadtrack-dow"
                          value={String(settingsForm.dayOfWeek)}
                          options={dayOfWeekOptions}
                          onValueChange={(val) => updateSettings({ dayOfWeek: Number(val) })}
                        />
                      </FormField>
                    )}

                    <FormField label={t('common.hour')} htmlFor="deadtrack-hour">
                      <Select
                        id="deadtrack-hour"
                        mono
                        value={hour}
                        options={hourOptions}
                        onValueChange={(nextHour) =>
                          updateSettings({ timeOfDay: `${nextHour}:${minute}` })
                        }
                      />
                    </FormField>

                    <FormField label={t('common.minute')} htmlFor="deadtrack-minute">
                      <Select
                        id="deadtrack-minute"
                        mono
                        value={minute}
                        options={minuteOptions}
                        onValueChange={(nextMin) =>
                          updateSettings({ timeOfDay: `${hour}:${nextMin}` })
                        }
                      />
                    </FormField>
                  </div>
                </section>

                {/* Scan Scope Selector Cards */}
                <section className="space-y-3">
                  <div className="flex items-center gap-2 text-xs font-semibold tracking-wide text-slate-700 dark:text-zinc-300">
                    <Layers className="size-3.5 text-blue-600 dark:text-blue-400" />
                    {t('deadTracks.defaultScanScope')}
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    {(
                      [
                        {
                          value: 'RULE_PLAYLISTS' as DeadTrackScanScope,
                          title: t('deadTracks.syncRulePlaylistsOnly'),
                          desc: t('deadTracks.deduplicatesAllSourceAnd'),
                        },
                        {
                          value: 'ALL_PLAYLISTS' as DeadTrackScanScope,
                          title: t('deadTracks.allPlaylistsAcrossConnected'),
                          desc: t('deadTracks.fetchesEveryPlaylistFrom'),
                        },
                      ] as const
                    ).map((opt) => {
                      const active = settingsForm.scanScope === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          aria-pressed={active}
                          onClick={() => updateSettings({ scanScope: opt.value })}
                          className={cn(
                            'p-3.5 rounded-xl border text-left flex flex-col gap-2 cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40',
                            active
                              ? 'border-blue-500 dark:border-blue-400 bg-blue-50/50 dark:bg-blue-950/30 ring-1 ring-blue-500/25'
                              : 'border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:border-slate-300 dark:hover:border-zinc-700',
                          )}
                        >
                          <div className="flex items-center justify-between gap-2 w-full">
                            <span className="text-xs font-medium text-slate-900 dark:text-zinc-100 leading-snug">
                              {opt.title}
                            </span>
                            <span
                              className={cn(
                                'size-4 rounded-full border inline-grid place-items-center shrink-0',
                                active
                                  ? 'border-blue-600 dark:border-blue-500 bg-blue-600 dark:bg-blue-500 text-white'
                                  : 'border-slate-300 dark:border-zinc-600 bg-white dark:bg-zinc-900',
                              )}
                              aria-hidden="true"
                            >
                              {active && <Check className="size-2.5" />}
                            </span>
                          </div>
                          <p className="text-[11.5px] leading-relaxed text-slate-500 dark:text-zinc-400">
                            {opt.desc}
                          </p>
                        </button>
                      );
                    })}
                  </div>
                </section>
              </CardBody>

              <CardFooter className="justify-between flex-wrap">
                <span className="text-xs text-slate-400 dark:text-zinc-500">
                  {settingsDirty
                    ? t('deadTracks.unsavedChanges')
                    : t('deadTracks.settingsSyncedWithBackground')}
                </span>
                <Button type="submit" variant="primary" size="md" loading={savingSettings}>
                  {savingSettings
                    ? t('common.saving')
                    : t('deadTracks.saveScanSettings')}
                </Button>
              </CardFooter>
            </form>
          </Card>

          {/* Recent Scan History Card */}
          <Card>
            <CardHeader
              title={t('deadTracks.recentScanHistory')}
              description={t('deadTracks.keepsSummaryStatsFor')}
              icon={<History className="size-4" />}
              action={
                status?.history?.length ? (
                  <Pill tone="neutral" mono>
                    {t('deadTracks.runs', { historyLength: status.history.length })}
                  </Pill>
                ) : undefined
              }
            />
            {!status?.history || status.history.length === 0 ? (
              <CardBody>
                <div className="py-8 text-center text-xs text-slate-400 dark:text-zinc-500">
                  {t('deadTracks.noScanHistoryYet')}
                </div>
              </CardBody>
            ) : (
              <div className="divide-y divide-slate-200 dark:divide-zinc-800">
                {status.history.map((rec) => (
                  <div
                    key={rec.id}
                    className="px-4 py-3.5 sm:px-5 space-y-2 hover:bg-slate-50/70 dark:hover:bg-zinc-800/30"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-mono font-medium text-slate-800 dark:text-zinc-200">
                          {formatShortDateTime(rec.startedAt)}
                        </span>
                        <Pill tone={rec.trigger === 'SCHEDULED' ? 'info' : 'neutral'}>
                          {rec.trigger === 'SCHEDULED'
                            ? t('common.scheduled')
                            : t('common.manual')}
                        </Pill>
                        {renderScanStatusPill(rec.status)}
                        <span className="text-[11.5px] font-mono text-slate-400 dark:text-zinc-500">
                          {t('deadTracks.duration', { finishedAtIsEn: formatDurationMs(rec.startedAt, rec.finishedAt, t) })}
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5 flex-wrap">
                        <Pill tone="neutral" mono>
                          {t('deadTracks.playlistsTracks', { recPlaylistsScanned: rec.playlistsScanned, recTracksScanned: rec.tracksScanned })}
                        </Pill>
                        <Pill tone={rec.deadFoundCount > 0 ? 'warning' : 'neutral'} mono>
                          {t('deadTracks.dead', { recDeadFoundCount: rec.deadFoundCount })}
                        </Pill>
                        {rec.newDeadCount > 0 && (
                          <Pill tone="error" mono>
                            {t('deadTracks.new2', { recNewDeadCount: rec.newDeadCount })}
                          </Pill>
                        )}
                        {rec.recoveredCount > 0 && (
                          <Pill tone="info" mono>
                            {t('deadTracks.recovered2', { recRecoveredCount: rec.recoveredCount })}
                          </Pill>
                        )}
                        {(rec.duplicateTracksFound ?? 0) > 0 && (
                          <Pill tone="warning" mono>
                            {t('deadTracks.historyDupes', { count: rec.duplicateTracksFound ?? 0 })}
                          </Pill>
                        )}
                        {(rec.upgradeFindingsCount ?? 0) > 0 && (
                          <Pill tone="success" mono>
                            {t('deadTracks.historyUpgrades', { count: rec.upgradeFindingsCount ?? 0 })}
                          </Pill>
                        )}
                      </div>
                    </div>

                    {rec.errorMessage && (
                      <div className="rounded-lg bg-rose-50/70 dark:bg-rose-950/30 border border-rose-200/70 dark:border-rose-900/60 px-3 py-2 text-xs text-rose-700 dark:text-rose-300 leading-relaxed break-words">
                        {localizeAlertMessage(rec.errorMessage, isEn)}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </Card>
        </div>
      )}

      {/* Targeted Playlist Scan Modal */}
      <Modal
        open={targetScanOpen}
        onClose={() => {
          if (!targetScanRunning) setTargetScanOpen(false);
        }}
        title={t('deadTracks.scanSinglePlaylist2')}
        description={t('deadTracks.selectAnyConnectedAccount')}
        size="sm"
        footer={
          <>
            <Button
              variant="secondary"
              size="sm"
              disabled={targetScanRunning}
              onClick={() => setTargetScanOpen(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={targetScanRunning}
              disabled={!targetScanAccountId || !targetScanPlaylistId.trim() || targetScanLoadingPl}
              onClick={() => void handleRunTargetedScan()}
            >
              {!targetScanRunning && <Radar className="size-3.5" />}
              {targetScanRunning ? t('deadTracks.scanning2') : t('deadTracks.startScan')}
            </Button>
          </>
        }
      >
        <div className="space-y-4">
          <FormField label={t('deadTracks.selectAccount')} htmlFor="target-scan-account">
            <Select
              id="target-scan-account"
              value={targetScanAccountId}
              options={targetedAccountOptions}
              placeholder={t('deadTracks.selectAConnectedAccount')}
              onValueChange={setTargetScanAccountId}
              disabled={targetScanRunning}
            />
          </FormField>

          {isTargetScanPublicOnly ? (
            <FormField
              label={t('common.publicPlaylistIdOr')}
              htmlFor="target-scan-playlist-input"
              help={t('deadTracks.readOnlyAccountsCannot')}
            >
              <Input
                id="target-scan-playlist-input"
                mono
                value={targetScanPlaylistId}
                onChange={(e) => setTargetScanPlaylistId(e.target.value)}
                placeholder={t('common.pastePublicPlaylistId')}
                disabled={targetScanRunning}
              />
            </FormField>
          ) : (
            <FormField
              label={t('deadTracks.selectPlaylist')}
              htmlFor="target-scan-playlist"
              help={
                targetScanLoadingPl
                  ? t('deadTracks.loadingPlaylistsForThis')
                  : targetScanAccountId && targetScanPlaylists.length === 0
                    ? t('deadTracks.noReadablePlaylistsFound')
                    : undefined
              }
            >
              <Select
                id="target-scan-playlist"
                value={targetScanPlaylistId}
                options={targetedPlaylistOptions}
                placeholder={
                  targetScanLoadingPl
                    ? t('common.loadingPlaylists')
                    : t('deadTracks.selectAPlaylistTo')
                }
                onValueChange={setTargetScanPlaylistId}
                disabled={
                  targetScanRunning || targetScanLoadingPl || targetScanPlaylists.length === 0
                }
              />
            </FormField>
          )}
        </div>
      </Modal>

      {/* One-Click Alternative Search & Replacement Modal */}
      <Modal
        open={Boolean(replaceModalFinding)}
        onClose={() => {
          if (!replacingTrackId) closeReplaceModal();
        }}
        title={t('deadTracks.findPlayableAlternativesReplace')}
        description={t('deadTracks.matchPlayableTracksOn')}
        size="lg"
        footer={
          <Button
            variant="secondary"
            size="sm"
            disabled={Boolean(replacingTrackId)}
            onClick={() => {
              if (!replacingTrackId) closeReplaceModal();
            }}
          >
            {t('common.close')}
          </Button>
        }
      >
        {replaceModalFinding && (
          <div className="space-y-4">
            {/* Dead Track Header Card */}
            <div className="rounded-xl bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 p-3.5 flex items-start gap-3">
              <TrackCover
                coverUrl={replaceModalFinding.track.coverUrl}
                title={replaceModalFinding.track.title}
              />
              <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="text-sm font-semibold text-slate-900 dark:text-zinc-100 break-words">
                    {replaceModalFinding.track.title}
                  </span>
                  <Pill tone={REASON_META[replaceModalFinding.reason]?.tone ?? 'warning'}>
                    {REASON_META[replaceModalFinding.reason]
                      ? t(REASON_META[replaceModalFinding.reason]!.key)
                      : replaceModalFinding.reason}
                  </Pill>
                  {replaceModalFinding.track.durationMs ? (
                    <span className="text-xs font-mono text-slate-400 dark:text-zinc-500">
                      {formatDuration(replaceModalFinding.track.durationMs)}
                    </span>
                  ) : null}
                </div>
                <div className="text-xs text-slate-600 dark:text-zinc-300 truncate">
                  {replaceModalFinding.track.artists.join(' / ') || t('common.unknownArtist')}
                  {replaceModalFinding.track.album ? ` · ${replaceModalFinding.track.album}` : ''}
                </div>
                <div className="flex items-center gap-2 flex-wrap text-xs text-slate-500 dark:text-zinc-400 pt-0.5">
                  <PlatformBadge platform={replaceModalFinding.platform} />
                  <span className="truncate font-medium text-slate-700 dark:text-zinc-300">
                    {replaceModalFinding.playlistName}
                  </span>
                  {replaceModalFinding.detail && (
                    <>
                      <span className="text-slate-300 dark:text-zinc-700">·</span>
                      <span className="text-[11.5px] text-slate-400 dark:text-zinc-500">
                        {replaceModalFinding.detail}
                      </span>
                    </>
                  )}
                </div>
              </div>
            </div>

            {/* Target Account + Target Playlist + Search Controls */}
            <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3.5 space-y-3">
              <div
                className={cn(
                  'grid grid-cols-1 gap-3',
                  isCrossPlatformTarget ? 'sm:grid-cols-2' : 'sm:grid-cols-1',
                )}
              >
                <FormField label={t('deadTracks.searchTargetAccount')} htmlFor="alt-target-account">
                  <Select
                    id="alt-target-account"
                    value={altTargetAccountId}
                    options={modalAccountOptions}
                    onValueChange={handleSwitchTargetAccount}
                    disabled={replacingTrackId !== null}
                  />
                </FormField>

                {isCrossPlatformTarget && (
                  <FormField
                    label={t('deadTracks.targetPlaylist')}
                    htmlFor="alt-target-playlist"
                    help={
                      altLoadingPlaylists
                        ? t('deadTracks.loadingTargetAccountPlaylists')
                        : altTargetPlaylists.length === 0
                          ? t('deadTracks.noWritablePlaylistsIn')
                          : undefined
                    }
                  >
                    <Select
                      id="alt-target-playlist"
                      value={altTargetPlaylistId}
                      options={modalTargetPlaylistOptions}
                      placeholder={
                        altLoadingPlaylists
                          ? t('common.loadingPlaylists')
                          : t('deadTracks.selectTargetPlaylist')
                      }
                      onValueChange={handleSwitchTargetPlaylist}
                      disabled={
                        replacingTrackId !== null ||
                        altLoadingPlaylists ||
                        altTargetPlaylists.length === 0
                      }
                    />
                  </FormField>
                )}
              </div>

              <form
                className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void runAlternativeSearch(
                    replaceModalFinding,
                    altTargetAccountId,
                    altQuery,
                    isCrossPlatformTarget
                      ? altTargetPlaylistId || undefined
                      : replaceModalFinding.playlistId,
                  );
                }}
              >
                <div className="relative flex-1 min-w-0">
                  <Search className="size-3.5 text-slate-400 dark:text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <Input
                    value={altQuery}
                    onChange={(e) => setAltQuery(e.target.value)}
                    placeholder={t('deadTracks.enterTitleArtistOr')}
                    className="pl-8"
                    disabled={altSearching || replacingTrackId !== null}
                  />
                </div>
                <Button
                  type="submit"
                  variant="secondary"
                  size="md"
                  loading={altSearching}
                  disabled={replacingTrackId !== null}
                >
                  {!altSearching && <RefreshCw className="size-3.5" />}
                  {t('deadTracks.searchAgain')}
                </Button>
              </form>

              {!isCrossPlatformTarget && (
                <div className="pt-2 border-t border-slate-200/70 dark:border-zinc-800 flex items-center justify-between gap-3">
                  <span className="text-xs text-slate-600 dark:text-zinc-300">
                    {t('deadTracks.automaticallyRemoveTheDead')}
                  </span>
                  <Switch
                    checked={altRemoveOriginal}
                    onChange={setAltRemoveOriginal}
                    ariaLabel={t('deadTracks.automaticallyRemoveTheDead')}
                    disabled={replacingTrackId !== null}
                  />
                </div>
              )}
            </div>

            {/* Candidate Results */}
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-zinc-400">
                  <span className="font-medium text-slate-700 dark:text-zinc-300">
                    {t('deadTracks.playableAlternatives')}
                  </span>
                  {altResult && (
                    <>
                      <PlatformBadge platform={altResult.targetPlatform} />
                      <span className="font-mono text-[11.5px]">
                        {t('deadTracks.found', { candidatesLength: altResult.candidates.length })}
                      </span>
                    </>
                  )}
                </div>
                {altResult?.queryUsed && (
                  <span className="text-[11.5px] text-slate-400 dark:text-zinc-500 truncate max-w-xs">
                    {t('deadTracks.query')}
                    {altResult.queryUsed}
                  </span>
                )}
              </div>

              {!altSearching && !altError && altResult?.alreadyInTargetPlaylist && (
                <AlertBanner
                  tone="info"
                  description={t('deadTracks.thisTrackAppearsTo')}
                />
              )}

              {altSearching ? (
                <div className="rounded-xl border border-slate-200 dark:border-zinc-800 py-10 flex flex-col items-center justify-center gap-2 text-xs text-slate-500 dark:text-zinc-400">
                  <Loader2 className="size-5 animate-spin text-blue-600 dark:text-blue-400" />
                  <span>
                    {t('deadTracks.searchingPlayableAlternativesAnd')}
                  </span>
                </div>
              ) : altError ? (
                <AlertBanner
                  tone="error"
                  title={t('deadTracks.failedToSearchAlternatives')}
                  description={altError}
                  action={
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={() =>
                        void runAlternativeSearch(
                          replaceModalFinding,
                          altTargetAccountId,
                          altQuery,
                          isCrossPlatformTarget
                            ? altTargetPlaylistId || undefined
                            : replaceModalFinding.playlistId,
                        )
                      }
                    >
                      {t('common.retry')}
                    </Button>
                  }
                />
              ) : !altResult || altResult.candidates.length === 0 ? (
                <div className="rounded-xl border border-dashed border-slate-300 dark:border-zinc-700 bg-slate-50/70 dark:bg-zinc-950/60 px-4 py-8 text-center space-y-1.5">
                  <p className="text-xs font-medium text-slate-700 dark:text-zinc-300">
                    {t('deadTracks.noPlayableAlternativesFound')}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-zinc-400">
                    {t('deadTracks.trySimplifyingYourSearch')}
                  </p>
                </div>
              ) : (
                <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 divide-y divide-slate-200 dark:divide-zinc-800 overflow-hidden">
                  {altResult.candidates.map((cand, idx) => {
                    const isPlaying =
                      Boolean(cand.track.previewUrl) &&
                      playingPreviewUrl === cand.track.previewUrl;
                    const isThisReplacing = replacingTrackId === cand.track.trackId;
                    const scorePct = Math.round(cand.score * 100);
                    const isAlreadyInTarget = Boolean(cand.alreadyInTargetPlaylist);

                    return (
                      <div
                        key={`${cand.track.trackId}-${idx}`}
                        className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-slate-50/80 dark:hover:bg-zinc-800/40"
                      >
                        <div className="flex items-start gap-3 min-w-0 flex-1">
                          <TrackCover
                            coverUrl={cand.track.coverUrl}
                            title={cand.track.title}
                            size="sm"
                          />
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span className="text-[13px] font-medium text-slate-900 dark:text-zinc-100 break-words">
                                {cand.track.title}
                              </span>
                              <VersionBadge version={cand.versionType} />
                              <Pill tone={getScoreTone(cand.score)} mono>
                                {scorePct}%
                              </Pill>
                              {isAlreadyInTarget && (
                                <Pill tone="success">
                                  {t('deadTracks.alreadyInTargetPlaylist')}
                                </Pill>
                              )}
                              <span className="text-[11.5px] font-mono text-slate-400 dark:text-zinc-500">
                                {formatDuration(cand.track.durationMs)}
                              </span>
                              <TrackOpenLinks track={cand.track} compact />
                            </div>
                            <div className="text-xs text-slate-500 dark:text-zinc-400 truncate">
                              {cand.track.artists.join(' / ') || t('common.unknownArtist')}
                              {cand.track.album ? ` · ${cand.track.album}` : ''}
                            </div>
                            {cand.reason && (
                              <div className="text-[11.5px] text-slate-400 dark:text-zinc-500 leading-relaxed">
                                {localizeMatchReason(cand.reason, isEn)}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0 pl-13 sm:pl-0">
                          {cand.track.previewUrl && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => togglePreviewAudio(cand.track.previewUrl!)}
                              title={
                                isPlaying
                                  ? t('common.pausePreview')
                                  : t('common.play30sPreview')
                              }
                              aria-label={
                                isPlaying
                                  ? t('common.pausePreview')
                                  : t('common.play30sPreview')
                              }
                            >
                              {isPlaying ? (
                                <>
                                  <Pause className="size-3.5 text-blue-600 dark:text-blue-400" />
                                  <Volume2 className="size-3.5 text-blue-600 dark:text-blue-400 animate-pulse" />
                                </>
                              ) : (
                                <>
                                  <Play className="size-3.5" />
                                  {t('common.preview')}
                                </>
                              )}
                            </Button>
                          )}

                          <Button
                            variant={isAlreadyInTarget ? 'secondary' : 'primary'}
                            size="sm"
                            loading={isThisReplacing}
                            disabled={
                              (replacingTrackId !== null && !isThisReplacing) ||
                              (isCrossPlatformTarget && !altTargetPlaylistId)
                            }
                            onClick={() => void handleConfirmReplace(cand.track)}
                          >
                            {!isThisReplacing && <Check className="size-3.5" />}
                            {isAlreadyInTarget
                              ? t('deadTracks.existsMarkResolved')
                              : isCrossPlatformTarget
                                ? t('deadTracks.rescueToPlaylist')
                                : t('deadTracks.replaceNow')}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
