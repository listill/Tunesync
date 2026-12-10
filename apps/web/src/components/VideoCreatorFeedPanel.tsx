import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BadgeCheck,
  Clock,
  ExternalLink,
  Loader2,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Trash2,
} from 'lucide-react';
import type {
  PlatformAccountDto,
  PlaylistSummary,
  VersionPolicy,
  VideoCreatorInfoDto,
  VideoCreatorSubscriptionDto,
  VideoCreatorUploadsResponseDto,
} from '@tunesync/shared';
import { isVideoPlatform } from '@tunesync/shared';
import { api } from '../api';
import { useI18n } from '../lib/i18n';
import { PlatformLogo } from './PlatformLogos';
import { formatDuration, getPlatformLabel } from './Badges';
import { VideoEmbedPlayer, type VideoEmbedTarget } from './VideoEmbedPlayer';
import {
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  FormField,
  Input,
  Pill,
  Select,
  Switch,
  cn,
  type SelectOption,
} from './ui';

interface CreatorPreset {
  platform: 'bilibili' | 'youtube';
  creatorId: string;
  nameKey:
    | 'videoLibrary.presetSony'
    | 'videoLibrary.presetWarner'
    | 'videoLibrary.presetUniversal'
    | 'videoLibrary.presetJvr'
    | 'videoLibrary.presetFirstTake'
    | 'videoLibrary.presetOfficialArtist';
}

const CREATOR_FEED_PRESETS: CreatorPreset[] = [
  {
    platform: 'bilibili',
    creatorId: '40966108',
    nameKey: 'videoLibrary.presetSony',
  },
  {
    platform: 'bilibili',
    creatorId: '17292488',
    nameKey: 'videoLibrary.presetWarner',
  },
  {
    platform: 'bilibili',
    creatorId: '475398780',
    nameKey: 'videoLibrary.presetUniversal',
  },
  {
    platform: 'bilibili',
    creatorId: '165187042',
    nameKey: 'videoLibrary.presetJvr',
  },
  {
    platform: 'youtube',
    creatorId: 'UC9zY_E8mcAo_Oq772LEZq8Q',
    nameKey: 'videoLibrary.presetFirstTake',
  },
  {
    platform: 'youtube',
    creatorId: 'UCEdvpU2pFRCVqU6yIPyTpMQ',
    nameKey: 'videoLibrary.presetOfficialArtist',
  },
];

