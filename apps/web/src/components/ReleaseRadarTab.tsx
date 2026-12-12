import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  Bell,
  BookmarkPlus,
  Calendar,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Disc3,
  ExternalLink,
  Loader2,
  Music2,
  Pause,
  Pin,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Save,
  Settings2,
  Trash2,
  X,
} from 'lucide-react';
import type {
  DailyDiscoveryTargetMode,
  Platform,
  PlatformAccountDto,
  PlaylistSummary,
  ReleaseRadarConfigDto,
  ReleaseRadarRunDto,
  ReleaseRadarTrackDto,
} from '@tunesync/shared';
import { api } from '../api';
import { PlatformBadge, formatDuration, getPlatformLabel } from './Badges';
import { Button, Card, CardBody, CardHeader, EmptyState, Input, Modal, Pill, Select, cn } from './ui';
import { useI18n, type TranslationKey } from '../lib/i18n';

interface ReleaseRadarTabProps {
  accounts: PlatformAccountDto[];
  onNotify: (msg: string, isError?: boolean) => void;
}

function isWritableMusicAccount(acc: PlatformAccountDto): boolean {
  if (acc.platform === 'bilibili' || acc.platform === 'youtube') return false;
  if (acc.authMode === 'public_only') return false;
  return true;
}

function getPlatformExternalUrl(platform: Platform, trackId: string, url?: string): string | null {
  if (url) return url;
  if (platform === 'qqmusic') return `https://y.qq.com/n/ryqq/songDetail/${trackId}`;
  if (platform === 'spotify') return `https://open.spotify.com/track/${trackId}`;
  if (platform === 'deezer') return `https://www.deezer.com/track/${trackId}`;
  if (platform === 'netease') return `https://music.163.com/#/song?id=${trackId}`;
  if (platform === 'tidal') return `https://tidal.com/browse/track/${trackId}`;
  if (platform === 'youtube_music') return `https://music.youtube.com/watch?v=${trackId}`;
  return null;
}

