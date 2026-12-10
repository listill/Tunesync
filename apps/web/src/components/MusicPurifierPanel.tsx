import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  Check,
  CheckCircle2,
  ExternalLink,
  HelpCircle,
  ListPlus,
  Music2,
  RefreshCw,
  Search,
  Sparkles,
  Wand2,
} from 'lucide-react';
import type {
  MusicContentCategory,
  MusicContentVerdict,
  MusicPurifyItemDto,
  MusicPurifyScanResponseDto,
  Platform,
  PlatformAccountDto,
  PlaylistSummary,
} from '@tunesync/shared';
import { api } from '../api';
import { formatDuration, getPlatformLabel } from './Badges';
import { PlatformLogo } from './PlatformLogos';
import {
  Button,
  Card,
  CardBody,
  EmptyState,
  FormField,
  Input,
  Modal,
  Pill,
  SegmentedControl,
  Select,
  Switch,
  cn,
  type SelectOption,
} from './ui';
import { useI18n } from '../lib/i18n';

interface Props {
  accounts: PlatformAccountDto[];
  onNotify: (msg: string, isError?: boolean) => void;
  onRefreshGlobal?: () => Promise<void>;
  onNavigateAccounts?: () => void;
}

type VerdictFilter = 'all' | MusicContentVerdict;

const MIXED_MEDIA_PLATFORMS = new Set<Platform>(['youtube', 'youtube_music', 'bilibili']);

function isWritableAccount(acc: PlatformAccountDto): boolean {
  if (acc.authMode === 'public_only') return false;
  return true;
}

function getCategoryTranslationKey(category: MusicContentCategory) {
  return `purifier.cat.${category}` as const;
}