export function VideoCreatorFeedPanel({
  accounts,
  onNotify,
  onRefreshGlobal,
}: {
  accounts: PlatformAccountDto[];
  onNotify: (msg: string, isError?: boolean) => void;
  onRefreshGlobal: () => Promise<void> | void;
}) {
  const { t, isEn } = useI18n();

  const videoAccounts = useMemo(
    () => accounts.filter((a) => isVideoPlatform(a.platform)),
    [accounts],
  );
  const musicAccounts = useMemo(
    () => accounts.filter((a) => !isVideoPlatform(a.platform)),
    [accounts],
  );

  const [subscriptions, setSubscriptions] = useState<VideoCreatorSubscriptionDto[]>([]);
  const [loadingSubs, setLoadingSubs] = useState(true);
  const [syncingRuleId, setSyncingRuleId] = useState<string | null>(null);
  const [busyRuleId, setBusyRuleId] = useState<string | null>(null);

  const [sourceAccountId, setSourceAccountId] = useState<string>('');
  const [creatorInput, setCreatorInput] = useState('');
  const [resolving, setResolving] = useState(false);
  const [resolvedCreator, setResolvedCreator] = useState<VideoCreatorInfoDto | null>(null);
  const [uploadsPreview, setUploadsPreview] = useState<VideoCreatorUploadsResponseDto | null>(null);
  const [loadingUploads, setLoadingUploads] = useState(false);
  const [musicOnly, setMusicOnly] = useState(true);
  const [limit, setLimit] = useState(20);

  const [targetAccountId, setTargetAccountId] = useState('');
  const [targetPlaylists, setTargetPlaylists] = useState<PlaylistSummary[]>([]);
  const [loadingTargetPlaylists, setLoadingTargetPlaylists] = useState(false);
  const [targetPlaylistId, setTargetPlaylistId] = useState('');
  const [scheduleCron, setScheduleCron] = useState('0 */6 * * *');
  const [versionPolicy, setVersionPolicy] = useState<VersionPolicy>('PREFER_STUDIO');
  const [creating, setCreating] = useState(false);

  const [embedTarget, setEmbedTarget] = useState<VideoEmbedTarget | null>(null);

  const activeSourceAccount = useMemo(
    () => videoAccounts.find((a) => a.id === sourceAccountId) ?? videoAccounts[0] ?? null,
    [videoAccounts, sourceAccountId],
  );
  const activePlatform: 'bilibili' | 'youtube' =
    activeSourceAccount?.platform === 'youtube' ? 'youtube' : 'bilibili';

  useEffect(() => {
    if (!sourceAccountId && videoAccounts.length > 0) {
      setSourceAccountId(videoAccounts[0]!.id);
    }
  }, [sourceAccountId, videoAccounts]);

  useEffect(() => {
    if (!targetAccountId && musicAccounts.length > 0) {
      setTargetAccountId(musicAccounts[0]!.id);
    }
  }, [targetAccountId, musicAccounts]);

  const loadSubscriptions = useCallback(async () => {
    setLoadingSubs(true);
    try {
      const list = await api.getVideoCreatorSubscriptions();
      setSubscriptions(list);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setLoadingSubs(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadSubscriptions();
  }, [loadSubscriptions]);

  useEffect(() => {
    if (!targetAccountId) {
      setTargetPlaylists([]);
      setTargetPlaylistId('');
      return;
    }
    let active = true;
    setLoadingTargetPlaylists(true);
    api
      .getPlaylists(targetAccountId)
      .then((list) => {
        if (!active) return;
        const editable = list.filter((p) => p.editable !== false);
        const finalList = editable.length > 0 ? editable : list;
        setTargetPlaylists(finalList);
        if (finalList.length > 0) {
          setTargetPlaylistId((prev) =>
            finalList.some((p) => p.id === prev) ? prev : finalList[0]!.id,
          );
        } else {
          setTargetPlaylistId('');
        }
      })
      .catch(() => {
        if (!active) return;
        setTargetPlaylists([]);
        setTargetPlaylistId('');
      })
      .finally(() => {
        if (active) setLoadingTargetPlaylists(false);
      });
    return () => {
      active = false;
    };
  }, [targetAccountId]);

  const loadCreatorUploadsPreview = useCallback(
    async (
      platform: 'bilibili' | 'youtube',
      creatorId: string,
      accId?: string,
      onlyMusic = true,
      maxCount = 20,
    ) => {
      setLoadingUploads(true);
      try {
        const res = await api.getVideoCreatorUploads({
          platform,
          creatorId,
          accountId: accId,
          musicOnly: onlyMusic,
          limit: maxCount,
        });
        setUploadsPreview(res);
      } catch (err) {
        setUploadsPreview(null);
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        setLoadingUploads(false);
      }
    },
    [onNotify],
  );

  const handleResolveCreator = async (overrideInput?: string, overridePlatform?: 'bilibili' | 'youtube') => {
    const query = (overrideInput ?? creatorInput).trim();
    const plat = overridePlatform ?? activePlatform;
    if (!query) return;
    setResolving(true);
    setEmbedTarget(null);
    try {
      const matchingAcc =
        videoAccounts.find((a) => a.id === sourceAccountId && a.platform === plat) ??
        videoAccounts.find((a) => a.platform === plat);
      if (matchingAcc && matchingAcc.id !== sourceAccountId) {
        setSourceAccountId(matchingAcc.id);
      }
      const info = await api.resolveVideoCreator({
        platform: plat,
        input: query,
        accountId: matchingAcc?.id,
      });
      setResolvedCreator(info);
      await loadCreatorUploadsPreview(plat, info.creatorId, matchingAcc?.id, musicOnly, limit);
    } catch (err) {
      setResolvedCreator(null);
      setUploadsPreview(null);
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setResolving(false);
    }
  };

  const handlePickPreset = async (preset: CreatorPreset) => {
    const presetName = t(preset.nameKey);
    const matchingAcc = videoAccounts.find((a) => a.platform === preset.platform);
    if (matchingAcc) {
      setSourceAccountId(matchingAcc.id);
    }
    setCreatorInput(preset.creatorId);
    setResolvedCreator({
      platform: preset.platform,
      creatorId: preset.creatorId,
      name: presetName,
      isOfficial: true,
      sourcePlaylistId:
        preset.platform === 'bilibili'
          ? `creator:${preset.creatorId}?musicOnly=${musicOnly ? '1' : '0'}&limit=${limit}`
          : `channel:${preset.creatorId}?limit=${limit}`,
    });
    setEmbedTarget(null);
    await loadCreatorUploadsPreview(
      preset.platform,
      preset.creatorId,
      matchingAcc?.id,
      musicOnly,
      limit,
    );
  };

  const handleCreateSubscription = async () => {
    if (!resolvedCreator || !activeSourceAccount || !targetAccountId || !targetPlaylistId) return;
    const targetPl = targetPlaylists.find((p) => p.id === targetPlaylistId);
    setCreating(true);
    try {
      await api.createVideoCreatorSubscription({
        sourceAccountId: activeSourceAccount.id,
        creatorId: resolvedCreator.creatorId,
        creatorName: resolvedCreator.name,
        musicOnly: resolvedCreator.platform === 'bilibili' ? musicOnly : false,
        limit,
        targetAccountId,
        targetPlaylistId,
        targetPlaylistName: targetPl?.name,
        versionPolicy,
        scheduleCron: scheduleCron || null,
        enabled: true,
      });
      await Promise.all([loadSubscriptions(), Promise.resolve(onRefreshGlobal())]);
      onNotify(
        t('videoLibrary.feedCreatedSuccess', {
          creator: resolvedCreator.name,
          playlist: targetPl?.name || targetPlaylistId,
        }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCreating(false);
    }
  };

  const handleSyncSubscription = async (sub: VideoCreatorSubscriptionDto) => {
    setSyncingRuleId(sub.ruleId);
    try {
      const run = await api.syncRule(sub.ruleId, true);
      await Promise.all([loadSubscriptions(), Promise.resolve(onRefreshGlobal())]);
      onNotify(
        t('videoLibrary.feedSyncDone', {
          creator: sub.creatorName,
          added: run.addedCount,
          review: run.reviewCount,
        }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSyncingRuleId(null);
    }
  };

  const handleToggleEnabled = async (sub: VideoCreatorSubscriptionDto, nextEnabled: boolean) => {
    setBusyRuleId(sub.ruleId);
    try {
      await api.updateRule(sub.ruleId, { enabled: nextEnabled });
      await Promise.all([loadSubscriptions(), Promise.resolve(onRefreshGlobal())]);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyRuleId(null);
    }
  };

  const handleDeleteSubscription = async (sub: VideoCreatorSubscriptionDto) => {
    setBusyRuleId(sub.ruleId);
    try {
      await api.deleteRule(sub.ruleId);
      await Promise.all([loadSubscriptions(), Promise.resolve(onRefreshGlobal())]);
      onNotify(t('videoLibrary.feedDeletedSuccess', { creator: sub.creatorName }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setBusyRuleId(null);
    }
  };

  const sourceAccountOptions: SelectOption[] = videoAccounts.map((acc) => ({
    value: acc.id,
    label: acc.displayName,
    icon: <PlatformLogo platform={acc.platform} className="size-3.5" />,
    badge: getPlatformLabel(acc.platform, isEn),
  }));

  const targetAccountOptions: SelectOption[] = musicAccounts.map((acc) => ({
    value: acc.id,
    label: acc.displayName,
    icon: <PlatformLogo platform={acc.platform} className="size-3.5" />,
    badge: getPlatformLabel(acc.platform, isEn),
  }));

  const targetPlaylistOptions: SelectOption[] = targetPlaylists.map((pl) => ({
    value: pl.id,
    label: pl.name,
    badge: typeof pl.trackCount === 'number' ? String(pl.trackCount) : undefined,
  }));

  const scheduleOptions: SelectOption[] = [
    { value: '0 */6 * * *', label: t('videoLibrary.feedScheduleEvery6h') },
    { value: '0 9 * * *', label: t('videoLibrary.feedScheduleDaily') },
    { value: '0 9 * * 1', label: t('videoLibrary.feedScheduleWeekly') },
    { value: '', label: t('videoLibrary.feedScheduleManual') },
  ];

  const limitOptions: SelectOption[] = [
    { value: '10', label: t('videoLibrary.feedLimitItems', { count: 10 }) },
    { value: '20', label: t('videoLibrary.feedLimitItems', { count: 20 }) },
    { value: '30', label: t('videoLibrary.feedLimitItems', { count: 30 }) },
    { value: '50', label: t('videoLibrary.feedLimitItems', { count: 50 }) },
  ];

  const versionPolicyOptions: SelectOption[] = [
    { value: 'PREFER_STUDIO', label: t('videoLibrary.policyPreferStudio') },
    { value: 'PREFER_LIVE', label: t('videoLibrary.policyPreferLive') },
    { value: 'KEEP_SOURCE', label: t('videoLibrary.policyKeepSource') },
  ];

  const visiblePresets = CREATOR_FEED_PRESETS.filter(
    (p) => videoAccounts.length === 0 || videoAccounts.some((a) => a.platform === p.platform),
  );

  return (
    <div className="space-y-5 animate-ts-page">
      {/* Subscribe Builder Card */}
      <Card>
        <CardHeader
          icon={<Radio className="size-4" />}
          title={t('videoLibrary.feedBuilderTitle')}
          description={t('videoLibrary.feedBuilderDesc')}
        />
        <CardBody className="space-y-4">
          {videoAccounts.length === 0 ? (
            <EmptyState
              compact
              icon={<Radio className="size-5" />}
              title={t('videoLibrary.noAccountTitle')}
              description={t('videoLibrary.feedNeedVideoAccount')}
            />
          ) : (
            <>
              {/* Quick Presets */}
              <div className="space-y-1.5">
                <div className="text-xs font-medium text-slate-600 dark:text-zinc-400">
                  {t('videoLibrary.feedPresetsLabel')}
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  {visiblePresets.map((preset) => {
                    const selected =
                      resolvedCreator?.platform === preset.platform &&
                      resolvedCreator?.creatorId === preset.creatorId;
                    return (
                      <button
                        key={`${preset.platform}:${preset.creatorId}`}
                        type="button"
                        onClick={() => void handlePickPreset(preset)}
                        className={cn(
                          'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border cursor-pointer',
                          selected
                            ? 'bg-blue-50 dark:bg-blue-950/60 border-blue-400 dark:border-blue-600 text-blue-700 dark:text-blue-300 font-medium'
                            : 'bg-slate-50 dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-700 dark:text-zinc-300 hover:border-slate-300 dark:hover:border-zinc-700',
                        )}
                      >
                        <PlatformLogo platform={preset.platform} className="size-3.5" />
                        <span>{t(preset.nameKey)}</span>
                        <BadgeCheck className="size-3 text-sky-500" aria-hidden="true" />
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Search / Paste Creator */}
              <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-end">
                <div className="md:col-span-4">
                  <FormField label={t('videoLibrary.feedSourceAccount')}>
                    <Select
                      size="sm"
                      value={activeSourceAccount?.id ?? ''}
                      options={sourceAccountOptions}
                      onValueChange={(val) => {
                        setSourceAccountId(val);
                        setResolvedCreator(null);
                        setUploadsPreview(null);
                      }}
                    />
                  </FormField>
                </div>

                <div className="md:col-span-6">
                  <FormField label={t('videoLibrary.feedCreatorInputLabel')}>
                    <Input
                      size="sm"
                      value={creatorInput}
                      onChange={(e) => setCreatorInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          void handleResolveCreator();
                        }
                      }}
                      placeholder={
                        activePlatform === 'bilibili'
                          ? t('videoLibrary.feedBiliPlaceholder')
                          : t('videoLibrary.feedYtPlaceholder')
                      }
                    />
                  </FormField>
                </div>

                <div className="md:col-span-2">
                  <Button
                    variant="primary"
                    size="sm"
                    className="w-full"
                    loading={resolving}
                    disabled={!creatorInput.trim()}
                    onClick={() => void handleResolveCreator()}
                  >
                    {!resolving && <Search className="size-3.5" aria-hidden="true" />}
                    {t('videoLibrary.feedResolveBtn')}
                  </Button>
                </div>
              </div>

              {/* Resolved Creator + Target Configuration */}
              {resolvedCreator && (
                <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/40 p-4 space-y-4 animate-ts-panel">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="size-10 rounded-full bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 overflow-hidden grid place-items-center shrink-0">
                        {resolvedCreator.avatarUrl ? (
                          <img
                            src={resolvedCreator.avatarUrl}
                            alt={resolvedCreator.name}
                            referrerPolicy="no-referrer"
                            className="size-full object-cover"
                          />
                        ) : (
                          <PlatformLogo platform={resolvedCreator.platform} className="size-5" />
                        )}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-sm font-semibold text-slate-900 dark:text-zinc-100 truncate">
                            {resolvedCreator.name}
                          </span>
                          {resolvedCreator.isOfficial && (
                            <BadgeCheck className="size-4 text-sky-500 shrink-0" aria-hidden="true" />
                          )}
                          <Pill tone="info" mono>
                            {resolvedCreator.creatorId}
                          </Pill>
                        </div>
                        <p className="text-xs text-slate-500 dark:text-zinc-400">
                          {uploadsPreview
                            ? t('videoLibrary.feedPreviewCount', { count: uploadsPreview.total })
                            : t('videoLibrary.feedLoadingUploads')}
                        </p>
                      </div>
                    </div>

                    <div className="flex items-center gap-3 flex-wrap">
                      {resolvedCreator.platform === 'bilibili' && (
                        <Switch
                          checked={musicOnly}
                          onChange={(checked) => {
                            setMusicOnly(checked);
                            void loadCreatorUploadsPreview(
                              resolvedCreator.platform,
                              resolvedCreator.creatorId,
                              activeSourceAccount?.id,
                              checked,
                              limit,
                            );
                          }}
                          label={t('videoLibrary.feedMusicOnly')}
                          size="sm"
                        />
                      )}
                      <div className="w-[126px]">
                        <Select
                          size="sm"
                          value={String(limit)}
                          options={limitOptions}
                          onValueChange={(val) => {
                            const next = Number(val) || 20;
                            setLimit(next);
                            void loadCreatorUploadsPreview(
                              resolvedCreator.platform,
                              resolvedCreator.creatorId,
                              activeSourceAccount?.id,
                              musicOnly,
                              next,
                            );
                          }}
                        />
                      </div>
                    </div>
                  </div>

                  {/* Target Music Playlist Config */}
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-3 border-t border-slate-200/80 dark:border-zinc-800">
                    <FormField label={t('videoLibrary.feedTargetAccount')}>
                      <Select
                        size="sm"
                        value={targetAccountId}
                        options={targetAccountOptions}
                        placeholder={t('videoLibrary.feedSelectMusicAccount')}
                        onValueChange={setTargetAccountId}
                      />
                    </FormField>

                    <FormField label={t('videoLibrary.feedTargetPlaylist')}>
                      <Select
                        size="sm"
                        value={targetPlaylistId}
                        options={targetPlaylistOptions}
                        disabled={loadingTargetPlaylists || targetPlaylistOptions.length === 0}
                        placeholder={
                          loadingTargetPlaylists
                            ? t('common.loading')
                            : t('videoLibrary.feedSelectPlaylist')
                        }
                        onValueChange={setTargetPlaylistId}
                      />
                    </FormField>

                    <FormField label={t('videoLibrary.feedScheduleLabel')}>
                      <Select
                        size="sm"
                        value={scheduleCron}
                        options={scheduleOptions}
                        onValueChange={setScheduleCron}
                      />
                    </FormField>

                    <FormField label={t('videoLibrary.versionPolicyLabel')}>
                      <Select
                        size="sm"
                        value={versionPolicy}
                        options={versionPolicyOptions}
                        onValueChange={(v) => setVersionPolicy(v as VersionPolicy)}
                      />
                    </FormField>
                  </div>

                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <span className="text-xs text-slate-500 dark:text-zinc-400">
                      {t('videoLibrary.feedRuleHint')}
                    </span>
                    <Button
                      variant="primary"
                      size="sm"
                      loading={creating}
                      disabled={!targetAccountId || !targetPlaylistId || musicAccounts.length === 0}
                      onClick={() => void handleCreateSubscription()}
                    >
                      {!creating && <Plus className="size-3.5" aria-hidden="true" />}
                      {t('videoLibrary.feedCreateBtn')}
                    </Button>
                  </div>

                  {/* Inline Embed Preview when user clicks play on a recent upload */}
                  {embedTarget && (
                    <VideoEmbedPlayer
                      target={embedTarget}
                      compact
                      onClose={() => setEmbedTarget(null)}
                    />
                  )}

                  {/* Latest Uploads Preview List */}
                  {loadingUploads ? (
                    <div className="py-8 flex items-center justify-center gap-2 text-xs text-slate-500 dark:text-zinc-400">
                      <Loader2 className="size-4 animate-spin" />
                      <span>{t('videoLibrary.feedLoadingUploads')}</span>
                    </div>
                  ) : uploadsPreview && uploadsPreview.items.length > 0 ? (
                    <div className="space-y-1.5 max-h-72 overflow-y-auto pr-1">
                      {uploadsPreview.items.slice(0, 12).map((item) => (
                        <div
                          key={item.video.trackId}
                          className="rounded-lg border border-slate-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-900 px-3 py-2 flex items-center justify-between gap-3"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="text-xs font-medium text-slate-900 dark:text-zinc-100 truncate">
                              {item.video.title}
                            </div>
                            <div className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-zinc-400 truncate">
                              <span className="px-1.5 py-0.2 rounded bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 font-medium shrink-0">
                                {t('videoLibrary.feedCleanedTag')}
                              </span>
                              <span className="truncate font-medium text-slate-700 dark:text-zinc-200">
                                {item.cleanedTitle}
                              </span>
                              {item.cleanedArtists.length > 0 && (
                                <span className="truncate">· {item.cleanedArtists.join(' / ')}</span>
                              )}
                              {item.video.durationMs && (
                                <span className="font-mono tabular-nums shrink-0">
                                  ({formatDuration(item.video.durationMs)})
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="flex items-center gap-1 shrink-0">
                            <Button
                              variant="secondary"
                              size="xs"
                              onClick={() =>
                                setEmbedTarget({
                                  platform: resolvedCreator.platform,
                                  videoId: item.video.trackId,
                                  title: item.video.title,
                                  creatorName: item.video.channelName || resolvedCreator.name,
                                  externalUrl: item.video.externalUrl,
                                })
                              }
                            >
                              <Play className="size-3" aria-hidden="true" />
                              {t('videoLibrary.embedPlay')}
                            </Button>
                            {item.video.externalUrl && (
                              <a
                                href={item.video.externalUrl}
                                target="_blank"
                                rel="noreferrer"
                                className="p-1.5 rounded-md text-slate-400 hover:text-blue-600 dark:hover:text-blue-400"
                                title={t('videoLibrary.openVideo')}
                              >
                                <ExternalLink className="size-3.5" />
                              </a>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              )}
            </>
          )}
        </CardBody>
      </Card>

      {/* Active Subscriptions List */}
      <Card>
        <CardHeader
          title={t('videoLibrary.feedActiveListTitle')}
          description={t('videoLibrary.feedActiveListDesc')}
          action={
            <Button
              variant="secondary"
              size="xs"
              loading={loadingSubs}
              onClick={() => void loadSubscriptions()}
            >
              {!loadingSubs && <RefreshCw className="size-3" aria-hidden="true" />}
              {t('common.refresh')}
            </Button>
          }
        />
        <CardBody>
          {loadingSubs && subscriptions.length === 0 ? (
            <div className="py-10 flex items-center justify-center gap-2 text-xs text-slate-500">
              <Loader2 className="size-4 animate-spin" />
              <span>{t('common.loading')}</span>
            </div>
          ) : subscriptions.length === 0 ? (
            <EmptyState
              compact
              icon={<Radio className="size-5" />}
              title={t('videoLibrary.feedEmptyTitle')}
              description={t('videoLibrary.feedEmptyDesc')}
            />
          ) : (
            <div className="divide-y divide-slate-200/80 dark:divide-zinc-800 rounded-xl border border-slate-200 dark:border-zinc-800 overflow-hidden">
              {subscriptions.map((sub) => {
                const isSyncing = syncingRuleId === sub.ruleId || Boolean(sub.isRunning);
                const isBusy = busyRuleId === sub.ruleId;
                return (
                  <div
                    key={sub.ruleId}
                    className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white dark:bg-zinc-900"
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <PlatformLogo platform={sub.sourcePlatform} className="size-4 shrink-0" />
                        <span className="text-sm font-semibold text-slate-900 dark:text-zinc-100 truncate">
                          {sub.creatorName}
                        </span>
                        <span className="text-xs text-slate-400">→</span>
                        <PlatformLogo platform={sub.targetPlatform} className="size-4 shrink-0" />
                        <span className="text-xs font-medium text-slate-700 dark:text-zinc-300 truncate">
                          {sub.targetPlaylistName || sub.targetPlaylistId}
                        </span>
                        {sub.scheduleCron && (
                          <Pill tone="neutral" mono>
                            <Clock className="size-3" aria-hidden="true" />
                            {sub.scheduleCron}
                          </Pill>
                        )}
                      </div>
                      <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-zinc-400 flex-wrap">
                        <span>
                          {t('videoLibrary.feedLimitItems', { count: sub.limit })}
                        </span>
                        {sub.sourcePlatform === 'bilibili' && sub.musicOnly && (
                          <span>· {t('videoLibrary.feedMusicOnly')}</span>
                        )}
                        {sub.lastRunSummary && (
                          <span className="font-mono text-[11px]">· {sub.lastRunSummary}</span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0 flex-wrap">
                      <Switch
                        checked={sub.enabled}
                        disabled={isBusy}
                        onChange={(checked) => void handleToggleEnabled(sub, checked)}
                        ariaLabel={t('videoLibrary.feedToggleEnabled')}
                        size="sm"
                      />
                      <Button
                        variant="primary"
                        size="xs"
                        loading={isSyncing}
                        onClick={() => void handleSyncSubscription(sub)}
                      >
                        {!isSyncing && <RefreshCw className="size-3" aria-hidden="true" />}
                        {t('videoLibrary.feedSyncNow')}
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        iconOnly
                        disabled={isBusy || isSyncing}
                        onClick={() => void handleDeleteSubscription(sub)}
                        aria-label={t('common.delete')}
                        title={t('common.delete')}
                      >
                        <Trash2 className="size-3.5 text-rose-500" />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
