import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  Clock,
  Link2,
  Play,
  Radar,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import {
  isVideoPlatform,
  type EphemeralArchiveOverviewDto,
  type EphemeralArchiveRuleDto,
  type EphemeralPlaylistCandidateDto,
  type EphemeralPlaylistKind,
  type PlatformAccountDto,
  type PlaylistSummary,
  type VideoMatchOptions,
} from '@tunesync/shared';
import { api } from '../api';
import { useI18n, type TranslationKey } from '../lib/i18n';
import { getPlatformLabel } from './Badges';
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
  Select,
  Switch,
  type SelectOption,
} from './ui';

interface EphemeralArchivePanelProps {
  accounts: PlatformAccountDto[];
  onNotify: (msg: string, isError?: boolean) => void;
  onSyncRule: (ruleId: string) => void;
  onRefreshParent: () => Promise<void>;
  busyRuleIds: ReadonlySet<string>;
}

const CREATE_NEW_PLAYLIST_VALUE = '__create_new__';

function kindLabelKey(kind: EphemeralPlaylistKind): TranslationKey {
  switch (kind) {
    case 'DAILY_RECOMMEND':
      return 'ephemeral.kindDaily';
    case 'DISCOVER_WEEKLY':
      return 'ephemeral.kindDiscover';
    case 'RELEASE_RADAR':
      return 'ephemeral.kindRadar';
    case 'MIX_ROTATING':
      return 'ephemeral.kindMix';
    case 'CUSTOM':
    default:
      return 'ephemeral.kindCustom';
  }
}