export function MusicPurifierPanel({
  accounts,
  onNotify,
  onRefreshGlobal,
  onNavigateAccounts,
}: Props) {
  const { t, isEn } = useI18n();

  // Prioritize YouTube, YouTube Music, and Bilibili first, then other connected accounts
  const sortedAccounts = useMemo(() => {
    const mixed = accounts.filter((a) => MIXED_MEDIA_PLATFORMS.has(a.platform));
    const others = accounts.filter((a) => !MIXED_MEDIA_PLATFORMS.has(a.platform));
    return [...mixed, ...others];
  }, [accounts]);

  const writableAccounts = useMemo(
    () => accounts.filter(isWritableAccount),
    [accounts],
  );

  const [accountId, setAccountId] = useState<string>('');
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([]);
  const [loadingPlaylists, setLoadingPlaylists] = useState(false);
  const [playlistId, setPlaylistId] = useState<string>('');
  const [useAi, setUseAi] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<MusicPurifyScanResponseDto | null>(null);

  const [verdictFilter, setVerdictFilter] = useState<VerdictFilter>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [savingOverrideKeys, setSavingOverrideKeys] = useState<Set<string>>(new Set());
  const [batchUpdating, setBatchUpdating] = useState(false);

  // Extract standalone playlist modal state
  const [extractOpen, setExtractOpen] = useState(false);
  const [targetAccountId, setTargetAccountId] = useState<string>('');
  const [extractMode, setExtractMode] = useState<'create' | 'existing'>('create');
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [targetPlaylists, setTargetPlaylists] = useState<PlaylistSummary[]>([]);
  const [loadingTargetPlaylists, setLoadingTargetPlaylists] = useState(false);
  const [targetPlaylistId, setTargetPlaylistId] = useState('');
  const [extracting, setExtracting] = useState(false);

  const playlistsAbortRef = useRef<AbortController | null>(null);

  // Auto-select first YouTube / YT Music / Bilibili account
  useEffect(() => {
    if (sortedAccounts.length === 0) {
      setAccountId('');
      return;
    }
    if (!accountId || !sortedAccounts.some((a) => a.id === accountId)) {
      setAccountId(sortedAccounts[0]!.id);
    }
  }, [sortedAccounts, accountId]);

  const selectedAccount = useMemo(
    () => sortedAccounts.find((a) => a.id === accountId) ?? null,
    [sortedAccounts, accountId],
  );

  // Load source playlists when account changes
  useEffect(() => {
    playlistsAbortRef.current?.abort();
    if (!accountId) {
      setPlaylists([]);
      setPlaylistId('');
      return;
    }
    const ctrl = new AbortController();
    playlistsAbortRef.current = ctrl;
    setLoadingPlaylists(true);
    setScanResult(null);
    setSelectedIds(new Set());

    api
      .getPlaylists(accountId, { signal: ctrl.signal })
      .then((list) => {
        if (ctrl.signal.aborted) return;
        setPlaylists(list);
        if (list.length > 0) {
          // Prefer LM (Liked Music), LL (Liked Videos), WL (Watch Later), or default first
          const preferred =
            list.find((p) => p.id === 'LM' || p.id === 'LL' || p.id === 'WL') ?? list[0]!;
          setPlaylistId(preferred.id);
        } else {
          setPlaylistId('');
        }
      })
      .catch((err) => {
        if (ctrl.signal.aborted) return;
        setPlaylists([]);
        setPlaylistId('');
        onNotify(err instanceof Error ? err.message : String(err), true);
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoadingPlaylists(false);
      });

    return () => ctrl.abort();
  }, [accountId, onNotify]);

  const selectedPlaylist = useMemo(
    () => playlists.find((p) => p.id === playlistId) ?? null,
    [playlists, playlistId],
  );

  const runScan = useCallback(
    async (forceReclassify = false) => {
      if (!accountId || !playlistId) return;
      setScanning(true);
      try {
        const res = await api.scanPlaylistMusicPurifier({
          accountId,
          playlistId,
          playlistName: selectedPlaylist?.name,
          useAi,
          forceReclassify,
        });
        setScanResult(res);
        setVerdictFilter('all');
        setSearchQuery('');
        // Pre-select all verified MUSIC items for one-click extraction
        setSelectedIds(
          new Set(
            res.items
              .filter((it) => it.classification.verdict === 'MUSIC')
              .map((it) => it.track.trackId),
          ),
        );
        onNotify(
          t('purifier.scanSuccess', {
            total: res.total,
            music: res.musicCount,
            nonMusic: res.nonMusicCount,
            uncertain: res.uncertainCount,
          }),
        );
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        setScanning(false);
      }
    },
    [accountId, playlistId, selectedPlaylist?.name, useAi, onNotify, t],
  );

  const applyLocalOverrides = useCallback(
    (updatedItems: Array<{ trackKey: string; verdict: MusicContentVerdict; reason: string; category: MusicContentCategory }>) => {
      setScanResult((prev) => {
        if (!prev) return prev;
        const patchMap = new Map(updatedItems.map((u) => [u.trackKey, u]));
        let musicCount = 0;
        let nonMusicCount = 0;
        let uncertainCount = 0;
        let manualCount = 0;

        const nextItems: MusicPurifyItemDto[] = prev.items.map((item) => {
          const patch = patchMap.get(item.classification.trackKey);
          const nextCls = patch
            ? {
                ...item.classification,
                verdict: patch.verdict,
                category: patch.category,
                reason: patch.reason,
                source: 'MANUAL' as const,
                confidence: 1,
                updatedAt: Date.now(),
              }
            : item.classification;
          if (nextCls.verdict === 'MUSIC') musicCount += 1;
          else if (nextCls.verdict === 'NON_MUSIC') nonMusicCount += 1;
          else uncertainCount += 1;
          if (nextCls.source === 'MANUAL') manualCount += 1;
          return { ...item, classification: nextCls };
        });

        return {
          ...prev,
          musicCount,
          nonMusicCount,
          uncertainCount,
          manualCount,
          items: nextItems,
        };
      });
    },
    [],
  );

  const handleToggleItemVerdict = async (
    item: MusicPurifyItemDto,
    nextVerdict: MusicContentVerdict,
  ) => {
    const key = item.classification.trackKey;
    setSavingOverrideKeys((prev) => new Set(prev).add(key));
    try {
      const res = await api.overrideMusicPurifier({
        overrides: [
          {
            platform: item.track.platform,
            trackId: item.track.trackId,
            verdict: nextVerdict,
            category: nextVerdict === 'MUSIC' ? 'song' : 'other',
          },
        ],
      });
      applyLocalOverrides(res.items);
      // Sync selection checkbox automatically when flipping verdict
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (nextVerdict === 'MUSIC') next.add(item.track.trackId);
        else next.delete(item.track.trackId);
        return next;
      });
      onNotify(t('purifier.overrideSaved', { count: res.updated }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingOverrideKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  };

  const handleBatchMark = async (nextVerdict: MusicContentVerdict) => {
    if (!scanResult || selectedIds.size === 0) return;
    const targets = scanResult.items.filter((it) => selectedIds.has(it.track.trackId));
    if (targets.length === 0) return;

    setBatchUpdating(true);
    try {
      const res = await api.overrideMusicPurifier({
        overrides: targets.map((it) => ({
          platform: it.track.platform,
          trackId: it.track.trackId,
          verdict: nextVerdict,
          category: nextVerdict === 'MUSIC' ? 'song' : 'other',
        })),
      });
      applyLocalOverrides(res.items);
      if (nextVerdict === 'NON_MUSIC') {
        setSelectedIds(new Set());
      }
      onNotify(t('purifier.overrideSaved', { count: res.updated }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBatchUpdating(false);
    }
  };

  const filteredItems = useMemo(() => {
    if (!scanResult) return [];
    const q = searchQuery.trim().toLowerCase();
    return scanResult.items.filter((item) => {
      if (verdictFilter !== 'all' && item.classification.verdict !== verdictFilter) {
        return false;
      }
      if (q) {
        const hay = [
          item.track.title,
          item.track.channelName ?? '',
          ...item.track.artists,
          item.classification.reason,
        ]
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [scanResult, verdictFilter, searchQuery]);

  // Open extract modal with smart defaults (same account if writable, else first writable)
  const openExtractModal = () => {
    if (!scanResult || selectedIds.size === 0) return;
    const defaultTarget =
      writableAccounts.find((a) => a.id === scanResult.accountId) ??
      writableAccounts.find((a) => a.platform === scanResult.platform) ??
      writableAccounts[0] ??
      null;
    setTargetAccountId(defaultTarget?.id ?? '');
    setExtractMode('create');
    setNewPlaylistName(
      `${scanResult.playlistName} · ${t('purifier.defaultNewNameSuffix')}`.slice(0, 120),
    );
    setTargetPlaylistId('');
    setExtractOpen(true);
  };

  // Load target playlists when appending to existing playlist
  useEffect(() => {
    if (!extractOpen || !targetAccountId) {
      setTargetPlaylists([]);
      return;
    }
    let active = true;
    setLoadingTargetPlaylists(true);
    api
      .getPlaylists(targetAccountId)
      .then((list) => {
        if (!active) return;
        const editable = list.filter((p) => p.editable !== false && p.id !== 'LL' && p.id !== 'LM');
        setTargetPlaylists(editable.length > 0 ? editable : list);
        if (editable.length > 0) setTargetPlaylistId(editable[0]!.id);
        else if (list.length > 0) setTargetPlaylistId(list[0]!.id);
        else setTargetPlaylistId('');
      })
      .catch(() => {
        if (active) setTargetPlaylists([]);
      })
      .finally(() => {
        if (active) setLoadingTargetPlaylists(false);
      });
    return () => {
      active = false;
    };
  }, [extractOpen, targetAccountId]);

  const targetAccount = useMemo(
    () => writableAccounts.find((a) => a.id === targetAccountId) ?? null,
    [writableAccounts, targetAccountId],
  );
  const isSamePlatformExtract = Boolean(
    scanResult && targetAccount && scanResult.platform === targetAccount.platform,
  );

  const handleConfirmExtract = async () => {
    if (!scanResult || !targetAccountId || selectedIds.size === 0) return;
    setExtracting(true);
    try {
      const selectedTrackList = scanResult.items
        .filter((it) => selectedIds.has(it.track.trackId))
        .map((it) => it.track);
      const res = await api.extractPureMusicPlaylist({
        sourceAccountId: scanResult.accountId,
        sourcePlaylistId: scanResult.playlistId,
        targetAccountId,
        createNewPlaylist: extractMode === 'create',
        ...(extractMode === 'create'
          ? { newPlaylistName: newPlaylistName.trim() }
          : { targetPlaylistId }),
        trackIds: [...selectedIds],
        tracks: selectedTrackList,
      });
      onNotify(res.message);
      setExtractOpen(false);
      await onRefreshGlobal?.();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setExtracting(false);
    }
  };

  const accountOptions: SelectOption[] = useMemo(
    () =>
      sortedAccounts.map((a) => ({
        value: a.id,
        label: a.displayName,
        badge: getPlatformLabel(a.platform, isEn),
        icon: <PlatformLogo platform={a.platform} className="size-4 shrink-0" />,
      })),
    [sortedAccounts, isEn],
  );

  const playlistOptions: SelectOption[] = useMemo(
    () =>
      playlists.map((p) => ({
        value: p.id,
        label: p.name,
        badge: p.trackCount != null ? `${p.trackCount}` : undefined,
      })),
    [playlists],
  );

  const targetAccountOptions: SelectOption[] = useMemo(
    () =>
      writableAccounts.map((a) => ({
        value: a.id,
        label: a.displayName,
        badge: getPlatformLabel(a.platform, isEn),
        icon: <PlatformLogo platform={a.platform} className="size-4 shrink-0" />,
      })),
    [writableAccounts, isEn],
  );

  const targetPlaylistOptions: SelectOption[] = useMemo(
    () =>
      targetPlaylists.map((p) => ({
        value: p.id,
        label: p.name,
        badge: p.trackCount != null ? `${p.trackCount}` : undefined,
      })),
    [targetPlaylists],
  );

  if (sortedAccounts.length === 0) {
    return (
      <Card>
        <CardBody>
          <EmptyState
            icon={<Sparkles className="size-5" />}
            title={t('purifier.noAccountTitle')}
            description={t('purifier.noAccountDesc')}
            action={
              onNavigateAccounts ? (
                <Button variant="primary" size="sm" onClick={onNavigateAccounts}>
                  {t('videoLibrary.goConnectAccount')}
                </Button>
              ) : undefined
            }
          />
        </CardBody>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {/* Intro & Controls Card */}
      <Card>
        <CardBody className="space-y-4">
          <div className="flex items-start gap-3">
            <div className="size-9 rounded-xl bg-blue-50 dark:bg-blue-500/10 text-blue-600 dark:text-blue-400 grid place-items-center shrink-0 mt-0.5">
              <Sparkles className="size-4.5" aria-hidden="true" />
            </div>
            <div className="min-w-0 space-y-1">
              <h2 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                {t('purifier.bannerTitle')}
              </h2>
              <p className="text-xs text-slate-500 dark:text-zinc-400 leading-relaxed">
                {t('purifier.bannerDesc')}
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
            <div className="md:col-span-4">
              <FormField label={t('purifier.selectAccount')}>
                <Select
                  size="sm"
                  value={accountId}
                  options={accountOptions}
                  placeholder={t('purifier.selectAccountPlaceholder')}
                  onValueChange={setAccountId}
                />
              </FormField>
            </div>

            <div className="md:col-span-5">
              <FormField label={t('purifier.selectPlaylist')}>
                <Select
                  size="sm"
                  value={playlistId}
                  options={playlistOptions}
                  disabled={loadingPlaylists || playlists.length === 0}
                  placeholder={
                    loadingPlaylists
                      ? t('purifier.loadingPlaylists')
                      : t('purifier.selectPlaylistPlaceholder')
                  }
                  onValueChange={(val) => {
                    setPlaylistId(val);
                    setScanResult(null);
                    setSelectedIds(new Set());
                  }}
                />
              </FormField>
            </div>

            <div className="md:col-span-3 flex items-center gap-2">
              <Button
                variant="primary"
                size="sm"
                className="flex-1"
                loading={scanning}
                disabled={!accountId || !playlistId || loadingPlaylists}
                onClick={() => runScan(false)}
              >
                {!scanning && <Wand2 className="size-3.5" aria-hidden="true" />}
                {scanning ? t('purifier.scanning') : t('purifier.scanBtn')}
              </Button>
              {scanResult && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={scanning}
                  title={t('purifier.rescanAiBtn')}
                  onClick={() => runScan(true)}
                >
                  <RefreshCw className="size-3.5" aria-hidden="true" />
                </Button>
              )}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800/80">
            <div className="flex items-center gap-2.5">
              <Switch
                checked={useAi}
                onChange={setUseAi}
                aria-label={t('purifier.useAiLabel')}
              />
              <span className="text-xs font-medium text-slate-700 dark:text-zinc-300">
                {t('purifier.useAiLabel')}
              </span>
              {scanResult && (
                scanResult.aiAvailable ? (
                  <Pill tone="info">
                    {t('purifier.aiReady', { model: scanResult.aiModel || 'LLM' })}
                  </Pill>
                ) : (
                  <span className="text-[11px] text-amber-600 dark:text-amber-400">
                    {t('purifier.aiDisabledHint')}
                  </span>
                )
              )}
            </div>
            {selectedAccount && (
              <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-zinc-400">
                <PlatformLogo platform={selectedAccount.platform} className="size-3.5" />
                <span>{getPlatformLabel(selectedAccount.platform, isEn)}</span>
                {selectedPlaylist?.trackCount != null && (
                  <span className="font-mono">· {selectedPlaylist.trackCount}</span>
                )}
              </div>
            )}
          </div>
        </CardBody>
      </Card>

      {/* Results Workbench */}
      {!scanResult ? (
        <Card>
          <CardBody>
            <EmptyState
              icon={<Music2 className="size-5" />}
              title={t('purifier.emptyHintTitle')}
              description={t('purifier.emptyHintDesc')}
            />
          </CardBody>
        </Card>
      ) : (
        <Card>
          <CardBody className="space-y-4">
            {/* Filter bar & Action toolbar */}
            <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
              <SegmentedControl<VerdictFilter>
                value={verdictFilter}
                onChange={setVerdictFilter}
                options={[
                  { value: 'all', label: t('purifier.filterAll', { count: scanResult.total }) },
                  {
                    value: 'MUSIC',
                    label: t('purifier.filterMusic', { count: scanResult.musicCount }),
                  },
                  {
                    value: 'NON_MUSIC',
                    label: t('purifier.filterNonMusic', { count: scanResult.nonMusicCount }),
                  },
                  {
                    value: 'UNCERTAIN',
                    label: t('purifier.filterUncertain', { count: scanResult.uncertainCount }),
                  },
                ]}
              />

              <div className="relative w-full lg:w-72">
                <Search
                  className="size-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <Input
                  size="sm"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={t('purifier.searchPlaceholder')}
                  className="pl-8"
                />
              </div>
            </div>

            {/* Batch selection & Extract toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 rounded-xl bg-slate-50 dark:bg-zinc-900/70 border border-slate-200/80 dark:border-zinc-800">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-slate-700 dark:text-zinc-300 tabular-nums">
                  {t('purifier.selectedSummary', {
                    selected: selectedIds.size,
                    total: scanResult.total,
                  })}
                </span>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    setSelectedIds(
                      new Set(
                        scanResult.items
                          .filter((it) => it.classification.verdict === 'MUSIC')
                          .map((it) => it.track.trackId),
                      ),
                    )
                  }
                >
                  {t('purifier.selectAllMusic', { count: scanResult.musicCount })}
                </Button>
                {selectedIds.size > 0 && (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => setSelectedIds(new Set())}
                  >
                    {t('purifier.clearSelection')}
                  </Button>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {selectedIds.size > 0 && (
                  <>
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={batchUpdating}
                      onClick={() => handleBatchMark('MUSIC')}
                    >
                      <CheckCircle2 className="size-3.5 text-emerald-600 dark:text-emerald-400" />
                      {t('purifier.batchMarkMusic')}
                    </Button>
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={batchUpdating}
                      onClick={() => handleBatchMark('NON_MUSIC')}
                    >
                      <Ban className="size-3.5 text-rose-600 dark:text-rose-400" />
                      {t('purifier.batchMarkNonMusic')}
                    </Button>
                  </>
                )}
                <Button
                  variant="primary"
                  size="xs"
                  disabled={selectedIds.size === 0 || writableAccounts.length === 0}
                  onClick={openExtractModal}
                >
                  <ListPlus className="size-3.5" aria-hidden="true" />
                  {t('purifier.extractBtn', { count: selectedIds.size })}
                </Button>
              </div>
            </div>

            {/* Items List */}
            {filteredItems.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-500 dark:text-zinc-400">
                {t('purifier.noFilteredItems')}
              </div>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-zinc-800/80 border border-slate-200/80 dark:border-zinc-800 rounded-xl overflow-hidden">
                {filteredItems.map((item) => {
                  const { track, classification } = item;
                  const checked = selectedIds.has(track.trackId);
                  const isSaving = savingOverrideKeys.has(classification.trackKey);
                  const isMusic = classification.verdict === 'MUSIC';
                  const isNonMusic = classification.verdict === 'NON_MUSIC';

                  return (
                    <div
                      key={classification.trackKey}
                      className={cn(
                        'px-3.5 py-3 flex flex-col sm:flex-row sm:items-center gap-3 transition-colors',
                        isNonMusic
                          ? 'bg-rose-50/35 dark:bg-rose-950/10 hover:bg-rose-50/60 dark:hover:bg-rose-950/20'
                          : 'bg-white dark:bg-zinc-900/40 hover:bg-slate-50/80 dark:hover:bg-zinc-800/40',
                      )}
                    >
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setSelectedIds((prev) => {
                              const next = new Set(prev);
                              if (e.target.checked) next.add(track.trackId);
                              else next.delete(track.trackId);
                              return next;
                            });
                          }}
                          className="rounded border-slate-300 dark:border-zinc-600 text-blue-600 focus:ring-blue-500 shrink-0"
                        />

                        {track.coverUrl ? (
                          <img
                            src={track.coverUrl}
                            alt=""
                            loading="lazy"
                            referrerPolicy="no-referrer"
                            className="size-11 rounded-lg object-cover bg-slate-100 dark:bg-zinc-800 shrink-0"
                          />
                        ) : (
                          <div className="size-11 rounded-lg bg-slate-100 dark:bg-zinc-800 grid place-items-center text-slate-400 shrink-0">
                            <Music2 className="size-4" />
                          </div>
                        )}

                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="flex items-center gap-2 flex-wrap">
                            {track.externalUrl ? (
                              <a
                                href={track.externalUrl}
                                target="_blank"
                                rel="noreferrer"
                                className={cn(
                                  'text-xs font-semibold hover:text-blue-600 dark:hover:text-blue-400 truncate max-w-full inline-flex items-center gap-1',
                                  isNonMusic
                                    ? 'text-slate-500 dark:text-zinc-400 line-through decoration-rose-400/70'
                                    : 'text-slate-900 dark:text-zinc-100',
                                )}
                              >
                                <span className="truncate">{track.title}</span>
                                <ExternalLink className="size-3 shrink-0 opacity-60" />
                              </a>
                            ) : (
                              <span
                                className={cn(
                                  'text-xs font-semibold truncate',
                                  isNonMusic
                                    ? 'text-slate-500 dark:text-zinc-400 line-through'
                                    : 'text-slate-900 dark:text-zinc-100',
                                )}
                              >
                                {track.title}
                              </span>
                            )}
                          </div>

                          <div className="flex items-center gap-2 flex-wrap text-[11px] text-slate-500 dark:text-zinc-400">
                            <span className="truncate max-w-[220px]">
                              {track.channelName || track.artists.join(' / ')}
                            </span>
                            {track.durationMs != null && track.durationMs > 0 && (
                              <span className="font-mono">{formatDuration(track.durationMs)}</span>
                            )}
                            <Pill
                              tone={
                                isMusic ? 'success' : isNonMusic ? 'error' : 'warning'
                              }
                            >
                              {isMusic ? (
                                <Check className="size-3 mr-0.5 inline" />
                              ) : isNonMusic ? (
                                <Ban className="size-3 mr-0.5 inline" />
                              ) : (
                                <HelpCircle className="size-3 mr-0.5 inline" />
                              )}
                              {isMusic
                                ? t('purifier.verdictMusic')
                                : isNonMusic
                                  ? t('purifier.verdictNonMusic')
                                  : t('purifier.verdictUncertain')}
                            </Pill>
                            <Pill tone="neutral">
                              {t(getCategoryTranslationKey(classification.category))}
                            </Pill>
                            <Pill tone={classification.source === 'MANUAL' ? 'info' : 'neutral'}>
                              {classification.source === 'MANUAL'
                                ? t('purifier.sourceManual')
                                : classification.source === 'AI'
                                  ? t('purifier.sourceAi')
                                  : t('purifier.sourceRule')}
                            </Pill>
                          </div>

                          {classification.reason && (
                            <p className="text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                              {classification.reason}
                            </p>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0 self-end sm:self-center">
                        {!isMusic && (
                          <Button
                            variant="secondary"
                            size="xs"
                            disabled={isSaving}
                            onClick={() => handleToggleItemVerdict(item, 'MUSIC')}
                          >
                            <Music2 className="size-3 text-emerald-600 dark:text-emerald-400" />
                            {t('purifier.markAsMusic')}
                          </Button>
                        )}
                        {!isNonMusic && (
                          <Button
                            variant="ghost"
                            size="xs"
                            disabled={isSaving}
                            onClick={() => handleToggleItemVerdict(item, 'NON_MUSIC')}
                          >
                            <Ban className="size-3 text-rose-500" />
                            {t('purifier.markAsNonMusic')}
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardBody>
        </Card>
      )}

      {/* Extract Standalone Playlist Modal */}
      <Modal
        open={extractOpen}
        onClose={() => !extracting && setExtractOpen(false)}
        title={t('purifier.extractModalTitle')}
        size="md"
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={extracting}
              onClick={() => setExtractOpen(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={extracting}
              disabled={
                !targetAccountId ||
                (extractMode === 'create' ? !newPlaylistName.trim() : !targetPlaylistId)
              }
              onClick={handleConfirmExtract}
            >
              {extracting
                ? t('purifier.extracting')
                : t('purifier.confirmExtract', { count: selectedIds.size })}
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          <p className="text-xs text-slate-500 dark:text-zinc-400 leading-relaxed">
            {t('purifier.extractModalDesc', { count: selectedIds.size })}
          </p>

          <FormField label={t('purifier.targetAccount')}>
            <Select
              size="sm"
              value={targetAccountId}
              options={targetAccountOptions}
              onValueChange={setTargetAccountId}
            />
          </FormField>

          {targetAccount && (
            <div
              className={cn(
                'px-3 py-2 rounded-lg text-[11px] leading-relaxed border',
                isSamePlatformExtract
                  ? 'bg-emerald-50/70 dark:bg-emerald-950/20 border-emerald-200/80 dark:border-emerald-900/50 text-emerald-700 dark:text-emerald-300'
                  : 'bg-blue-50/70 dark:bg-blue-950/20 border-blue-200/80 dark:border-blue-900/50 text-blue-700 dark:text-blue-300',
              )}
            >
              {isSamePlatformExtract
                ? t('purifier.samePlatformTip')
                : t('purifier.crossPlatformTip')}
            </div>
          )}

          <SegmentedControl<'create' | 'existing'>
            value={extractMode}
            onChange={setExtractMode}
            options={[
              { value: 'create', label: t('purifier.modeCreateNew') },
              { value: 'existing', label: t('purifier.modeExisting') },
            ]}
          />

          {extractMode === 'create' ? (
            <FormField label={t('purifier.newPlaylistName')}>
              <Input
                size="sm"
                value={newPlaylistName}
                onChange={(e) => setNewPlaylistName(e.target.value)}
                placeholder={t('purifier.newPlaylistPlaceholder')}
              />
            </FormField>
          ) : (
            <FormField label={t('purifier.targetPlaylist')}>
              <Select
                size="sm"
                value={targetPlaylistId}
                options={targetPlaylistOptions}
                disabled={loadingTargetPlaylists || targetPlaylists.length === 0}
                placeholder={
                  loadingTargetPlaylists
                    ? t('purifier.loadingPlaylists')
                    : t('purifier.selectPlaylistPlaceholder')
                }
                onValueChange={setTargetPlaylistId}
              />
            </FormField>
          )}
        </div>
      </Modal>
    </div>
  );
}
