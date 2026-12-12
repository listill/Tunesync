import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  ArrowUpDown,
  Check,
  CheckCircle2,
  CopyMinus,
  Disc3,
  Loader2,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type {
  PlatformAccountDto,
  PlaylistPolishPreviewDto,
  PlaylistPolishSortBy,
  PlaylistSummary,
  VersionUpgradeKind,
  VersionUpgradeScanResultDto,
} from '@tunesync/shared';
import { api } from '../api';
import { formatDuration, getPlatformLabel, VersionBadge } from './Badges';
import { Button, Card, CardBody, CardHeader, EmptyState, Pill, Select, cn } from './ui';
import { useI18n, type TranslationKey } from '../lib/i18n';

interface PlaylistPolishPanelProps {
  mode: 'polish' | 'upgrade';
  accounts: PlatformAccountDto[];
  onNotify: (msg: string, isError?: boolean) => void;
}

function isWritableAccount(acc: PlatformAccountDto): boolean {
  if (acc.platform === 'bilibili' || acc.platform === 'youtube') return false;
  if (acc.authMode === 'public_only') return false;
  return true;
}

const SORT_OPTIONS: Array<{ value: PlaylistPolishSortBy; labelKey: TranslationKey }> = [
  { value: 'artist_asc', labelKey: 'playlistPolish.sortArtistAsc' },
  { value: 'title_asc', labelKey: 'playlistPolish.sortTitleAsc' },
  { value: 'release_date_desc', labelKey: 'playlistPolish.sortDateDesc' },
  { value: 'release_date_asc', labelKey: 'playlistPolish.sortDateAsc' },
  { value: 'duration_asc', labelKey: 'playlistPolish.sortDurationAsc' },
];

const UPGRADE_KIND_OPTIONS: Array<{ value: VersionUpgradeKind; labelKey: TranslationKey }> = [
  { value: 'COMPILATION_TO_ALBUM', labelKey: 'playlistPolish.kindCompilation' },
  { value: 'LIVE_TO_STUDIO', labelKey: 'playlistPolish.kindLiveToStudio' },
  { value: 'REMASTER_OR_HIRES', labelKey: 'playlistPolish.kindRemaster' },
];