export function EphemeralArchivePanel({
  accounts,
  onNotify,
  onSyncRule,
  onRefreshParent,
  busyRuleIds,
}: EphemeralArchivePanelProps) {
  const { t, isEn } = useI18n();
  const [overview, setOverview] = useState<EphemeralArchiveOverviewDto | null>(null);
  const [scanning, setScanning] = useState(false);

  const [selectedCandidate, setSelectedCandidate] =
    useState<EphemeralPlaylistCandidateDto | null>(null);
  const [manualMode, setManualMode] = useState(false);
  const [manualSourceAccountId, setManualSourceAccountId] = useState('');
  const [manualSourcePlaylistInput, setManualSourcePlaylistInput] = useState('');
  const [manualSourceName, setManualSourceName] = useState('');
  const [targetAccountId, setTargetAccountId] = useState('');
  const [targetPlaylists, setTargetPlaylists] = useState<PlaylistSummary[]>([]);
  const [loadingPlaylists, setLoadingPlaylists] = useState(false);
  const [targetPlaylistId, setTargetPlaylistId] = useState(CREATE_NEW_PLAYLIST_VALUE);
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [ruleName, setRuleName] = useState('');
  const [pollIntervalMinutes, setPollIntervalMinutes] = useState(1440);
  const [videoOptions, setVideoOptions] = useState<VideoMatchOptions>(DEFAULT_VIDEO_MATCH_OPTIONS);
  const [submitting, setSubmitting] = useState(false);

  const writableAccounts = useMemo(
    () => accounts.filter((a) => a.authMode !== 'public_only'),
    [accounts],
  );

  const selectedTargetAccount = useMemo(
    () => writableAccounts.find((a) => a.id === targetAccountId),
    [writableAccounts, targetAccountId],
  );

  const loadOverview = useCallback(
    async (scan = true) => {
      setScanning(true);
      try {
        const res = await api.getEphemeralArchives({ scan });
        setOverview(res);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        setScanning(false);
      }
    },
    [onNotify],
  );

  useEffect(() => {
    void loadOverview(true);
  }, [loadOverview]);

  useEffect(() => {
    if ((!selectedCandidate && !manualMode) || !targetAccountId) {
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
  }, [selectedCandidate, manualMode, targetAccountId]);

  const openArchiveModal = (candidate: EphemeralPlaylistCandidateDto) => {
    setManualMode(false);
    setSelectedCandidate(candidate);
    const sameAccountWritable = writableAccounts.find((a) => a.id === candidate.accountId);
    setTargetAccountId(sameAccountWritable?.id ?? writableAccounts[0]?.id ?? '');
    setTargetPlaylistId(CREATE_NEW_PLAYLIST_VALUE);
    const suffix = t('ephemeral.archiveNameSuffix');
    setNewPlaylistName(`${candidate.playlistName}${suffix}`);
    setRuleName(`${candidate.playlistName}${suffix}`);
    setPollIntervalMinutes(candidate.recommendedPollMinutes);
    setVideoOptions(DEFAULT_VIDEO_MATCH_OPTIONS);
  };

  const openManualArchiveModal = () => {
    setSelectedCandidate(null);
    setManualMode(true);
    const firstSource = accounts[0];
    setManualSourceAccountId(firstSource?.id ?? '');
    setManualSourcePlaylistInput('');
    setManualSourceName('');
    const sameWritable = writableAccounts.find((a) => a.id === firstSource?.id);
    setTargetAccountId(sameWritable?.id ?? writableAccounts[0]?.id ?? '');
    setTargetPlaylistId(CREATE_NEW_PLAYLIST_VALUE);
    setNewPlaylistName('');
    setRuleName('');
    setPollIntervalMinutes(1440);
    setVideoOptions(DEFAULT_VIDEO_MATCH_OPTIONS);
  };

  const closeArchiveModal = () => {
    setSelectedCandidate(null);
    setManualMode(false);
  };

  const handleCreateArchive = async (e: React.FormEvent) => {
    e.preventDefault();
    if ((!selectedCandidate && !manualMode) || !targetAccountId) return;
    const effectiveSourceAccountId = manualMode
      ? manualSourceAccountId
      : selectedCandidate!.accountId;
    const effectiveSourcePlaylistId = manualMode
      ? manualSourcePlaylistInput.trim()
      : selectedCandidate!.playlistId;
    const effectiveSourceName = manualMode
      ? manualSourceName.trim() || effectiveSourcePlaylistId
      : selectedCandidate!.playlistName;

    if (!effectiveSourceAccountId || !effectiveSourcePlaylistId) return;
    const isNew = targetPlaylistId === CREATE_NEW_PLAYLIST_VALUE;
    if (isNew && !newPlaylistName.trim()) return;
    if (!isNew && !targetPlaylistId.trim()) return;

    const chosenPl = targetPlaylists.find((p) => p.id === targetPlaylistId);
    const includeVideo = selectedTargetAccount && isVideoPlatform(selectedTargetAccount.platform);

    setSubmitting(true);
    try {
      const created = await api.createEphemeralArchive({
        name: ruleName.trim() || undefined,
        sourceAccountId: effectiveSourceAccountId,
        sourcePlaylistId: effectiveSourcePlaylistId,
        sourcePlaylistName: effectiveSourceName,
        ephemeralKind: manualMode ? 'CUSTOM' : selectedCandidate!.ephemeralKind,
        targetAccountId,
        ...(isNew
          ? { createTargetPlaylistName: newPlaylistName.trim() }
          : {
              targetPlaylistId: targetPlaylistId.trim(),
              targetPlaylistName: chosenPl?.name,
            }),
        pollIntervalMinutes,
        videoOptions: includeVideo ? videoOptions : null,
        enabled: true,
      });
      await Promise.all([loadOverview(true), onRefreshParent()]);
      closeArchiveModal();
      onNotify(t('ephemeral.createSuccess', { name: created.name }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSubmitting(false);
    }
  };

  const handleToggleArchive = async (archive: EphemeralArchiveRuleDto) => {
    try {
      await api.updateRule(archive.ruleId, { enabled: !archive.enabled });
      await Promise.all([loadOverview(false), onRefreshParent()]);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleDeleteArchive = async (archive: EphemeralArchiveRuleDto) => {
    if (!confirm(t('ephemeral.deleteConfirm', { name: archive.name }))) return;
    try {
      await api.deleteRule(archive.ruleId);
      await Promise.all([loadOverview(true), onRefreshParent()]);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const allAccountOptions: SelectOption[] = accounts.map((acc) => ({
    value: acc.id,
    label: `${acc.displayName} (${getPlatformLabel(acc.platform, isEn)})`,
  }));

  const accountOptions: SelectOption[] = writableAccounts.map((acc) => ({
    value: acc.id,
    label: `${acc.displayName} (${getPlatformLabel(acc.platform, isEn)})`,
  }));

  const playlistOptions: SelectOption[] = [
    { value: CREATE_NEW_PLAYLIST_VALUE, label: t('ephemeral.modalCreateNew') },
    ...targetPlaylists.map((p) => ({
      value: p.id,
      label: p.trackCount !== undefined ? `${p.name} (${p.trackCount})` : p.name,
    })),
  ];

  const scheduleOptions: SelectOption[] = [
    { value: '720', label: t('ephemeral.schedule12h') },
    { value: '1440', label: t('ephemeral.schedule24h') },
    { value: '10080', label: t('ephemeral.schedule7d') },
  ];

  const candidates = overview?.candidates ?? [];
  const archives = overview?.archives ?? [];

  return (
    <div className="space-y-5">
      {/* Discovery Card */}
      <Card>
        <CardHeader
          icon={<Radar className="size-4 text-blue-600 dark:text-blue-400" />}
          title={t('ephemeral.title')}
          description={t('ephemeral.desc')}
          action={
            <div className="flex items-center gap-2 flex-wrap">
              <Button
                variant="secondary"
                size="sm"
                disabled={accounts.length === 0 || writableAccounts.length === 0}
                onClick={openManualArchiveModal}
              >
                <Link2 className="size-3.5" />
                {t('ephemeral.manualAddBtn')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                loading={scanning}
                onClick={() => void loadOverview(true)}
              >
                {!scanning && <RefreshCw className="size-3.5" />}
                {scanning ? t('ephemeral.scanning') : t('ephemeral.scanBtn')}
              </Button>
            </div>
          }
        />
        <CardBody className="space-y-4">
          <p className="text-[12px] text-slate-500 dark:text-zinc-400 leading-relaxed">
            {t('ephemeral.discoveryTip')}
          </p>
          {overview && overview.warnings.length > 0 && (
            <AlertBanner
              tone="warning"
              title={t('ephemeral.candidatesTitle')}
              description={overview.warnings.join(' | ')}
            />
          )}

          {candidates.length === 0 ? (
            <EmptyState
              icon={<Clock className="size-5" />}
              title={t('ephemeral.candidatesTitle')}
              description={t('ephemeral.candidatesEmpty')}
            />
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
              {candidates.map((cand) => (
                <div
                  key={`${cand.accountId}:${cand.playlistId}`}
                  className="rounded-xl border border-slate-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/60 p-3.5 flex flex-col justify-between gap-3"
                >
                  <div className="space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <PlatformLogo platform={cand.platform} className="size-[18px]" />
                        <div className="min-w-0">
                          <div className="font-semibold text-[13.5px] text-slate-900 dark:text-zinc-100 truncate">
                            {cand.playlistName}
                          </div>
                          <div className="text-[11.5px] text-slate-500 dark:text-zinc-400 truncate">
                            {cand.accountName}
                          </div>
                        </div>
                      </div>
                      <Pill tone={cand.refreshCadence === 'daily' ? 'warning' : 'info'}>
                        {cand.refreshCadence === 'daily'
                          ? t('ephemeral.cadenceDaily')
                          : t('ephemeral.cadenceWeekly')}
                      </Pill>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Pill tone="neutral">{t(kindLabelKey(cand.ephemeralKind))}</Pill>
                      {cand.isVirtual && <Pill tone="info">{t('ephemeral.virtualTag')}</Pill>}
                      {cand.trackCount !== undefined && (
                        <Pill tone="neutral" mono>
                          {cand.trackCount}
                        </Pill>
                      )}
                    </div>

                    {cand.description && (
                      <p className="text-[12px] text-slate-500 dark:text-zinc-400 line-clamp-2">
                        {cand.description}
                      </p>
                    )}
                  </div>

                  <div className="pt-2 border-t border-slate-100 dark:border-zinc-800/80 flex items-center justify-between gap-2">
                    {cand.alreadyArchivedRuleId ? (
                      <span className="inline-flex items-center gap-1 text-[12px] font-medium text-emerald-600 dark:text-emerald-400">
                        <CheckCircle2 className="size-3.5" />
                        {t('ephemeral.alreadyArchived')}
                      </span>
                    ) : (
                      <span className="text-[11.5px] text-slate-400 dark:text-zinc-500">
                        APPEND_ONLY
                      </span>
                    )}
                    <Button
                      variant={cand.alreadyArchivedRuleId ? 'secondary' : 'primary'}
                      size="sm"
                      disabled={writableAccounts.length === 0}
                      onClick={() => openArchiveModal(cand)}
                    >
                      <Archive className="size-3.5" />
                      {t('ephemeral.startArchiveBtn')}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardBody>
      </Card>

      {/* Active Permanent Archives */}
      <Card>
        <CardHeader
          icon={<Archive className="size-4 text-emerald-600 dark:text-emerald-400" />}
          title={t('ephemeral.activeArchivesTitle')}
        />
        <CardBody>
          {archives.length === 0 ? (
            <EmptyState
              icon={<Archive className="size-5" />}
              title={t('ephemeral.activeArchivesTitle')}
              description={t('ephemeral.activeArchivesEmpty')}
            />
          ) : (
            <div className="space-y-3">
              {archives.map((arch) => {
                const isRunning = busyRuleIds.has(arch.ruleId);
                return (
                  <div
                    key={arch.ruleId}
                    className="rounded-xl border border-slate-200 dark:border-zinc-800 p-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
                  >
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-semibold text-[14px] text-slate-900 dark:text-zinc-100">
                          {arch.name}
                        </span>
                        <Pill tone="info">{t(kindLabelKey(arch.ephemeralKind))}</Pill>
                        <Pill tone="success" mono>
                          {t('ephemeral.archivedTracks', { count: arch.archivedTracksCount })}
                        </Pill>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[12px] text-slate-500 dark:text-zinc-400">
                        <PlatformLogo platform={arch.sourcePlatform} className="size-3.5" />
                        <span>
                          {arch.sourceAccountName}: {arch.sourcePlaylistName || arch.sourcePlaylistId}
                        </span>
                        <span>-&gt;</span>
                        <PlatformLogo platform={arch.targetPlatform} className="size-3.5" />
                        <span className="font-medium text-slate-700 dark:text-zinc-200">
                          {arch.targetAccountName}: {arch.targetPlaylistName || arch.targetPlaylistId}
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <Switch
                        checked={arch.enabled}
                        onChange={() => void handleToggleArchive(arch)}
                      />
                      <Button
                        variant="primary"
                        size="sm"
                        loading={isRunning}
                        onClick={() => onSyncRule(arch.ruleId)}
                      >
                        {!isRunning && <Play className="size-3.5" />}
                        {t('ephemeral.syncNow')}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => void handleDeleteArchive(arch)}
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

      {/* Setup Permanent Archive Modal (Discovered or Manual URL) */}
      <Modal
        open={Boolean(selectedCandidate) || manualMode}
        onClose={closeArchiveModal}
        title={manualMode ? t('ephemeral.manualModalTitle') : t('ephemeral.modalTitle')}
        size="md"
      >
        {(selectedCandidate || manualMode) && (
          <form onSubmit={handleCreateArchive} className="space-y-4">
            {selectedCandidate ? (
              <div className="rounded-lg bg-slate-50 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 p-3 flex items-center gap-2.5">
                <PlatformLogo platform={selectedCandidate.platform} className="size-5" />
                <div className="min-w-0">
                  <div className="text-[11.5px] text-slate-500 dark:text-zinc-400">
                    {t('ephemeral.modalSourceLabel')}
                  </div>
                  <div className="font-semibold text-[13.5px] text-slate-900 dark:text-zinc-100 truncate">
                    {selectedCandidate.playlistName} ({selectedCandidate.accountName})
                  </div>
                </div>
              </div>
            ) : (
              <div className="space-y-3 rounded-lg bg-slate-50/70 dark:bg-zinc-900/60 border border-slate-200 dark:border-zinc-800 p-3.5">
                <FormField label={t('ephemeral.manualSourceAccount')}>
                  <Select
                    value={manualSourceAccountId}
                    options={allAccountOptions}
                    onChange={(e) => setManualSourceAccountId(e.target.value)}
                  />
                </FormField>
                <FormField label={t('ephemeral.manualSourcePlaylist')}>
                  <Input
                    value={manualSourcePlaylistInput}
                    onChange={(e) => setManualSourcePlaylistInput(e.target.value)}
                    placeholder={t('ephemeral.manualSourcePlaylistPh')}
                    required
                  />
                </FormField>
                <FormField label={t('ephemeral.manualSourceName')}>
                  <Input
                    value={manualSourceName}
                    onChange={(e) => {
                      const v = e.target.value;
                      setManualSourceName(v);
                      if (v.trim()) {
                        const suffix = t('ephemeral.archiveNameSuffix');
                        setRuleName(`${v.trim()}${suffix}`);
                        if (targetPlaylistId === CREATE_NEW_PLAYLIST_VALUE) {
                          setNewPlaylistName(`${v.trim()}${suffix}`);
                        }
                      }
                    }}
                    placeholder={t('ephemeral.manualSourceNamePh')}
                  />
                </FormField>
              </div>
            )}

            <FormField label={t('ephemeral.modalRuleName')}>
              <Input
                value={ruleName}
                onChange={(e) => setRuleName(e.target.value)}
                required
              />
            </FormField>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              <FormField label={t('ephemeral.modalTargetAccount')}>
                <Select
                  value={targetAccountId}
                  options={accountOptions}
                  onChange={(e) => {
                    setTargetAccountId(e.target.value);
                    setTargetPlaylistId(CREATE_NEW_PLAYLIST_VALUE);
                  }}
                />
              </FormField>

              <FormField label={t('ephemeral.modalTargetPlaylist')}>
                <Select
                  value={targetPlaylistId}
                  options={playlistOptions}
                  disabled={loadingPlaylists}
                  onChange={(e) => setTargetPlaylistId(e.target.value)}
                />
              </FormField>
            </div>

            {targetPlaylistId === CREATE_NEW_PLAYLIST_VALUE && (
              <FormField label={t('ephemeral.modalNewPlaylistName')}>
                <Input
                  value={newPlaylistName}
                  onChange={(e) => setNewPlaylistName(e.target.value)}
                  required
                />
              </FormField>
            )}

            <FormField label={t('ephemeral.modalSchedule')}>
              <Select
                value={String(pollIntervalMinutes)}
                options={scheduleOptions}
                onChange={(e) => setPollIntervalMinutes(Number(e.target.value) || 1440)}
              />
            </FormField>

            {selectedTargetAccount && isVideoPlatform(selectedTargetAccount.platform) && (
              <VideoMatchOptionsPanel
                targetPlatform={selectedTargetAccount.platform}
                value={videoOptions}
                onChange={setVideoOptions}
                targetAccountId={selectedTargetAccount.id}
              />
            )}

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800">
              <Button type="button" variant="secondary" onClick={closeArchiveModal}>
                {t('common.cancel')}
              </Button>
              <Button type="submit" variant="primary" loading={submitting}>
                <Archive className="size-3.5" />
                {t('ephemeral.startArchiveBtn')}
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}
