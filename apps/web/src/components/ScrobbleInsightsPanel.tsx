import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  CheckCircle2,
  Disc3,
  ExternalLink,
  Headphones,
  ListMusic,
  Mic2,
  Play,
  PlugZap,
  RefreshCw,
  Settings2,
  Sparkles,
} from 'lucide-react';
import {
  isVideoPlatform,
  type PlatformAccountDto,
  type PlaylistSummary,
  type ScrobbleOverviewDto,
  type ScrobbleProvider,
  type ScrobbleRange,
  type ScrobbleSettingsDto,
  type ScrobbleSyncPlaylistResultDto,
  type VideoMatchOptions,
} from '@tunesync/shared';
import { api } from '../api';
import { useI18n } from '../lib/i18n';
import { getPlatformLabel } from './Badges';
import { EChartBox, useIsDarkTheme, type TelemetryChartOption } from './EChartBox';
import { PlatformLogo } from './PlatformLogos';
import {
  DEFAULT_VIDEO_MATCH_OPTIONS,
  VideoMatchOptionsPanel,
} from './VideoMatchOptionsPanel';
import {
  AlertBanner,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  FormField,
  Input,
  Modal,
  Pill,
  SegmentedControl,
  Select,
  StatCard,
  type SelectOption,
} from './ui';

interface ScrobbleInsightsPanelProps {
  accounts: PlatformAccountDto[];
  onNotify: (msg: string, isError?: boolean) => void;
}

const CREATE_NEW_PLAYLIST_VALUE = '__create_new__';