function formatDateTime(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const WEEKDAY_OPTIONS: Array<{ value: number; labelKey: TranslationKey }> = [
  { value: 5, labelKey: 'releaseRadar.weekdayFri' },
  { value: 6, labelKey: 'releaseRadar.weekdaySat' },
  { value: 0, labelKey: 'releaseRadar.weekdaySun' },
  { value: 1, labelKey: 'releaseRadar.weekdayMon' },
  { value: 2, labelKey: 'releaseRadar.weekdayTue' },
  { value: 3, labelKey: 'releaseRadar.weekdayWed' },
  { value: 4, labelKey: 'releaseRadar.weekdayThu' },
];

export function ReleaseRadarTab({ accounts, onNotify }: ReleaseRadarTabProps) {
  const { t, isEn } = useI18n();
  const [loading, setLoading] = useState(true);
  const [scanning, setScanning] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [onlyNewInLibrary, setOnlyNewInLibrary] = useState(false);

  const [config, setConfig] = useState<(ReleaseRadarConfigDto & { nextRunAt: number | null }) | null>(null);
  const [history, setHistory] = useState<ReleaseRadarRunDto[]>([]);
  const [selectedRun, setSelectedRun] = useState<ReleaseRadarRunDto | null>(null);

  // Target creation state
  const [createAccountId, setCreateAccountId] = useState('');
  const [createName, setCreateName] = useState('');
  const [createMode, setCreateMode] = useState<DailyDiscoveryTargetMode>('replace');
  const [creatingTarget, setCreatingTarget] = useState(false);

  // Audio preview
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playingTrackId, setPlayingTrackId] = useState<string | null>(null);

  // Save track modal
  const [saveTrack, setSaveTrack] = useState<ReleaseRadarTrackDto | null>(null);
  const [saveAccountId, setSaveAccountId] = useState('');
  const [savePlaylists, setSavePlaylists] = useState<PlaylistSummary[]>([]);
  const [savePlaylistId, setSavePlaylistId] = useState('');
  const [loadingSavePlaylists, setLoadingSavePlaylists] = useState(false);
  const [savingTrack, setSavingTrack] = useState(false);

  const writableAccounts = useMemo(() => accounts.filter(isWritableMusicAccount), [accounts]);

  useEffect(() => {
    if (writableAccounts.length > 0) {
      if (!createAccountId) setCreateAccountId(writableAccounts[0]!.id);
      if (!saveAccountId) setSaveAccountId(writableAccounts[0]!.id);
    }
  }, [writableAccounts, createAccountId, saveAccountId]);

  const stopPreview = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.src = '';
    }
    setPlayingTrackId(null);
  }, []);

  useEffect(() => () => stopPreview(), [stopPreview]);

  const togglePreview = useCallback(
    (track: ReleaseRadarTrackDto) => {
      if (!track.previewUrl) return;
      if (playingTrackId === track.id) {
        stopPreview();
        return;
      }
      if (!audioRef.current) {
        audioRef.current = new Audio();
        audioRef.current.onended = () => setPlayingTrackId(null);
      }
      audioRef.current.src = track.previewUrl;
      void audioRef.current.play().catch(() => setPlayingTrackId(null));
      setPlayingTrackId(track.id);
    },
    [playingTrackId, stopPreview],
  );

  const loadAll = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [cfgRes, latestRes] = await Promise.all([
        api.getReleaseRadarConfig(),
        api.getReleaseRadarLatest(10),
      ]);
      setConfig(cfgRes);
      setHistory(latestRes.history);
      setSelectedRun((prev) => {
        if (prev) {
          const found = latestRes.history.find((h) => h.id === prev.id);
          if (found) return found;
        }
        return latestRes.latest;
      });
    } catch (err) {
      if (!silent) onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      if (!silent) setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const hasRunningRadar = useMemo(
    () => history.some((h) => h.status === 'RUNNING'),
    [history],
  );

  useEffect(() => {
    if (!hasRunningRadar) return;
    const timer = window.setInterval(() => {
      void loadAll(true);
    }, 2500);
    return () => window.clearInterval(timer);
  }, [hasRunningRadar, loadAll]);

  useEffect(() => {
    if (!saveTrack || !saveAccountId) return;
    let cancelled = false;
    setLoadingSavePlaylists(true);
    api
      .getPlaylists(saveAccountId)
      .then((list) => {
        if (cancelled) return;
        const editable = list.filter((p) => p.editable !== false);
        setSavePlaylists(editable);
        setSavePlaylistId(editable[0]?.id ?? '');
      })
      .catch(() => {
        if (!cancelled) {
          setSavePlaylists([]);
          setSavePlaylistId('');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingSavePlaylists(false);
      });
    return () => {
      cancelled = true;
    };
  }, [saveTrack, saveAccountId]);

  const handleScan = async (pushToTargets: boolean) => {
    setScanning(true);
    try {
      const started = await api.startReleaseRadarScan({
        windowDays: config?.windowDays,
        artistLimit: config?.artistLimit,
        pushToTargets,
        notify: pushToTargets && Boolean(config?.notifyOnNew),
      });
      setHistory((prev) => [started, ...prev.filter((r) => r.id !== started.id)]);
      setSelectedRun(started);
      onNotify(t('releaseRadar.scanStarted'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setScanning(false);
    }
  };

  const handleDeleteRun = async (runId: string) => {
    try {
      await api.deleteReleaseRadarRun(runId);
      setHistory((prev) => {
        const next = prev.filter((r) => r.id !== runId);
        setSelectedRun((cur) => (cur?.id === runId ? (next[0] ?? null) : cur));
        return next;
      });
      onNotify(t('releaseRadar.runDeleted'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleDeleteTrack = async (track: ReleaseRadarTrackDto) => {
    if (!selectedRun) return;
    try {
      const updated = await api.deleteReleaseRadarTrack(selectedRun.id, track.id);
      setSelectedRun(updated);
      setHistory((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
      onNotify(t('releaseRadar.trackDeleted', { title: track.title }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleBlockSeedArtist = async (track: ReleaseRadarTrackDto) => {
    if (!selectedRun) return;
    const artist = track.seedArtist || track.artists[0];
    if (!artist) return;
    try {
      await api.toggleDailyDiscoveryBlockArtist(artist, true);
      const updated = await api.removeReleaseRadarArtistFromRun(selectedRun.id, artist);
      setSelectedRun(updated);
      setHistory((prev) => prev.map((r) => (r.id === updated.id ? updated : r)));
      onNotify(t('releaseRadar.artistBlocked', { artist }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleSaveConfig = async (patch?: Partial<ReleaseRadarConfigDto>) => {
    if (!config) return;
    setSavingConfig(true);
    try {
      const payload = patch ?? {
        enabled: config.enabled,
        frequency: config.frequency,
        dayOfWeek: config.dayOfWeek,
        timeOfDay: config.timeOfDay,
        windowDays: config.windowDays,
        artistLimit: config.artistLimit,
        includeSingles: config.includeSingles,
        includeAlbums: config.includeAlbums,
        notifyOnNew: config.notifyOnNew,
        targets: config.targets,
      };
      const updated = await api.updateReleaseRadarConfig(payload);
      setConfig(updated);
      onNotify(t('releaseRadar.configSaved'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingConfig(false);
    }
  };

  const handleCreateTarget = async () => {
    if (!createAccountId) return;
    setCreatingTarget(true);
    try {
      const res = await api.createReleaseRadarTarget({
        accountId: createAccountId,
        name: createName.trim() || undefined,
        mode: createMode,
      });
      setConfig((prev) => (prev ? { ...res.config, nextRunAt: prev.nextRunAt } : null));
      setCreateName('');
      onNotify(t('releaseRadar.targetCreated', { name: res.target.playlistName }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCreatingTarget(false);
    }
  };

  const handleRemoveTarget = async (accountId: string, playlistId: string) => {
    if (!config) return;
    await handleSaveConfig({
      targets: config.targets.filter(
        (tg) => !(tg.accountId === accountId && tg.playlistId === playlistId),
      ),
    });
  };

  const handleConfirmSaveTrack = async () => {
    if (!saveTrack || !selectedRun || !saveAccountId || !savePlaylistId) return;
    setSavingTrack(true);
    try {
      const pl = savePlaylists.find((p) => p.id === savePlaylistId);
      const res = await api.saveReleaseRadarTrack(saveTrack.id, {
        runId: selectedRun.id,
        accountId: saveAccountId,
        playlistId: savePlaylistId,
        playlistName: pl?.name,
      });
      setSelectedRun((prev) =>
        prev
          ? {
              ...prev,
              tracks: prev.tracks.map((tr) => (tr.id === saveTrack.id ? res.track : tr)),
            }
          : prev,
      );
      setSaveTrack(null);
      onNotify(t('releaseRadar.savedToPlaylist', { playlist: pl?.name ?? savePlaylistId }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingTrack(false);
    }
  };

  const visibleTracks = useMemo(() => {
    const list = selectedRun?.tracks ?? [];
    if (!onlyNewInLibrary) return list;
    return list.filter((tr) => !tr.inLibrary);
  }, [selectedRun, onlyNewInLibrary]);

  const renderReleaseTypeBadge = (type: ReleaseRadarTrackDto['releaseType']) => {
    if (type === 'album') return <Pill tone="info">{t('releaseRadar.typeAlbum')}</Pill>;
    if (type === 'ep') return <Pill tone="warning">{t('releaseRadar.typeEp')}</Pill>;
    return <Pill tone="neutral">{t('releaseRadar.typeSingle')}</Pill>;
  };

  if (loading && !config) {
    return (
      <div className="py-16 flex items-center justify-center text-slate-400 dark:text-zinc-500">
        <Loader2 className="size-5 animate-spin mr-2" />
        {t('common.loading')}
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {/* Control bar */}
      <Card>
        <CardBody className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="w-[116px] shrink-0">
              <Select
                size="sm"
                value={String(config?.windowDays ?? 30)}
                disabled={scanning || savingConfig}
                onChange={(e) => {
                  const windowDays = Number(e.target.value);
                  setConfig((prev) => (prev ? { ...prev, windowDays } : prev));
                  void handleSaveConfig({ windowDays });
                }}
              >
                <option value="14">{t('releaseRadar.window14')}</option>
                <option value="30">{t('releaseRadar.window30')}</option>
                <option value="60">{t('releaseRadar.window60')}</option>
              </Select>
            </div>
            <div className="w-[128px] shrink-0">
              <Select
                size="sm"
                value={String(config?.artistLimit ?? 30)}
                disabled={scanning || savingConfig}
                onChange={(e) => {
                  const artistLimit = Number(e.target.value);
                  setConfig((prev) => (prev ? { ...prev, artistLimit } : prev));
                  void handleSaveConfig({ artistLimit });
                }}
              >
                <option value="15">{t('releaseRadar.artistLimitOption', { count: 15 })}</option>
                <option value="30">{t('releaseRadar.artistLimitOption', { count: 30 })}</option>
                <option value="50">{t('releaseRadar.artistLimitOption', { count: 50 })}</option>
              </Select>
            </div>
            <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-zinc-300 cursor-pointer select-none px-2 py-1 rounded-md hover:bg-slate-100 dark:hover:bg-zinc-800">
              <input
                type="checkbox"
                checked={onlyNewInLibrary}
                onChange={(e) => setOnlyNewInLibrary(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              {t('releaseRadar.onlyUncollected')}
            </label>
          </div>

          <div className="flex items-center gap-2 flex-wrap">
            <Button
              variant="secondary"
              size="sm"
              onClick={() => setShowSettings((v) => !v)}
            >
              <Settings2 className="size-3.5" />
              {t('releaseRadar.scheduleAndTargets')}
              {config?.targets.length ? ` (${config.targets.length})` : ''}
              {showSettings ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={scanning}
              onClick={() => void handleScan(false)}
            >
              {scanning ? <Loader2 className="size-3.5 animate-spin" /> : <Radio className="size-3.5" />}
              {scanning ? t('releaseRadar.scanning') : t('releaseRadar.scanOnly')}
            </Button>
            <Button
              variant="primary"
              size="sm"
              disabled={scanning}
              onClick={() => void handleScan(true)}
            >
              {scanning ? <Loader2 className="size-3.5 animate-spin" /> : <RefreshCw className="size-3.5" />}
              {t('releaseRadar.scanAndPush')}
            </Button>
          </div>
        </CardBody>
      </Card>

      {/* Collapsible schedule & push target settings */}
      {showSettings && config && (
        <Card>
          <CardHeader
            icon={<Settings2 className="size-4 text-blue-600 dark:text-blue-400" />}
            title={t('releaseRadar.scheduleAndTargets')}
            action={
              config.nextRunAt ? (
                <Pill tone="info">
                  <Clock className="size-3" />
                  {t('releaseRadar.nextRun', { time: formatDateTime(config.nextRunAt) })}
                </Pill>
              ) : undefined
            }
          />
          <CardBody className="space-y-5">
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3">
              <label className="flex items-center gap-2 text-sm text-slate-700 dark:text-zinc-200 cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.enabled}
                  onChange={(e) => setConfig({ ...config, enabled: e.target.checked })}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                {t('releaseRadar.enableSchedule')}
              </label>

              <div>
                <div className="text-xs text-slate-500 dark:text-zinc-400 mb-1">
                  {t('releaseRadar.frequency')}
                </div>
                <Select
                  size="sm"
                  value={config.frequency}
                  onChange={(e) =>
                    setConfig({ ...config, frequency: e.target.value as 'daily' | 'weekly' })
                  }
                >
                  <option value="weekly">{t('releaseRadar.frequencyWeekly')}</option>
                  <option value="daily">{t('releaseRadar.frequencyDaily')}</option>
                </Select>
              </div>

              {config.frequency === 'weekly' && (
                <div>
                  <div className="text-xs text-slate-500 dark:text-zinc-400 mb-1">
                    {t('releaseRadar.dayOfWeek')}
                  </div>
                  <Select
                    size="sm"
                    value={String(config.dayOfWeek)}
                    onChange={(e) => setConfig({ ...config, dayOfWeek: Number(e.target.value) })}
                  >
                    {WEEKDAY_OPTIONS.map((w) => (
                      <option key={w.value} value={String(w.value)}>
                        {t(w.labelKey)}
                      </option>
                    ))}
                  </Select>
                </div>
              )}

              <div>
                <div className="text-xs text-slate-500 dark:text-zinc-400 mb-1">
                  {t('releaseRadar.timeOfDay')}
                </div>
                <Input
                  type="time"
                  value={config.timeOfDay}
                  onChange={(e) => setConfig({ ...config, timeOfDay: e.target.value })}
                />
              </div>
            </div>

            <div className="flex items-center gap-4 flex-wrap">
              <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.includeSingles}
                  onChange={(e) => setConfig({ ...config, includeSingles: e.target.checked })}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                {t('releaseRadar.includeSingles')}
              </label>
              <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.includeAlbums}
                  onChange={(e) => setConfig({ ...config, includeAlbums: e.target.checked })}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                {t('releaseRadar.includeAlbums')}
              </label>
              <label className="inline-flex items-center gap-1.5 text-xs text-slate-600 dark:text-zinc-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={config.notifyOnNew}
                  onChange={(e) => setConfig({ ...config, notifyOnNew: e.target.checked })}
                  className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                <Bell className="size-3.5 text-slate-400" />
                {t('releaseRadar.notifyOnNew')}
              </label>
              <div className="ml-auto">
                <Button
                  variant="primary"
                  size="sm"
                  disabled={savingConfig}
                  onClick={() => void handleSaveConfig()}
                >
                  {savingConfig ? <Loader2 className="size-3.5 animate-spin" /> : <Save className="size-3.5" />}
                  {t('dailyDiscovery.saveConfig')}
                </Button>
              </div>
            </div>

            {/* Push targets */}
            <div className="border-t border-slate-200/70 dark:border-zinc-800 pt-4 space-y-3">
              <div className="text-xs font-medium text-slate-700 dark:text-zinc-300">
                {t('releaseRadar.targetsTitle')}
              </div>
              {config.targets.length > 0 && (
                <div className="space-y-2">
                  {config.targets.map((tg) => (
                    <div
                      key={`${tg.accountId}:${tg.playlistId}`}
                      className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-900/50"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <PlatformBadge platform={tg.platform} />
                        <span className="text-sm font-medium text-slate-800 dark:text-zinc-100 truncate">
                          {tg.playlistName}
                        </span>
                        <Pill tone="neutral">
                          {tg.mode === 'append'
                            ? t('dailyDiscovery.modeAppend')
                            : t('dailyDiscovery.modeReplace')}
                        </Pill>
                      </div>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void handleRemoveTarget(tg.accountId, tg.playlistId)}
                      >
                        <Trash2 className="size-3.5 text-rose-500" />
                      </Button>
                    </div>
                  ))}
                </div>
              )}

              {writableAccounts.length > 0 && (
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2 items-center">
                  <Select
                    size="sm"
                    value={createAccountId}
                    onChange={(e) => setCreateAccountId(e.target.value)}
                  >
                    {writableAccounts.map((acc) => (
                      <option key={acc.id} value={acc.id}>
                        {acc.displayName} · {getPlatformLabel(acc.platform, isEn)}
                      </option>
                    ))}
                  </Select>
                  <Input
                    value={createName}
                    onChange={(e) => setCreateName(e.target.value)}
                    placeholder={t('releaseRadar.defaultPlaylistName')}
                  />
                  <Select
                    size="sm"
                    value={createMode}
                    onChange={(e) => setCreateMode(e.target.value as DailyDiscoveryTargetMode)}
                  >
                    <option value="replace">{t('dailyDiscovery.modeReplace')}</option>
                    <option value="append">{t('dailyDiscovery.modeAppend')}</option>
                  </Select>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={creatingTarget || !createAccountId}
                    onClick={() => void handleCreateTarget()}
                  >
                    {creatingTarget ? <Loader2 className="size-3.5 animate-spin" /> : <Plus className="size-3.5" />}
                    {t('releaseRadar.createTargetBtn')}
                  </Button>
                </div>
              )}
            </div>
          </CardBody>
        </Card>
      )}

      {/* History selector strip */}
      {history.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          <span className="text-xs text-slate-500 dark:text-zinc-400 shrink-0">
            {t('releaseRadar.historyLabel')}
          </span>
          {history.map((run) => {
            const active = selectedRun?.id === run.id;
            return (
              <div
                key={run.id}
                className={cn(
                  'inline-flex items-center rounded-full text-xs font-medium border transition-colors shrink-0',
                  active
                    ? 'bg-blue-600 text-white border-blue-600'
                    : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-zinc-800 hover:bg-slate-50 dark:hover:bg-zinc-800',
                )}
              >
                <button
                  type="button"
                  onClick={() => setSelectedRun(run)}
                  className="pl-2.5 pr-1.5 py-1 inline-flex items-center gap-1 cursor-pointer"
                >
                  {run.status === 'RUNNING' && <Loader2 className="size-3 animate-spin" />}
                  <span>
                    {formatDateTime(run.scannedAt)} · {run.status === 'RUNNING' ? t('playlistPolish.runningTag') : run.trackCount}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => void handleDeleteRun(run.id)}
                  title={t('common.delete')}
                  aria-label={t('common.delete')}
                  className={cn(
                    'pr-2 pl-0.5 py-1 cursor-pointer opacity-70 hover:opacity-100',
                    active ? 'text-white' : 'text-slate-400 hover:text-rose-500',
                  )}
                >
                  <X className="size-3" />
                </button>
              </div>
            );
          })}
        </div>
      )}

      {/* Track list */}
      {!selectedRun ? (
        <Card>
          <CardBody>
            <EmptyState
              icon={<Radio className="size-6" />}
              title={t('releaseRadar.emptyTitle')}
              description={t('releaseRadar.emptyDesc')}
              action={
                <Button variant="primary" size="sm" disabled={scanning} onClick={() => void handleScan(false)}>
                  {scanning ? <Loader2 className="size-3.5 animate-spin" /> : <Radio className="size-3.5" />}
                  {t('releaseRadar.scanOnly')}
                </Button>
              }
            />
          </CardBody>
        </Card>
      ) : (
        <Card>
          <CardHeader
            icon={<Disc3 className="size-4 text-blue-600 dark:text-blue-400" />}
            title={t('releaseRadar.latestTitle')}
            description={t('releaseRadar.summaryStats', {
              artists: selectedRun.scannedArtists,
              releases: selectedRun.releaseCount,
              tracks: visibleTracks.length,
            })}
            action={
              <div className="flex items-center gap-2 flex-wrap">
                <Pill tone="neutral">
                  <Calendar className="size-3" />
                  {t('releaseRadar.windowBadge', { days: selectedRun.windowDays })}
                </Pill>
                <span className="text-xs text-slate-400 dark:text-zinc-500">
                  {formatDateTime(selectedRun.scannedAt)}
                </span>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => void handleDeleteRun(selectedRun.id)}
                  title={t('common.delete')}
                >
                  <Trash2 className="size-3.5 text-slate-400 hover:text-rose-500" />
                </Button>
              </div>
            }
          />
          {selectedRun.pushedTargets.length > 0 && (
            <div className="px-5 py-2.5 bg-slate-50/70 dark:bg-zinc-950/60 border-b border-slate-100 dark:border-zinc-800 flex items-center gap-2 flex-wrap">
              {selectedRun.pushedTargets.map((pt) => (
                <Pill
                  key={`${pt.accountId}:${pt.playlistId}`}
                  tone={pt.status === 'FAILED' ? 'error' : pt.status === 'PARTIAL' ? 'warning' : 'success'}
                >
                  {pt.playlistName}: +{pt.addedCount}
                </Pill>
              ))}
            </div>
          )}

          {selectedRun.status === 'RUNNING' ? (
            <CardBody className="py-12 text-center space-y-2">
              <Loader2 className="size-6 animate-spin text-blue-600 dark:text-blue-400 mx-auto" />
              <div className="text-sm font-medium text-slate-800 dark:text-zinc-100">
                {selectedRun.progressMessage || t('releaseRadar.scanning')}
              </div>
              <div className="text-xs text-slate-500 dark:text-zinc-400">
                {t('playlistPolish.backgroundRunningHint')}
              </div>
            </CardBody>
          ) : selectedRun.status === 'FAILED' ? (
            <CardBody className="py-8 text-center text-sm text-rose-600 dark:text-rose-400">
              {selectedRun.errorMessage || t('common.failed')}
            </CardBody>
          ) : visibleTracks.length === 0 ? (
            <CardBody>
              <EmptyState
                icon={<Music2 className="size-6" />}
                title={t('releaseRadar.noTracksTitle')}
                description={t('releaseRadar.noTracksDesc')}
              />
            </CardBody>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-zinc-800/80">
              {visibleTracks.map((tr) => {
                const isPlaying = playingTrackId === tr.id;
                const linkEntries = Object.entries(tr.platformLinks ?? {}) as Array<
                  [Platform, { trackId: string; url?: string }]
                >;
                return (
                  <div
                    key={tr.id}
                    className="px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-3 hover:bg-slate-50/80 dark:hover:bg-zinc-800/40 transition-colors"
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <div className="relative size-11 rounded-lg overflow-hidden bg-slate-100 dark:bg-zinc-800 shrink-0 flex items-center justify-center">
                        {tr.coverUrl ? (
                          <img
                            src={tr.coverUrl}
                            alt={tr.album || tr.title}
                            className="size-full object-cover"
                            loading="lazy"
                          />
                        ) : (
                          <Music2 className="size-4 text-slate-400" />
                        )}
                        {tr.previewUrl && (
                          <button
                            type="button"
                            onClick={() => togglePreview(tr)}
                            className="absolute inset-0 bg-black/45 flex items-center justify-center text-white opacity-0 hover:opacity-100 focus:opacity-100 transition-opacity"
                          >
                            {isPlaying ? <Pause className="size-4" /> : <Play className="size-4" />}
                          </button>
                        )}
                      </div>

                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-sm font-medium text-slate-900 dark:text-zinc-100 truncate">
                            {tr.title}
                          </span>
                          {renderReleaseTypeBadge(tr.releaseType)}
                          <Pill tone="neutral">{tr.releaseDate}</Pill>
                          {tr.seedArtistPinned ? (
                            <Pill tone="info">
                              <Pin className="size-3" />
                              {t('releaseRadar.pinnedArtistBadge')}
                            </Pill>
                          ) : tr.seedArtistTrackCount ? (
                            <Pill tone="neutral">
                              {t('releaseRadar.artistDepthBadge', { count: tr.seedArtistTrackCount })}
                            </Pill>
                          ) : null}
                          {tr.inLibrary && (
                            <Pill tone="success">
                              <Check className="size-3" />
                              {t('releaseRadar.inLibrary')}
                            </Pill>
                          )}
                        </div>
                        <div className="text-xs text-slate-500 dark:text-zinc-400 truncate mt-0.5">
                          {tr.artists.join(' / ')}
                          {tr.album ? ` · ${tr.album}` : ''}
                          {tr.durationMs ? ` · ${formatDuration(tr.durationMs)}` : ''}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 flex-wrap shrink-0">
                      {linkEntries.map(([platform, link]) => {
                        const url = getPlatformExternalUrl(platform, link.trackId, link.url);
                        if (!url) return null;
                        return (
                          <a
                            key={platform}
                            href={url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-xs border border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800 transition-colors"
                          >
                            <ExternalLink className="size-3" />
                            {platform === 'qqmusic' ? 'QQ' : platform}
                          </a>
                        );
                      })}
                      {writableAccounts.length > 0 && (
                        <Button
                          variant={tr.savedToPlaylists.length > 0 ? 'secondary' : 'primary'}
                          size="sm"
                          onClick={() => setSaveTrack(tr)}
                        >
                          {tr.savedToPlaylists.length > 0 ? (
                            <Check className="size-3.5 text-emerald-500" />
                          ) : (
                            <BookmarkPlus className="size-3.5" />
                          )}
                          {tr.savedToPlaylists.length > 0
                            ? t('releaseRadar.savedBtn')
                            : t('releaseRadar.saveBtn')}
                        </Button>
                      )}
                      <Button
                        variant="ghost"
                        size="xs"
                        iconOnly
                        onClick={() => void handleBlockSeedArtist(tr)}
                        title={t('releaseRadar.blockArtistBtn', { artist: tr.seedArtist })}
                        aria-label={t('releaseRadar.blockArtistBtn', { artist: tr.seedArtist })}
                      >
                        <Ban className="size-3.5 text-slate-400 hover:text-amber-600" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        iconOnly
                        onClick={() => void handleDeleteTrack(tr)}
                        title={t('releaseRadar.deleteTrackBtn')}
                        aria-label={t('releaseRadar.deleteTrackBtn')}
                      >
                        <Trash2 className="size-3.5 text-slate-400 hover:text-rose-500" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      )}

      {/* Save track to playlist modal */}
      <Modal
        open={Boolean(saveTrack)}
        onClose={() => setSaveTrack(null)}
        title={t('releaseRadar.saveModalTitle')}
      >
        {saveTrack && (
          <div className="space-y-4">
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-zinc-800/60 text-sm">
              <div className="font-medium text-slate-900 dark:text-zinc-100">{saveTrack.title}</div>
              <div className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                {saveTrack.artists.join(' / ')}
                {saveTrack.album ? ` · ${saveTrack.album}` : ''}
              </div>
            </div>

            <div className="space-y-3">
              <div>
                <div className="text-xs text-slate-500 dark:text-zinc-400 mb-1">
                  {t('releaseRadar.targetAccount')}
                </div>
                <Select
                  size="sm"
                  value={saveAccountId}
                  onChange={(e) => setSaveAccountId(e.target.value)}
                >
                  {writableAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.displayName} · {getPlatformLabel(acc.platform, isEn)}
                    </option>
                  ))}
                </Select>
              </div>

              <div>
                <div className="text-xs text-slate-500 dark:text-zinc-400 mb-1">
                  {t('releaseRadar.targetPlaylist')}
                </div>
                {loadingSavePlaylists ? (
                  <div className="text-xs text-slate-400 py-2 flex items-center gap-1.5">
                    <Loader2 className="size-3.5 animate-spin" />
                    {t('common.loading')}
                  </div>
                ) : (
                  <Select
                    size="sm"
                    value={savePlaylistId}
                    onChange={(e) => setSavePlaylistId(e.target.value)}
                  >
                    {savePlaylists.map((pl) => (
                      <option key={pl.id} value={pl.id}>
                        {pl.name} ({pl.trackCount})
                      </option>
                    ))}
                  </Select>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="secondary" size="sm" onClick={() => setSaveTrack(null)}>
                {t('common.cancel')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={savingTrack || !saveAccountId || !savePlaylistId}
                onClick={() => void handleConfirmSaveTrack()}
              >
                {savingTrack ? <Loader2 className="size-3.5 animate-spin" /> : <BookmarkPlus className="size-3.5" />}
                {t('releaseRadar.confirmSave')}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