export function PlaylistPolishPanel({ mode, accounts, onNotify }: PlaylistPolishPanelProps) {
  const { t, isEn } = useI18n();
  const writableAccounts = useMemo(() => accounts.filter(isWritableAccount), [accounts]);

  const [accountId, setAccountId] = useState('');
  const [playlists, setPlaylists] = useState<PlaylistSummary[]>([]);
  const [loadingPlaylists, setLoadingPlaylists] = useState(false);
  const [playlistId, setPlaylistId] = useState('');

  // Polish state
  const [sortBy, setSortBy] = useState<PlaylistPolishSortBy>('artist_asc');
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [preview, setPreview] = useState<PlaylistPolishPreviewDto | null>(null);
  const [selectedDupKeys, setSelectedDupKeys] = useState<Set<string>>(new Set());
  const [deduping, setDeduping] = useState(false);
  const [sorting, setSorting] = useState(false);

  // Upgrade state (persisted background runs)
  const [selectedKinds, setSelectedKinds] = useState<VersionUpgradeKind[]>([
    'COMPILATION_TO_ALBUM',
    'LIVE_TO_STUDIO',
    'REMASTER_OR_HIRES',
  ]);
  const [maxTracks, setMaxTracks] = useState(100);
  const [startingScan, setStartingScan] = useState(false);
  const [upgradeRuns, setUpgradeRuns] = useState<VersionUpgradeScanResultDto[]>([]);
  const [selectedUpgradeRunId, setSelectedUpgradeRunId] = useState<string | null>(null);
  const [selectedFindingIds, setSelectedFindingIds] = useState<Set<string>>(new Set());
  const [applyingUpgrades, setApplyingUpgrades] = useState(false);

  const upgradeResult = useMemo(
    () =>
      upgradeRuns.find((r) => r.id === selectedUpgradeRunId) ?? upgradeRuns[0] ?? null,
    [upgradeRuns, selectedUpgradeRunId],
  );
  const hasRunningUpgrade = useMemo(
    () => upgradeRuns.some((r) => r.status === 'RUNNING'),
    [upgradeRuns],
  );

  const loadUpgradeRuns = useCallback(async () => {
    try {
      const res = await api.listPlaylistUpgradeRuns(20);
      setUpgradeRuns(res.runs);
      setSelectedUpgradeRunId((prev) => {
        if (prev && res.runs.some((r) => r.id === prev)) return prev;
        return res.runs[0]?.id ?? null;
      });
    } catch {
      // ignore background poll error
    }
  }, []);

  useEffect(() => {
    if (mode === 'upgrade') {
      void loadUpgradeRuns();
    }
  }, [mode, loadUpgradeRuns]);

  useEffect(() => {
    if (mode !== 'upgrade' || !hasRunningUpgrade) return;
    const timer = window.setInterval(() => {
      void loadUpgradeRuns();
    }, 2500);
    return () => window.clearInterval(timer);
  }, [mode, hasRunningUpgrade, loadUpgradeRuns]);

  useEffect(() => {
    if (upgradeResult?.status === 'COMPLETED') {
      setSelectedFindingIds(new Set(upgradeResult.findings.map((f) => f.id)));
    }
  }, [upgradeResult?.id, upgradeResult?.status]);

  useEffect(() => {
    if (writableAccounts.length > 0 && !accountId) {
      setAccountId(writableAccounts[0]!.id);
    }
  }, [writableAccounts, accountId]);

  useEffect(() => {
    if (!accountId) {
      setPlaylists([]);
      setPlaylistId('');
      return;
    }
    let cancelled = false;
    setLoadingPlaylists(true);
    api
      .getPlaylists(accountId)
      .then((list) => {
        if (cancelled) return;
        const editable = list.filter((p) => p.editable !== false);
        setPlaylists(editable);
        setPlaylistId(editable[0]?.id ?? '');
      })
      .catch(() => {
        if (!cancelled) {
          setPlaylists([]);
          setPlaylistId('');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingPlaylists(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId]);

  const currentPlaylist = useMemo(
    () => playlists.find((p) => p.id === playlistId) ?? null,
    [playlists, playlistId],
  );

  const handleLoadPreview = useCallback(
    async (overrideSortBy?: PlaylistPolishSortBy) => {
      if (!accountId || !playlistId) return;
      setLoadingPreview(true);
      try {
        const res = await api.previewPlaylistPolish({
          accountId,
          playlistId,
          playlistName: currentPlaylist?.name,
          sortBy: overrideSortBy ?? sortBy,
        });
        setPreview(res);
        setSelectedDupKeys(new Set(res.duplicateGroups.map((g) => g.key)));
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        setLoadingPreview(false);
      }
    },
    [accountId, playlistId, currentPlaylist?.name, sortBy, onNotify],
  );

  const handleDeduplicate = async () => {
    if (!preview) return;
    const removals = preview.duplicateGroups
      .filter((g) => selectedDupKeys.has(g.key))
      .map((g) => ({
        keepTrackId: g.keepTrackId,
        duplicateTrackIds: g.duplicateTrackIds,
      }));
    if (removals.length === 0) return;
    setDeduping(true);
    try {
      const res = await api.applyPlaylistDeduplicate({
        accountId: preview.accountId,
        playlistId: preview.playlistId,
        removals,
      });
      onNotify(t('playlistPolish.dedupSuccess', { count: res.removedCount }));
      await handleLoadPreview();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setDeduping(false);
    }
  };

  const handleApplySort = async () => {
    if (!preview || !preview.orderChanged) return;
    setSorting(true);
    try {
      const res = await api.applyPlaylistSort({
        accountId: preview.accountId,
        playlistId: preview.playlistId,
        orderedTrackIds: preview.proposedOrder.map((t) => t.trackId),
      });
      onNotify(t('playlistPolish.sortSuccess', { count: res.reorderedCount }));
      await handleLoadPreview();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSorting(false);
    }
  };

  const toggleKind = (kind: VersionUpgradeKind) => {
    setSelectedKinds((prev) => {
      if (prev.includes(kind)) {
        return prev.length > 1 ? prev.filter((k) => k !== kind) : prev;
      }
      return [...prev, kind];
    });
  };

  const handleScanUpgrades = async () => {
    if (!accountId || !playlistId) return;
    setStartingScan(true);
    try {
      const started = await api.startPlaylistVersionUpgradeScan({
        accountId,
        playlistId,
        playlistName: currentPlaylist?.name,
        kinds: selectedKinds,
        maxTracks,
      });
      setUpgradeRuns((prev) => [started, ...prev.filter((r) => r.id !== started.id)]);
      setSelectedUpgradeRunId(started.id ?? null);
      onNotify(t('playlistPolish.upgradeScanStarted'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setStartingScan(false);
    }
  };

  const handleDeleteUpgradeRun = async (runId: string) => {
    try {
      await api.deletePlaylistUpgradeRun(runId);
      setUpgradeRuns((prev) => prev.filter((r) => r.id !== runId));
      if (selectedUpgradeRunId === runId) setSelectedUpgradeRunId(null);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleApplyUpgrades = async () => {
    if (!upgradeResult) return;
    const picked = upgradeResult.findings.filter((f) => selectedFindingIds.has(f.id));
    if (picked.length === 0) return;
    setApplyingUpgrades(true);
    try {
      const res = await api.applyPlaylistVersionUpgrades({
        accountId: upgradeResult.accountId,
        playlistId: upgradeResult.playlistId,
        runId: upgradeResult.id,
        replacements: picked.map((f) => ({
          oldTrackId: f.currentTrack.trackId,
          newTrackId: f.candidateTrack.trackId,
        })),
      });
      onNotify(t('playlistPolish.upgradeApplySuccess', { count: res.replacedCount }));
      const removedIds = new Set(picked.map((f) => f.id));
      setUpgradeRuns((prev) =>
        prev.map((r) =>
          r.id === upgradeResult.id
            ? { ...r, findings: r.findings.filter((f) => !removedIds.has(f.id)) }
            : r,
        ),
      );
      setSelectedFindingIds(new Set());
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setApplyingUpgrades(false);
    }
  };

  const renderKindPill = (kind: VersionUpgradeKind) => {
    if (kind === 'COMPILATION_TO_ALBUM') {
      return <Pill tone="info">{t('playlistPolish.kindCompilation')}</Pill>;
    }
    if (kind === 'LIVE_TO_STUDIO') {
      return <Pill tone="warning">{t('playlistPolish.kindLiveToStudio')}</Pill>;
    }
    return <Pill tone="success">{t('playlistPolish.kindRemaster')}</Pill>;
  };

  if (writableAccounts.length === 0) {
    return (
      <Card>
        <CardBody>
          <EmptyState
            icon={<Disc3 className="size-6" />}
            title={t('playlistPolish.noWritableTitle')}
            description={t('playlistPolish.noWritableDesc')}
          />
        </CardBody>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {/* Account & Playlist picker */}
      <Card>
        <CardBody className="space-y-3">
          <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
            <div className="md:col-span-4">
              <div className="text-xs text-slate-500 dark:text-zinc-400 mb-1">
                {t('playlistPolish.accountLabel')}
              </div>
              <Select
                size="sm"
                value={accountId}
                onChange={(e) => {
                  setAccountId(e.target.value);
                  setPreview(null);
                }}
              >
                {writableAccounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.displayName} · {getPlatformLabel(acc.platform, isEn)}
                  </option>
                ))}
              </Select>
            </div>

            <div className="md:col-span-5">
              <div className="text-xs text-slate-500 dark:text-zinc-400 mb-1">
                {t('playlistPolish.playlistLabel')}
              </div>
              {loadingPlaylists ? (
                <div className="h-9 px-3 rounded-lg border border-slate-200 dark:border-zinc-800 flex items-center text-xs text-slate-400">
                  <Loader2 className="size-3.5 animate-spin mr-1.5" />
                  {t('common.loading')}
                </div>
              ) : (
                <Select
                  size="sm"
                  value={playlistId}
                  onChange={(e) => {
                    setPlaylistId(e.target.value);
                    setPreview(null);
                  }}
                >
                  {playlists.map((pl) => (
                    <option key={pl.id} value={pl.id}>
                      {pl.name} ({pl.trackCount})
                    </option>
                  ))}
                </Select>
              )}
            </div>

            <div className="md:col-span-3 flex justify-end">
              {mode === 'polish' ? (
                <Button
                  variant="primary"
                  size="sm"
                  className="w-full md:w-auto"
                  disabled={!accountId || !playlistId || loadingPreview}
                  onClick={() => void handleLoadPreview()}
                >
                  {loadingPreview ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <ArrowUpDown className="size-3.5" />
                  )}
                  {t('playlistPolish.analyzeBtn')}
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  className="w-full md:w-auto"
                  disabled={!accountId || !playlistId || startingScan}
                  onClick={() => void handleScanUpgrades()}
                >
                  {startingScan ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="size-3.5" />
                  )}
                  {startingScan ? t('playlistPolish.scanningBtn') : t('playlistPolish.scanUpgradeBtn')}
                </Button>
              )}
            </div>
          </div>

          {mode === 'upgrade' && (
            <div className="flex items-center justify-between gap-3 flex-wrap pt-2 border-t border-slate-100 dark:border-zinc-800">
              <div className="flex items-center gap-1.5 flex-wrap">
                {UPGRADE_KIND_OPTIONS.map((opt) => {
                  const active = selectedKinds.includes(opt.value);
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => toggleKind(opt.value)}
                      className={cn(
                        'px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors cursor-pointer',
                        active
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-zinc-800 hover:border-blue-400',
                      )}
                    >
                      {t(opt.labelKey)}
                    </button>
                  );
                })}
              </div>
              <div className="w-[136px] shrink-0">
                <Select
                  size="sm"
                  value={String(maxTracks)}
                  onChange={(e) => setMaxTracks(Number(e.target.value))}
                >
                  <option value="50">{t('playlistPolish.scanLimitOption', { count: 50 })}</option>
                  <option value="100">{t('playlistPolish.scanLimitOption', { count: 100 })}</option>
                  <option value="200">{t('playlistPolish.scanLimitOption', { count: 200 })}</option>
                  <option value="0">{t('playlistPolish.scanLimitAll')}</option>
                </Select>
              </div>
            </div>
          )}
        </CardBody>
      </Card>

      {/* Mode 1: Polish (Deduplicate & Sort) */}
      {mode === 'polish' && preview && (
        <div className="space-y-4">
          {/* Duplicates card */}
          <Card>
            <CardHeader
              icon={<CopyMinus className="size-4 text-amber-600 dark:text-amber-400" />}
              title={t('playlistPolish.duplicatesTitle')}
              description={t('playlistPolish.duplicatesStats', {
                total: preview.totalTracks,
                dupes: preview.duplicateCount,
              })}
              action={
                preview.duplicateGroups.length > 0 ? (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={deduping || selectedDupKeys.size === 0 || !preview.canModify}
                    onClick={() => void handleDeduplicate()}
                  >
                    {deduping ? <Loader2 className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                    {t('playlistPolish.applyDedupBtn', { count: selectedDupKeys.size })}
                  </Button>
                ) : undefined
              }
            />
            {preview.duplicateGroups.length === 0 ? (
              <CardBody className="py-6 text-center text-sm text-emerald-600 dark:text-emerald-400 flex items-center justify-center gap-2">
                <CheckCircle2 className="size-4" />
                {t('playlistPolish.noDuplicates')}
              </CardBody>
            ) : (
              <div className="divide-y divide-slate-100 dark:divide-zinc-800">
                {preview.duplicateGroups.map((g) => {
                  const checked = selectedDupKeys.has(g.key);
                  return (
                    <label
                      key={g.key}
                      className="px-4 py-3 flex items-start gap-3 hover:bg-slate-50/70 dark:hover:bg-zinc-800/40 cursor-pointer"
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => {
                          setSelectedDupKeys((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(g.key);
                            else next.delete(g.key);
                            return next;
                          });
                        }}
                        className="mt-1 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                      />
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-medium text-slate-900 dark:text-zinc-100">
                            {g.title}
                          </span>
                          <span className="text-xs text-slate-500 dark:text-zinc-400">
                            {g.artists.join(' / ')}
                          </span>
                          <Pill tone="warning">
                            {t('playlistPolish.occurrencesBadge', { count: g.occurrences.length })}
                          </Pill>
                        </div>
                        <div className="text-xs text-slate-500 dark:text-zinc-400 flex flex-wrap gap-2">
                          {g.occurrences.map((occ) => (
                            <span
                              key={`${occ.trackId}-${occ.index}`}
                              className={cn(
                                'px-2 py-0.5 rounded border',
                                !occ.isDuplicateOccurrence
                                  ? 'border-emerald-200 dark:border-emerald-800 bg-emerald-50/60 dark:bg-emerald-950/30 text-emerald-700 dark:text-emerald-300'
                                  : 'border-rose-200 dark:border-rose-900 bg-rose-50/60 dark:bg-rose-950/30 text-rose-700 dark:text-rose-300 line-through',
                              )}
                            >
                              #{occ.index + 1} {occ.album || occ.title}
                            </span>
                          ))}
                        </div>
                      </div>
                    </label>
                  );
                })}
              </div>
            )}
          </Card>

          {/* Sort preview card */}
          <Card>
            <CardHeader
              icon={<ArrowUpDown className="size-4 text-blue-600 dark:text-blue-400" />}
              title={t('playlistPolish.sortTitle')}
              action={
                <div className="flex items-center gap-2 flex-wrap">
                  <div className="w-[152px] shrink-0">
                    <Select
                      size="sm"
                      value={sortBy}
                      onChange={(e) => {
                        const nextSort = e.target.value as PlaylistPolishSortBy;
                        setSortBy(nextSort);
                        void handleLoadPreview(nextSort);
                      }}
                    >
                      {SORT_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {t(opt.labelKey)}
                        </option>
                      ))}
                    </Select>
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={sorting || !preview.orderChanged || !preview.canModify}
                    onClick={() => void handleApplySort()}
                  >
                    {sorting ? <Loader2 className="size-3.5 animate-spin" /> : <Check className="size-3.5" />}
                    {t('playlistPolish.applySortBtn')}
                  </Button>
                </div>
              }
            />
            <div className="divide-y divide-slate-100 dark:divide-zinc-800 max-h-[380px] overflow-y-auto">
              {preview.proposedOrder.slice(0, 60).map((item, newIdx) => (
                <div
                  key={`${item.trackId}-${item.index}`}
                  className="px-4 py-2.5 flex items-center justify-between gap-3 text-xs"
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <span className="w-7 font-mono text-slate-400 dark:text-zinc-500 text-right shrink-0">
                      {String(newIdx + 1).padStart(2, '0')}
                    </span>
                    <span className="font-medium text-slate-800 dark:text-zinc-100 truncate">
                      {item.title}
                    </span>
                    <span className="text-slate-500 dark:text-zinc-400 truncate">
                      {item.artists.join(' / ')}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 text-slate-400 dark:text-zinc-500">
                    {item.releaseDate && <span>{item.releaseDate}</span>}
                    {item.durationMs && <span>{formatDuration(item.durationMs)}</span>}
                    {item.index !== newIdx && (
                      <Pill tone="info">
                        #{item.index + 1} → #{newIdx + 1}
                      </Pill>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </Card>
        </div>
      )}

      {/* Mode 2: Version Upgrade Audit (Persisted Background Runs) */}
      {mode === 'upgrade' && upgradeRuns.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          <span className="text-xs text-slate-500 dark:text-zinc-400 shrink-0">
            {t('playlistPolish.upgradeHistoryLabel')}
          </span>
          {upgradeRuns.map((run) => {
            const active = upgradeResult?.id === run.id;
            return (
              <button
                key={run.id}
                type="button"
                onClick={() => setSelectedUpgradeRunId(run.id ?? null)}
                className={cn(
                  'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium border transition-colors shrink-0 cursor-pointer',
                  active
                    ? 'bg-blue-600 text-white border-blue-600'
                    : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-zinc-800 hover:bg-slate-50 dark:hover:bg-zinc-800',
                )}
              >
                {run.status === 'RUNNING' && <Loader2 className="size-3 animate-spin" />}
                <span className="max-w-[140px] truncate">{run.playlistName}</span>
                <span className="opacity-80">
                  {run.status === 'RUNNING'
                    ? t('playlistPolish.runningTag')
                    : run.status === 'FAILED'
                      ? t('common.failed')
                      : run.findings.length}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {mode === 'upgrade' && upgradeResult && (
        <Card>
          <CardHeader
            icon={<Sparkles className="size-4 text-blue-600 dark:text-blue-400" />}
            title={
              <span className="inline-flex items-center gap-2 flex-wrap">
                <span>{upgradeResult.playlistName}</span>
                {upgradeResult.trigger === 'SCHEDULED' && (
                  <Pill tone="info">{t('common.scheduled')}</Pill>
                )}
                {upgradeResult.status === 'RUNNING' && (
                  <Pill tone="warning">
                    <Loader2 className="size-3 animate-spin" />
                    {t('playlistPolish.runningTag')}
                  </Pill>
                )}
              </span>
            }
            description={t('playlistPolish.upgradeResultStats', {
              scanned: upgradeResult.scannedCount,
              total: upgradeResult.totalTracks,
              found: upgradeResult.findings.length,
            })}
            action={
              <div className="flex items-center gap-2">
                {upgradeResult.status !== 'RUNNING' && upgradeResult.findings.length > 0 && (
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={applyingUpgrades || selectedFindingIds.size === 0}
                    onClick={() => void handleApplyUpgrades()}
                  >
                    {applyingUpgrades ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <Check className="size-3.5" />
                    )}
                    {t('playlistPolish.applyUpgradeBtn', { count: selectedFindingIds.size })}
                  </Button>
                )}
                {upgradeResult.id && (
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={() => void handleDeleteUpgradeRun(upgradeResult.id!)}
                    title={t('common.delete')}
                  >
                    <Trash2 className="size-3.5 text-slate-400 hover:text-rose-500" />
                  </Button>
                )}
              </div>
            }
          />
          {upgradeResult.status === 'RUNNING' ? (
            <CardBody className="py-12 text-center space-y-2">
              <Loader2 className="size-6 animate-spin text-blue-600 dark:text-blue-400 mx-auto" />
              <div className="text-sm font-medium text-slate-800 dark:text-zinc-100">
                {upgradeResult.progressMessage || t('playlistPolish.scanningBtn')}
              </div>
              <div className="text-xs text-slate-500 dark:text-zinc-400">
                {t('playlistPolish.backgroundRunningHint')}
              </div>
            </CardBody>
          ) : upgradeResult.status === 'FAILED' ? (
            <CardBody className="py-8 text-center text-sm text-rose-600 dark:text-rose-400">
              {upgradeResult.errorMessage || t('common.failed')}
            </CardBody>
          ) : upgradeResult.findings.length === 0 ? (
            <CardBody className="py-10 text-center text-sm text-emerald-600 dark:text-emerald-400 flex items-center justify-center gap-2">
              <CheckCircle2 className="size-4" />
              {t('playlistPolish.noUpgradeFindings')}
            </CardBody>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-zinc-800">
              {upgradeResult.findings.map((f) => {
                const checked = selectedFindingIds.has(f.id);
                return (
                  <label
                    key={f.id}
                    className="px-4 py-3.5 flex items-start gap-3 hover:bg-slate-50/70 dark:hover:bg-zinc-800/40 cursor-pointer"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        setSelectedFindingIds((prev) => {
                          const next = new Set(prev);
                          if (e.target.checked) next.add(f.id);
                          else next.delete(f.id);
                          return next;
                        });
                      }}
                      className="mt-1 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="flex items-center gap-2 flex-wrap">
                        {renderKindPill(f.kind)}
                        <Pill tone="neutral">{Math.round(f.score * 100)}%</Pill>
                        <span className="text-xs text-slate-500 dark:text-zinc-400">{f.reason}</span>
                      </div>

                      <div className="grid grid-cols-1 md:grid-cols-11 gap-2 items-center">
                        <div className="md:col-span-5 p-2.5 rounded-lg border border-slate-200 dark:border-zinc-800 bg-slate-50/60 dark:bg-zinc-900/50">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-xs font-medium text-slate-800 dark:text-zinc-200 truncate">
                              {f.currentTrack.title}
                            </span>
                            <VersionBadge version={f.currentVersionType} />
                          </div>
                          <div className="text-xs text-slate-500 dark:text-zinc-400 truncate mt-0.5">
                            {f.currentTrack.artists.join(' / ')}
                            {f.currentTrack.album ? ` · ${f.currentTrack.album}` : ''}
                          </div>
                        </div>

                        <div className="md:col-span-1 flex justify-center text-slate-400">
                          <ArrowRight className="size-4" />
                        </div>

                        <div className="md:col-span-5 p-2.5 rounded-lg border border-emerald-200 dark:border-emerald-900 bg-emerald-50/40 dark:bg-emerald-950/20">
                          <div className="flex items-center gap-1.5 flex-wrap">
                            <span className="text-xs font-medium text-emerald-900 dark:text-emerald-200 truncate">
                              {f.candidateTrack.title}
                            </span>
                            <VersionBadge version={f.candidateVersionType} />
                          </div>
                          <div className="text-xs text-emerald-700/80 dark:text-emerald-300/80 truncate mt-0.5">
                            {f.candidateTrack.artists.join(' / ')}
                            {f.candidateTrack.album ? ` · ${f.candidateTrack.album}` : ''}
                          </div>
                        </div>
                      </div>
                    </div>
                  </label>
                );
              })}
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