export function ScrobbleInsightsPanel({ accounts, onNotify }: ScrobbleInsightsPanelProps) {
  const { t, isEn } = useI18n();
  const isDark = useIsDarkTheme();

  const [settings, setSettings] = useState<ScrobbleSettingsDto | null>(null);
  const [configExpanded, setConfigExpanded] = useState(false);

  const [provider, setProvider] = useState<ScrobbleProvider>('listenbrainz');
  const [lbUsername, setLbUsername] = useState('');
  const [lbToken, setLbToken] = useState('');
  const [lfmUsername, setLfmUsername] = useState('');
  const [lfmApiKey, setLfmApiKey] = useState('');
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);

  const [range, setRange] = useState<ScrobbleRange>('1month');
  const [overview, setOverview] = useState<ScrobbleOverviewDto | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);

  // Sync playlist modal state
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [syncRange, setSyncRange] = useState<ScrobbleRange>('1month');
  const [syncLimit, setSyncLimit] = useState<number>(30);
  const [targetAccountId, setTargetAccountId] = useState('');
  const [targetPlaylists, setTargetPlaylists] = useState<PlaylistSummary[]>([]);
  const [loadingPlaylists, setLoadingPlaylists] = useState(false);
  const [targetPlaylistId, setTargetPlaylistId] = useState(CREATE_NEW_PLAYLIST_VALUE);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [videoOptions, setVideoOptions] = useState<VideoMatchOptions>(DEFAULT_VIDEO_MATCH_OPTIONS);
  const [syncRunning, setSyncRunning] = useState(false);
  const [syncResult, setSyncResult] = useState<ScrobbleSyncPlaylistResultDto | null>(null);

  const writableAccounts = useMemo(
    () => accounts.filter((a) => a.authMode !== 'public_only'),
    [accounts],
  );
  const selectedTargetAccount = useMemo(
    () => writableAccounts.find((a) => a.id === targetAccountId),
    [writableAccounts, targetAccountId],
  );

  const loadSettingsAndOverview = useCallback(
    async (selectedRange: ScrobbleRange) => {
      setLoadingOverview(true);
      setOverviewError(null);
      try {
        const s = await api.getScrobbleSettings();
        setSettings(s);
        setProvider(s.provider === 'disabled' ? 'listenbrainz' : s.provider);
        setLbUsername(s.listenbrainzUsername);
        setLfmUsername(s.lastfmUsername);
        if (!s.configured) {
          setConfigExpanded(true);
          setOverview(null);
          return;
        }
        const ov = await api.getScrobbleOverview(selectedRange, 30);
        setOverview(ov);
      } catch (err) {
        setOverviewError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoadingOverview(false);
      }
    },
    [],
  );

  useEffect(() => {
    void loadSettingsAndOverview(range);
  }, [range, loadSettingsAndOverview]);

  useEffect(() => {
    if (!syncModalOpen || !targetAccountId) {
      setTargetPlaylists([]);
      return;
    }
    let cancelled = false;
    setLoadingPlaylists(true);
    api
      .getPlaylists(targetAccountId)
      .then((list) => {
        if (!cancelled) setTargetPlaylists(list);
      })
      .catch(() => {
        if (!cancelled) setTargetPlaylists([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingPlaylists(false);
      });
    return () => {
      cancelled = true;
    };
  }, [syncModalOpen, targetAccountId]);

  const handleTest = async () => {
    setTesting(true);
    try {
      const res = await api.testScrobbleConnection({
        provider,
        listenbrainzUsername: lbUsername.trim(),
        ...(lbToken.trim() ? { listenbrainzToken: lbToken.trim() } : {}),
        lastfmUsername: lfmUsername.trim(),
        ...(lfmApiKey.trim() ? { lastfmApiKey: lfmApiKey.trim() } : {}),
      });
      onNotify(res.message);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setTesting(false);
    }
  };

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const updated = await api.updateScrobbleSettings({
        provider,
        listenbrainzUsername: lbUsername.trim(),
        ...(lbToken.trim() ? { listenbrainzToken: lbToken.trim() } : {}),
        lastfmUsername: lfmUsername.trim(),
        ...(lfmApiKey.trim() ? { lastfmApiKey: lfmApiKey.trim() } : {}),
      });
      setSettings(updated);
      setLbToken('');
      setLfmApiKey('');
      if (updated.configured) {
        setConfigExpanded(false);
        await loadSettingsAndOverview(range);
      } else {
        setOverview(null);
      }
      onNotify(t('scrobble.savedMsg'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSaving(false);
    }
  };

  const openSyncModal = (presetRange: ScrobbleRange, presetLimit: number, presetName: string) => {
    setSyncRange(presetRange);
    setSyncLimit(presetLimit);
    setTargetAccountId(writableAccounts[0]?.id ?? '');
    setTargetPlaylistId(CREATE_NEW_PLAYLIST_VALUE);
    setNewPlaylistName(presetName);
    setVideoOptions(DEFAULT_VIDEO_MATCH_OPTIONS);
    setSyncResult(null);
    setSyncModalOpen(true);
  };

  const handleExecuteSync = async (dryRun: boolean) => {
    if (!targetAccountId) return;
    const isNew = targetPlaylistId === CREATE_NEW_PLAYLIST_VALUE;
    if (isNew && !newPlaylistName.trim()) return;
    if (!isNew && !targetPlaylistId.trim()) return;

    const includeVideo = selectedTargetAccount && isVideoPlatform(selectedTargetAccount.platform);
    setSyncRunning(true);
    try {
      const res = await api.syncScrobblePlaylist({
        range: syncRange,
        limit: syncLimit,
        targetAccountId,
        ...(isNew
          ? { createPlaylistName: newPlaylistName.trim() }
          : { targetPlaylistId: targetPlaylistId.trim() }),
        videoOptions: includeVideo ? videoOptions : null,
        dryRun,
      });
      setSyncResult(res);
      if (!dryRun) {
        onNotify(res.message);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSyncRunning(false);
    }
  };

  const rangeOptions: Array<{ value: ScrobbleRange; label: string }> = [
    { value: '7day', label: t('scrobble.range7d') },
    { value: '1month', label: t('scrobble.range1m') },
    { value: '3month', label: t('scrobble.range3m') },
    { value: '6month', label: t('scrobble.range6m') },
    { value: '12month', label: t('scrobble.range12m') },
    { value: 'overall', label: t('scrobble.rangeAll') },
  ];

  const activityChartOption = useMemo<TelemetryChartOption | null>(() => {
    const series = overview?.activitySeries ?? [];
    if (series.length === 0) return null;
    const textMuted = isDark ? '#a1a1aa' : '#64748b';
    const gridColor = isDark ? 'rgba(63,63,70,0.55)' : 'rgba(226,232,240,0.9)';
    return {
      animationDuration: 320,
      grid: { top: 14, left: 10, right: 12, bottom: 6, containLabel: true },
      tooltip: {
        trigger: 'axis',
        backgroundColor: isDark ? '#18181b' : '#ffffff',
        borderColor: isDark ? '#3f3f46' : '#e2e8f0',
        borderWidth: 1,
        textStyle: { color: isDark ? '#f4f4f5' : '#0f172a', fontSize: 12 },
      },
      xAxis: {
        type: 'category',
        data: series.map((s) => s.label),
        axisLine: { lineStyle: { color: gridColor } },
        axisTick: { show: false },
        axisLabel: { color: textMuted, fontSize: 11 },
      },
      yAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: gridColor, type: 'dashed' } },
        axisLabel: { color: textMuted, fontSize: 11 },
      },
      series: [
        {
          type: 'bar',
          data: series.map((s) => s.count),
          barMaxWidth: 28,
          itemStyle: {
            color: '#2563eb',
            borderRadius: [5, 5, 0, 0],
          },
        },
      ],
    };
  }, [overview, isDark]);

  const accountOptions: SelectOption[] = writableAccounts.map((a) => ({
    value: a.id,
    label: `${a.displayName} (${getPlatformLabel(a.platform, isEn)})`,
  }));

  const playlistOptions: SelectOption[] = [
    { value: CREATE_NEW_PLAYLIST_VALUE, label: t('scrobble.syncCreateNew') },
    ...targetPlaylists.map((p) => ({
      value: p.id,
      label: p.trackCount !== undefined ? `${p.name} (${p.trackCount})` : p.name,
    })),
  ];

  const limitOptions: SelectOption[] = [
    { value: '20', label: 'Top 20' },
    { value: '30', label: 'Top 30' },
    { value: '50', label: 'Top 50' },
    { value: '100', label: 'Top 100' },
  ];

  const maxTrackPlays = Math.max(1, ...(overview?.topTracks.map((x) => x.playcount) ?? [1]));

  return (
    <div className="space-y-5">
      {/* Connection Card (expanded if unconfigured or user clicked edit) */}
      {(configExpanded || !settings?.configured) && (
        <Card>
          <CardHeader
            icon={<Headphones className="size-4 text-blue-600 dark:text-blue-400" />}
            title={t('scrobble.connectTitle')}
            description={t('scrobble.connectDesc')}
            action={
              settings?.configured ? (
                <Button variant="ghost" size="sm" onClick={() => setConfigExpanded(false)}>
                  {t('common.close')}
                </Button>
              ) : undefined
            }
          />
          <CardBody>
            <form onSubmit={handleSaveSettings} className="space-y-4">
              <SegmentedControl
                value={provider}
                onChange={setProvider}
                options={[
                  { value: 'listenbrainz', label: t('scrobble.providerListenBrainz') },
                  { value: 'lastfm', label: t('scrobble.providerLastFm') },
                  { value: 'disabled', label: t('scrobble.providerDisabled') },
                ]}
              />

              {provider === 'listenbrainz' && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                  <FormField label={t('scrobble.lbUsername')}>
                    <Input
                      value={lbUsername}
                      onChange={(e) => setLbUsername(e.target.value)}
                      placeholder={t('scrobble.lbUsernamePh')}
                      required
                    />
                  </FormField>
                  <FormField label={t('scrobble.lbToken')}>
                    <Input
                      type="password"
                      value={lbToken}
                      onChange={(e) => setLbToken(e.target.value)}
                      placeholder={
                        settings?.hasListenbrainzToken
                          ? t('scrobble.lbTokenSaved')
                          : t('scrobble.lbTokenPh')
                      }
                    />
                  </FormField>
                </div>
              )}

              {provider === 'lastfm' && (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
                  <FormField label={t('scrobble.lfmUsername')}>
                    <Input
                      value={lfmUsername}
                      onChange={(e) => setLfmUsername(e.target.value)}
                      placeholder={t('scrobble.lfmUsernamePh')}
                      required
                    />
                  </FormField>
                  <FormField label={t('scrobble.lfmApiKey')}>
                    <Input
                      type="password"
                      value={lfmApiKey}
                      onChange={(e) => setLfmApiKey(e.target.value)}
                      placeholder={
                        settings?.hasLastfmApiKey
                          ? t('scrobble.lfmApiKeySaved')
                          : t('scrobble.lfmApiKeyPh')
                      }
                      required={!settings?.hasLastfmApiKey}
                    />
                  </FormField>
                </div>
              )}

              <div className="flex items-center gap-2">
                {provider !== 'disabled' && (
                  <Button type="button" variant="secondary" loading={testing} onClick={handleTest}>
                    {!testing && <PlugZap className="size-3.5" />}
                    {t('scrobble.testBtn')}
                  </Button>
                )}
                <Button type="submit" variant="primary" loading={saving}>
                  <CheckCircle2 className="size-3.5" />
                  {t('scrobble.saveBtn')}
                </Button>
              </div>
            </form>
          </CardBody>
        </Card>
      )}

      {overviewError && (
        <AlertBanner
          tone="error"
          title={t('scrobble.connectTitle')}
          description={overviewError}
          action={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadSettingsAndOverview(range)}
            >
              {t('common.retry')}
            </Button>
          }
        />
      )}

      {/* Active Scrobble Dashboard */}
      {settings?.configured && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl value={range} onChange={setRange} options={rangeOptions} />
              {overview?.profileUrl && (
                <a
                  href={overview.profileUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 text-[12px] text-blue-600 dark:text-blue-400 hover:underline px-2"
                >
                  {overview.provider === 'listenbrainz' ? 'ListenBrainz' : 'Last.fm'}:{' '}
                  {overview.username}
                  <ExternalLink className="size-3" />
                </a>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setConfigExpanded((v) => !v)}
              >
                <Settings2 className="size-3.5" />
                {t('scrobble.editConnection')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                loading={loadingOverview}
                onClick={() => void loadSettingsAndOverview(range)}
              >
                {!loadingOverview && <RefreshCw className="size-3.5" />}
                {t('common.refresh')}
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={writableAccounts.length === 0}
                onClick={() =>
                  openSyncModal('1month', 30, t('scrobble.monthlyDefaultName'))
                }
              >
                <Sparkles className="size-3.5 text-blue-600 dark:text-blue-400" />
                {t('scrobble.presetMonthly')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={writableAccounts.length === 0}
                onClick={() =>
                  openSyncModal('12month', 50, t('scrobble.yearlyDefaultName'))
                }
              >
                <ListMusic className="size-3.5" />
                {t('scrobble.presetYearly')}
              </Button>
            </div>
          </div>

          {overview && (
            <>
              {/* 4 KPI Cards */}
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                <StatCard
                  label={t('scrobble.totalScrobbles')}
                  value={overview.totalScrobbles.toLocaleString()}
                  meta={overview.username}
                  icon={<Headphones className="size-4 text-blue-600 dark:text-blue-400" />}
                />
                <StatCard
                  label={t('scrobble.libraryOverlap')}
                  value={`${overview.libraryOverlap.overlapRate.toFixed(1)}%`}
                  meta={t('scrobble.overlapMeta', {
                    inLib: overview.libraryOverlap.topTracksInLibrary,
                  })}
                  icon={<CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" />}
                />
                <StatCard
                  label={t('scrobble.missingInLibrary')}
                  value={overview.libraryOverlap.topTracksMissing.toLocaleString()}
                  meta={t('scrobble.missingMeta')}
                  icon={<Disc3 className="size-4 text-amber-600 dark:text-amber-400" />}
                />
                <StatCard
                  label={t('scrobble.topArtist')}
                  value={overview.topArtists[0]?.name ?? '-'}
                  meta={
                    overview.topArtists[0]
                      ? t('scrobble.playsCount', {
                          count: overview.topArtists[0].playcount.toLocaleString(),
                        })
                      : '-'
                  }
                  icon={<Mic2 className="size-4 text-sky-600 dark:text-sky-400" />}
                />
              </div>

              {/* Listening Activity Chart */}
              {activityChartOption && (
                <Card>
                  <CardHeader
                    icon={<Activity className="size-4 text-blue-600 dark:text-blue-400" />}
                    title={t('scrobble.activityTitle')}
                    description={t('scrobble.activityDesc')}
                  />
                  <CardBody>
                    <EChartBox option={activityChartOption} height={224} />
                  </CardBody>
                </Card>
              )}

              {overview.topTracks.length === 0 ? (
                <EmptyState
                  icon={<Headphones className="size-5" />}
                  title={t('scrobble.emptyStatsTitle')}
                  description={t('scrobble.emptyStatsDesc')}
                />
              ) : (
                <div className="grid grid-cols-1 xl:grid-cols-12 gap-5">
                  {/* Top Tracks */}
                  <Card className="xl:col-span-7">
                    <CardHeader
                      icon={<Disc3 className="size-4 text-blue-600 dark:text-blue-400" />}
                      title={t('scrobble.topTracksTitle')}
                      action={
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={writableAccounts.length === 0}
                          onClick={() =>
                            openSyncModal(
                              range,
                              30,
                              range === '12month'
                                ? t('scrobble.yearlyDefaultName')
                                : t('scrobble.monthlyDefaultName'),
                            )
                          }
                        >
                          <ListMusic className="size-3.5" />
                          {t('scrobble.syncCustomBtn')}
                        </Button>
                      }
                    />
                    <CardBody className="divide-y divide-slate-100 dark:divide-zinc-800/80 py-1">
                      {overview.topTracks.map((tr) => {
                        const pct = Math.max(6, Math.round((tr.playcount / maxTrackPlays) * 100));
                        return (
                          <div key={`${tr.rank}-${tr.title}-${tr.artist}`} className="py-2.5 space-y-1">
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2.5 min-w-0">
                                <span className="w-6 text-right font-mono text-[12px] text-slate-400 dark:text-zinc-500 shrink-0">
                                  #{tr.rank}
                                </span>
                                <div className="min-w-0">
                                  <div className="text-[13.5px] font-medium text-slate-900 dark:text-zinc-100 truncate">
                                    {tr.title}
                                  </div>
                                  <div className="text-[12px] text-slate-500 dark:text-zinc-400 truncate">
                                    {tr.artist}
                                    {tr.album ? ` · ${tr.album}` : ''}
                                  </div>
                                </div>
                              </div>
                              <div className="flex items-center gap-2 shrink-0">
                                {tr.inLibrary ? (
                                  <div className="flex items-center gap-1">
                                    {tr.libraryPlatforms.slice(0, 3).map((p) => (
                                      <PlatformLogo key={p} platform={p} className="size-3.5" />
                                    ))}
                                    <Pill tone="success">{t('scrobble.inLibraryBadge')}</Pill>
                                  </div>
                                ) : (
                                  <Pill tone="warning">{t('scrobble.missingBadge')}</Pill>
                                )}
                                <span className="font-mono text-[12px] font-semibold text-slate-700 dark:text-zinc-300 w-14 text-right">
                                  {tr.playcount}
                                </span>
                              </div>
                            </div>
                            <div className="pl-8">
                              <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
                                <div
                                  className="h-full rounded-full bg-blue-500/80 dark:bg-blue-500"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </CardBody>
                  </Card>

                  {/* Top Artists + Recent Plays */}
                  <div className="xl:col-span-5 space-y-5">
                    <Card>
                      <CardHeader
                        icon={<Mic2 className="size-4 text-sky-600 dark:text-sky-400" />}
                        title={t('scrobble.topArtistsTitle')}
                      />
                      <CardBody className="divide-y divide-slate-100 dark:divide-zinc-800/80 py-1">
                        {overview.topArtists.slice(0, 10).map((art) => (
                          <div
                            key={`${art.rank}-${art.name}`}
                            className="py-2 flex items-center justify-between gap-2 text-[13px]"
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="w-5 text-right font-mono text-[11.5px] text-slate-400">
                                #{art.rank}
                              </span>
                              <span className="font-medium text-slate-800 dark:text-zinc-100 truncate">
                                {art.name}
                              </span>
                            </div>
                            <div className="flex items-center gap-2 shrink-0">
                              {art.inLibraryTrackCount > 0 && (
                                <Pill tone="neutral">
                                  {t('scrobble.libraryTracksCount', {
                                    count: art.inLibraryTrackCount,
                                  })}
                                </Pill>
                              )}
                              <span className="font-mono text-[12px] text-slate-600 dark:text-zinc-300">
                                {art.playcount}
                              </span>
                            </div>
                          </div>
                        ))}
                      </CardBody>
                    </Card>

                    {overview.recentTracks.length > 0 && (
                      <Card>
                        <CardHeader
                          icon={<Activity className="size-4 text-emerald-600 dark:text-emerald-400" />}
                          title={t('scrobble.recentPlaysTitle')}
                        />
                        <CardBody className="divide-y divide-slate-100 dark:divide-zinc-800/80 py-1 max-h-72 overflow-y-auto">
                          {overview.recentTracks.slice(0, 12).map((rt, idx) => (
                            <div
                              key={`${idx}-${rt.title}-${rt.playedAt ?? 'now'}`}
                              className="py-2 flex items-center justify-between gap-2 text-[12.5px]"
                            >
                              <div className="min-w-0">
                                <div className="font-medium text-slate-800 dark:text-zinc-100 truncate">
                                  {rt.title}
                                </div>
                                <div className="text-[11.5px] text-slate-500 dark:text-zinc-400 truncate">
                                  {rt.artist}
                                </div>
                              </div>
                              {rt.nowPlaying ? (
                                <Pill tone="success">{t('scrobble.nowPlaying')}</Pill>
                              ) : rt.playedAt ? (
                                <span className="font-mono text-[11px] text-slate-400 shrink-0">
                                  {new Date(rt.playedAt).toLocaleTimeString([], {
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  })}
                                </span>
                              ) : null}
                            </div>
                          ))}
                        </CardBody>
                      </Card>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </>
      )}

      {/* Sync Listening Chart Playlist Modal */}
      <Modal
        open={syncModalOpen}
        onClose={() => setSyncModalOpen(false)}
        title={t('scrobble.syncModalTitle')}
        size="lg"
      >
        <div className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <FormField label={t('scrobble.syncRange')}>
              <Select
                value={syncRange}
                options={rangeOptions}
                onChange={(e) => setSyncRange(e.target.value as ScrobbleRange)}
              />
            </FormField>
            <FormField label={t('scrobble.syncLimit')}>
              <Select
                value={String(syncLimit)}
                options={limitOptions}
                onChange={(e) => setSyncLimit(Number(e.target.value) || 30)}
              />
            </FormField>
            <FormField label={t('scrobble.syncTargetAccount')}>
              <Select
                value={targetAccountId}
                options={accountOptions}
                onChange={(e) => {
                  setTargetAccountId(e.target.value);
                  setTargetPlaylistId(CREATE_NEW_PLAYLIST_VALUE);
                }}
              />
            </FormField>
            <FormField label={t('scrobble.syncTargetPlaylist')}>
              <Select
                value={targetPlaylistId}
                options={playlistOptions}
                disabled={loadingPlaylists}
                onChange={(e) => setTargetPlaylistId(e.target.value)}
              />
            </FormField>
          </div>

          {targetPlaylistId === CREATE_NEW_PLAYLIST_VALUE && (
            <FormField label={t('scrobble.syncNewPlaylistName')}>
              <Input
                value={newPlaylistName}
                onChange={(e) => setNewPlaylistName(e.target.value)}
                required
              />
            </FormField>
          )}

          {selectedTargetAccount && isVideoPlatform(selectedTargetAccount.platform) && (
            <VideoMatchOptionsPanel
              targetPlatform={selectedTargetAccount.platform}
              value={videoOptions}
              onChange={setVideoOptions}
              targetAccountId={selectedTargetAccount.id}
            />
          )}

          {syncResult && (
            <div className="space-y-2.5">
              <AlertBanner
                tone={syncResult.addedCount > 0 ? 'success' : 'info'}
                title={syncResult.targetPlaylistName}
                description={syncResult.message}
              />
              <div className="max-h-56 overflow-y-auto divide-y divide-slate-100 dark:divide-zinc-800 text-[12px] border border-slate-200 dark:border-zinc-800 rounded-lg px-3">
                {syncResult.items.map((it) => (
                  <div key={it.rank} className="py-1.5 flex items-center justify-between gap-2">
                    <div className="min-w-0 truncate">
                      <span className="font-mono text-slate-400 mr-1.5">#{it.rank}</span>
                      <span className="font-medium text-slate-800 dark:text-zinc-100">
                        {it.title}
                      </span>
                      <span className="text-slate-400 ml-1.5">{it.artist}</span>
                    </div>
                    <Pill
                      tone={
                        it.status === 'MATCHED'
                          ? 'success'
                          : it.status === 'ALREADY_EXISTS'
                            ? 'neutral'
                            : 'error'
                      }
                    >
                      {it.status}
                    </Pill>
                  </div>
                ))}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800">
            <Button variant="secondary" onClick={() => setSyncModalOpen(false)}>
              {t('common.close')}
            </Button>
            <Button
              variant="secondary"
              loading={syncRunning}
              onClick={() => void handleExecuteSync(true)}
            >
              {t('scrobble.syncDryRunBtn')}
            </Button>
            <Button
              variant="primary"
              loading={syncRunning}
              onClick={() => void handleExecuteSync(false)}
            >
              {!syncRunning && <Play className="size-3.5" />}
              {t('scrobble.syncCommitBtn')}
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
