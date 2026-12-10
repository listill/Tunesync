import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  Eye,
  Filter,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  Sparkles,
  Star,
  Tag,
  Trash2,
  X,
} from 'lucide-react';
import {
  isVideoPlatform,
  type DurationBucket,
  type LibraryFiltersDto,
  type Platform,
  type PlatformAccountDto,
  type PlaylistSummary,
  type SmartPlaylistFilter,
  type SmartPlaylistPreviewDto,
  type SmartPlaylistRuleDto,
  type SmartPlaylistRunResultDto,
  type SmartPlaylistSort,
  type TrackDecade,
  type TrackLanguage,
  type TrackVersionType,
  type VersionPolicy,
  type VideoMatchOptions,
} from '@tunesync/shared';
import { api } from '../api';
import { useI18n, type TranslationKey } from '../lib/i18n';
import { getPlatformLabel, VersionBadge } from './Badges';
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
  cn,
  type SelectOption,
} from './ui';

interface SmartPlaylistsPanelProps {
  accounts: PlatformAccountDto[];
  onNotify: (msg: string, isError?: boolean) => void;
}

const CREATE_NEW_PLAYLIST_VALUE = '__create_new__';

const VERSION_OPTIONS: TrackVersionType[] = [
  'STUDIO',
  'LIVE',
  'ACOUSTIC',
  'REMIX',
  'INSTRUMENTAL',
];

const LANGUAGE_OPTIONS: Array<{ value: TrackLanguage; key: TranslationKey }> = [
  { value: 'zh', key: 'library.langZh' },
  { value: 'yue', key: 'library.langYue' },
  { value: 'en', key: 'library.langEn' },
  { value: 'ja', key: 'library.langJa' },
  { value: 'ko', key: 'library.langKo' },
  { value: 'other', key: 'library.langOther' },
];

const DECADE_OPTIONS: TrackDecade[] = ['pre1980', '1980s', '1990s', '2000s', '2010s', '2020s'];

const DURATION_OPTIONS: Array<{ value: DurationBucket; key: TranslationKey }> = [
  { value: 'short', key: 'smartPlaylists.durationShort' },
  { value: 'medium', key: 'smartPlaylists.durationMedium' },
  { value: 'long', key: 'smartPlaylists.durationLong' },
];

function isPublicOnlyAccount(acc?: PlatformAccountDto): boolean {
  if (!acc) return false;
  return acc.authMode === 'public_only';
}

function toggleArrayItem<T>(list: T[] | undefined, item: T): T[] {
  const arr = list ?? [];
  return arr.includes(item) ? arr.filter((x) => x !== item) : [...arr, item];
}

export function SmartPlaylistsPanel({ accounts, onNotify }: SmartPlaylistsPanelProps) {
  const { t, isEn } = useI18n();
  const [rules, setRules] = useState<SmartPlaylistRuleDto[]>([]);
  const [loading, setLoading] = useState(true);
  const [libraryFilters, setLibraryFilters] = useState<LibraryFiltersDto | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editingRuleId, setEditingRuleId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [filters, setFilters] = useState<SmartPlaylistFilter>({
    excludeDead: true,
    excludeArchived: true,
    maxTracks: 100,
    sort: 'recent',
  });
  const [tagDraft, setTagDraft] = useState('');
  const [artistsDraft, setArtistsDraft] = useState('');

  const [targetAccountId, setTargetAccountId] = useState('');
  const [targetPlaylists, setTargetPlaylists] = useState<PlaylistSummary[]>([]);
  const [loadingPlaylists, setLoadingPlaylists] = useState(false);
  const [targetPlaylistId, setTargetPlaylistId] = useState('');
  const [newPlaylistName, setNewPlaylistName] = useState('');
  const [syncMode, setSyncMode] = useState<'APPEND_ONLY' | 'MIRROR'>('APPEND_ONLY');
  const [versionPolicy, setVersionPolicy] = useState<VersionPolicy>('PREFER_STUDIO');
  const [pollIntervalMinutes, setPollIntervalMinutes] = useState<number>(360);
  const [videoOptions, setVideoOptions] = useState<VideoMatchOptions>(DEFAULT_VIDEO_MATCH_OPTIONS);
  const [saving, setSaving] = useState(false);

  const [preview, setPreview] = useState<SmartPlaylistPreviewDto | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  const [runningRuleId, setRunningRuleId] = useState<string | null>(null);
  const [runModalResult, setRunModalResult] = useState<SmartPlaylistRunResultDto | null>(null);

  const writableAccounts = useMemo(
    () => accounts.filter((a) => !isPublicOnlyAccount(a)),
    [accounts],
  );

  const selectedTargetAccount = useMemo(
    () => writableAccounts.find((a) => a.id === targetAccountId),
    [writableAccounts, targetAccountId],
  );

  const loadRules = useCallback(async () => {
    setLoading(true);
    try {
      const [list, libF] = await Promise.all([
        api.getSmartPlaylists(),
        api.getLibraryFilters().catch(() => null),
      ]);
      setRules(list);
      if (libF) setLibraryFilters(libF);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadRules();
  }, [loadRules]);

  const loadPlaylistsForAccount = useCallback(async (accId: string) => {
    if (!accId) {
      setTargetPlaylists([]);
      return;
    }
    setLoadingPlaylists(true);
    try {
      const list = await api.getPlaylists(accId);
      setTargetPlaylists(list);
    } catch {
      setTargetPlaylists([]);
    } finally {
      setLoadingPlaylists(false);
    }
  }, []);

  useEffect(() => {
    if (modalOpen && targetAccountId) {
      void loadPlaylistsForAccount(targetAccountId);
    }
  }, [modalOpen, targetAccountId, loadPlaylistsForAccount]);

  const buildEffectiveFilters = useCallback(
    (baseFilters: SmartPlaylistFilter, artistsInput: string): SmartPlaylistFilter => {
      const parsedArtists = artistsInput
        .split(/[,，/]/)
        .map((s) => s.trim())
        .filter(Boolean);
      return {
        ...baseFilters,
        artists: parsedArtists.length > 0 ? parsedArtists : undefined,
      };
    },
    [],
  );

  const runLivePreview = useCallback(
    async (f: SmartPlaylistFilter, artistsInput: string) => {
      setPreviewLoading(true);
      try {
        const eff = buildEffectiveFilters(f, artistsInput);
        const res = await api.previewSmartPlaylist(eff, eff.maxTracks ?? 100);
        setPreview(res);
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        setPreviewLoading(false);
      }
    },
    [buildEffectiveFilters, onNotify],
  );

  const openCreateModal = (preset?: {
    name: string;
    description: string;
    filters: SmartPlaylistFilter;
    versionPolicy?: VersionPolicy;
    preferVideoAccount?: boolean;
  }) => {
    setEditingRuleId(null);
    const defaultFilters: SmartPlaylistFilter = preset?.filters ?? {
      excludeDead: true,
      excludeArchived: true,
      maxTracks: 100,
      sort: 'recent',
    };
    setName(preset?.name ?? '');
    setDescription(preset?.description ?? '');
    setFilters(defaultFilters);
    setArtistsDraft((defaultFilters.artists ?? []).join(', '));
    setTagDraft('');
    setSyncMode('APPEND_ONLY');
    setVersionPolicy(preset?.versionPolicy ?? 'PREFER_STUDIO');
    setPollIntervalMinutes(360);
    setVideoOptions({
      ...DEFAULT_VIDEO_MATCH_OPTIONS,
      ...(defaultFilters.versionTypes?.includes('LIVE')
        ? {
            contentMode: 'LIVE_PERFORMANCE',
            contentPriorities: ['LIVE_PERFORMANCE'],
          }
        : {}),
    });

    const preferredAcc = preset?.preferVideoAccount
      ? writableAccounts.find((a) => isVideoPlatform(a.platform)) ?? writableAccounts[0]
      : writableAccounts[0];
    setTargetAccountId(preferredAcc?.id ?? '');
    setTargetPlaylistId(CREATE_NEW_PLAYLIST_VALUE);
    setNewPlaylistName(preset?.name ?? '');
    setModalOpen(true);
    void runLivePreview(defaultFilters, (defaultFilters.artists ?? []).join(', '));
  };

  const openEditModal = (rule: SmartPlaylistRuleDto) => {
    setEditingRuleId(rule.id);
    setName(rule.name);
    setDescription(rule.description ?? '');
    setFilters(rule.filters);
    setArtistsDraft((rule.filters.artists ?? []).join(', '));
    setTagDraft('');
    setTargetAccountId(rule.targetAccountId);
    setTargetPlaylistId(rule.targetPlaylistId);
    setNewPlaylistName('');
    setSyncMode(rule.syncMode);
    setVersionPolicy(rule.versionPolicy);
    setPollIntervalMinutes(rule.pollIntervalMinutes);
    setVideoOptions(rule.videoOptions ?? DEFAULT_VIDEO_MATCH_OPTIONS);
    setModalOpen(true);
    void runLivePreview(rule.filters, (rule.filters.artists ?? []).join(', '));
  };

  const handleAddTag = (rawTag: string) => {
    const cleaned = rawTag.trim();
    if (!cleaned) return;
    setFilters((prev) => {
      const existing = prev.tags ?? [];
      if (existing.some((x) => x.toLowerCase() === cleaned.toLowerCase())) return prev;
      return { ...prev, tags: [...existing, cleaned] };
    });
    setTagDraft('');
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !targetAccountId) return;
    const isCreatingNewPl = targetPlaylistId === CREATE_NEW_PLAYLIST_VALUE;
    if (!editingRuleId && isCreatingNewPl && !newPlaylistName.trim()) return;
    if (!isCreatingNewPl && !targetPlaylistId.trim()) return;

    const effFilters = buildEffectiveFilters(filters, artistsDraft);
    const chosenPl = targetPlaylists.find((p) => p.id === targetPlaylistId);
    const includeVideo = selectedTargetAccount && isVideoPlatform(selectedTargetAccount.platform);

    setSaving(true);
    try {
      if (editingRuleId) {
        await api.updateSmartPlaylist(editingRuleId, {
          name: name.trim(),
          description: description.trim() || null,
          filters: effFilters,
          targetAccountId,
          targetPlaylistId: targetPlaylistId.trim(),
          targetPlaylistName: chosenPl?.name ?? null,
          syncMode,
          versionPolicy,
          videoOptions: includeVideo ? videoOptions : null,
          pollIntervalMinutes,
        });
        await loadRules();
        setModalOpen(false);
        onNotify(t('smartPlaylists.updatedMsg', { name: name.trim() }));
      } else {
        await api.createSmartPlaylist({
          name: name.trim(),
          description: description.trim() || undefined,
          filters: effFilters,
          targetAccountId,
          ...(isCreatingNewPl
            ? { createPlaylistName: newPlaylistName.trim() }
            : {
                targetPlaylistId: targetPlaylistId.trim(),
                targetPlaylistName: chosenPl?.name,
              }),
          syncMode,
          versionPolicy,
          videoOptions: includeVideo ? videoOptions : null,
          pollIntervalMinutes,
          enabled: true,
        });
        await loadRules();
        setModalOpen(false);
        onNotify(t('smartPlaylists.createdMsg', { name: name.trim() }));
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSaving(false);
    }
  };

  const handleToggleEnabled = async (rule: SmartPlaylistRuleDto) => {
    try {
      await api.updateSmartPlaylist(rule.id, { enabled: !rule.enabled });
      await loadRules();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleDelete = async (rule: SmartPlaylistRuleDto) => {
    if (!confirm(t('smartPlaylists.deleteConfirm', { name: rule.name }))) return;
    try {
      await api.deleteSmartPlaylist(rule.id);
      await loadRules();
      onNotify(t('smartPlaylists.deletedMsg', { name: rule.name }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleRunRule = async (ruleId: string, dryRun: boolean) => {
    setRunningRuleId(ruleId);
    try {
      const res = await api.runSmartPlaylist(ruleId, dryRun);
      setRunModalResult(res);
      if (!dryRun) {
        await loadRules();
        onNotify(res.message);
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setRunningRuleId(null);
    }
  };

  const accountSelectOptions: SelectOption[] = writableAccounts.map((acc) => ({
    value: acc.id,
    label: `${acc.displayName} (${getPlatformLabel(acc.platform, isEn)})`,
  }));

  const playlistSelectOptions: SelectOption[] = [
    ...(!editingRuleId
      ? [{ value: CREATE_NEW_PLAYLIST_VALUE, label: t('smartPlaylists.createNewOption') }]
      : []),
    ...targetPlaylists.map((p) => ({
      value: p.id,
      label: p.trackCount !== undefined ? `${p.name} (${p.trackCount})` : p.name,
    })),
  ];

  const scheduleOptions: SelectOption[] = [
    { value: '0', label: t('smartPlaylists.scheduleManual') },
    { value: '60', label: t('smartPlaylists.schedule1h') },
    { value: '360', label: t('smartPlaylists.schedule6h') },
    { value: '1440', label: t('smartPlaylists.schedule24h') },
    { value: '10080', label: t('smartPlaylists.scheduleWeekly') },
  ];

  const sortOptions: SelectOption[] = [
    { value: 'recent', label: t('smartPlaylists.sortRecent') },
    { value: 'starred', label: t('smartPlaylists.sortStarred') },
    { value: 'platforms', label: t('smartPlaylists.sortPlatforms') },
    { value: 'title', label: t('smartPlaylists.sortTitle') },
    { value: 'artist', label: t('smartPlaylists.sortArtist') },
    { value: 'duration', label: t('smartPlaylists.sortDuration') },
  ];

  const syncModeOptions: SelectOption[] = [
    { value: 'APPEND_ONLY', label: t('smartPlaylists.modeAppend') },
    { value: 'MIRROR', label: t('smartPlaylists.modeMirror') },
  ];

  const availablePlatforms: Platform[] = useMemo(() => {
    const set = new Set<Platform>();
    for (const acc of accounts) set.add(acc.platform);
    for (const p of libraryFilters?.platforms ?? []) set.add(p.platform);
    return Array.from(set);
  }, [accounts, libraryFilters]);

  return (
    <div className="space-y-5">
      {/* Header + Quick Presets */}
      <Card>
        <CardHeader
          icon={<Sparkles className="size-4 text-blue-600 dark:text-blue-400" />}
          title={t('smartPlaylists.title')}
          description={t('smartPlaylists.desc')}
          action={
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="sm" onClick={() => void loadRules()} loading={loading}>
                {!loading && <RefreshCw className="size-3.5" />}
                {t('common.refresh')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={writableAccounts.length === 0}
                onClick={() => openCreateModal()}
              >
                <Plus className="size-3.5" />
                {t('smartPlaylists.createBtn')}
              </Button>
            </div>
          }
        />
        <CardBody className="pt-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[12px] text-slate-500 dark:text-zinc-400">
              {t('smartPlaylists.quickPresets')}
            </span>
            <button
              type="button"
              disabled={writableAccounts.length === 0}
              onClick={() =>
                openCreateModal({
                  name: t('smartPlaylists.presetLive'),
                  description: t('smartPlaylists.descPlaceholder'),
                  filters: {
                    versionTypes: ['LIVE'],
                    excludeDead: true,
                    excludeArchived: true,
                    maxTracks: 100,
                    sort: 'recent',
                  },
                  versionPolicy: 'PREFER_LIVE',
                  preferVideoAccount: true,
                })
              }
              className="px-2.5 py-1 rounded-full text-[12px] font-medium bg-amber-50 text-amber-700 hover:bg-amber-100 dark:bg-amber-950/40 dark:text-amber-300 dark:hover:bg-amber-950/60 border border-amber-200/70 dark:border-amber-800/50 cursor-pointer disabled:opacity-40"
            >
              {t('smartPlaylists.presetLive')}
            </button>
            <button
              type="button"
              disabled={writableAccounts.length === 0}
              onClick={() =>
                openCreateModal({
                  name: t('smartPlaylists.presetStarred'),
                  description: '',
                  filters: {
                    onlyStarred: true,
                    excludeDead: true,
                    excludeArchived: true,
                    maxTracks: 150,
                    sort: 'starred',
                  },
                })
              }
              className="px-2.5 py-1 rounded-full text-[12px] font-medium bg-blue-50 text-blue-700 hover:bg-blue-100 dark:bg-blue-950/40 dark:text-blue-300 dark:hover:bg-blue-950/60 border border-blue-200/70 dark:border-blue-800/50 cursor-pointer disabled:opacity-40"
            >
              {t('smartPlaylists.presetStarred')}
            </button>
            <button
              type="button"
              disabled={writableAccounts.length === 0}
              onClick={() =>
                openCreateModal({
                  name: t('smartPlaylists.preset90sCanto'),
                  description: '',
                  filters: {
                    languages: ['zh', 'yue'],
                    decades: ['1990s'],
                    excludeDead: true,
                    excludeArchived: true,
                    maxTracks: 120,
                    sort: 'recent',
                  },
                })
              }
              className="px-2.5 py-1 rounded-full text-[12px] font-medium bg-emerald-50 text-emerald-700 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:text-emerald-300 dark:hover:bg-emerald-950/60 border border-emerald-200/70 dark:border-emerald-800/50 cursor-pointer disabled:opacity-40"
            >
              {t('smartPlaylists.preset90sCanto')}
            </button>
            <button
              type="button"
              disabled={writableAccounts.length === 0}
              onClick={() =>
                openCreateModal({
                  name: t('smartPlaylists.presetMultiPlatform'),
                  description: '',
                  filters: {
                    excludeDead: true,
                    excludeArchived: true,
                    maxTracks: 80,
                    sort: 'platforms',
                  },
                })
              }
              className="px-2.5 py-1 rounded-full text-[12px] font-medium bg-slate-100 text-slate-700 hover:bg-slate-200/80 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700 border border-slate-200/80 dark:border-zinc-700 cursor-pointer disabled:opacity-40"
            >
              {t('smartPlaylists.presetMultiPlatform')}
            </button>
          </div>
        </CardBody>
      </Card>

      {/* Rules List */}
      {!loading && rules.length === 0 ? (
        <EmptyState
          icon={<Filter className="size-5" />}
          title={t('smartPlaylists.emptyTitle')}
          description={t('smartPlaylists.emptyDesc')}
          action={
            <Button
              variant="primary"
              size="sm"
              disabled={writableAccounts.length === 0}
              onClick={() => openCreateModal()}
            >
              <Plus className="size-3.5" />
              {t('smartPlaylists.createBtn')}
            </Button>
          }
        />
      ) : (
        <div className="grid grid-cols-1 gap-3.5">
          {rules.map((rule) => {
            const busy = runningRuleId === rule.id;
            return (
              <Card key={rule.id}>
                <CardBody className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                  <div className="min-w-0 flex-1 space-y-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-[14.5px] text-slate-900 dark:text-zinc-100 truncate">
                        {rule.name}
                      </span>
                      <Pill tone="info" mono>
                        {t('smartPlaylists.matchedCount', {
                          count: rule.matchedCountPreview ?? rule.lastMatchedCount,
                        })}
                      </Pill>
                      <Pill tone={rule.syncMode === 'MIRROR' ? 'warning' : 'neutral'}>
                        {rule.syncMode}
                      </Pill>
                      {rule.lastStatus === 'SUCCESS' && (
                        <Pill tone="success">
                          {t('smartPlaylists.lastRunStats', {
                            added: rule.lastAddedCount,
                            matched: rule.lastMatchedCount,
                          })}
                        </Pill>
                      )}
                      {rule.lastStatus === 'FAILED' && <Pill tone="error">FAILED</Pill>}
                    </div>

                    {rule.description && (
                      <p className="text-[12.5px] text-slate-500 dark:text-zinc-400">
                        {rule.description}
                      </p>
                    )}

                    {/* Filter badges */}
                    <div className="flex flex-wrap items-center gap-1.5 text-[11.5px]">
                      {rule.filters.onlyStarred && (
                        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 text-amber-700 dark:bg-amber-950/40 dark:text-amber-300">
                          <Star className="size-3 fill-current" />
                          {t('smartPlaylists.onlyStarred')}
                        </span>
                      )}
                      {(rule.filters.versionTypes ?? []).map((vt) => (
                        <VersionBadge key={vt} version={vt} />
                      ))}
                      {(rule.filters.tags ?? []).map((tag) => (
                        <span
                          key={tag}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-blue-50 text-blue-700 dark:bg-blue-950/40 dark:text-blue-300"
                        >
                          <Tag className="size-2.5" />
                          {tag}
                        </span>
                      ))}
                      {(rule.filters.languages ?? []).map((lang) => (
                        <Pill key={lang} tone="neutral">
                          {lang.toUpperCase()}
                        </Pill>
                      ))}
                      {(rule.filters.decades ?? []).map((dec) => (
                        <Pill key={dec} tone="neutral" mono>
                          {dec}
                        </Pill>
                      ))}
                      {(rule.filters.artists ?? []).map((art) => (
                        <Pill key={art} tone="neutral">
                          {art}
                        </Pill>
                      ))}
                    </div>

                    {/* Target info */}
                    <div className="flex flex-wrap items-center gap-2 text-[12px] text-slate-500 dark:text-zinc-400">
                      <PlatformLogo platform={rule.targetPlatform} className="size-4" />
                      <span className="font-medium text-slate-700 dark:text-zinc-300">
                        {rule.targetAccountName}
                      </span>
                      <span>-&gt;</span>
                      <span className="text-slate-800 dark:text-zinc-200 font-medium">
                        {rule.targetPlaylistName || rule.targetPlaylistId}
                      </span>
                      <span className="text-slate-400 dark:text-zinc-500">
                        {rule.lastRunAt
                          ? new Date(rule.lastRunAt).toLocaleString()
                          : t('smartPlaylists.neverRun')}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 flex-wrap shrink-0">
                    <Switch
                      checked={rule.enabled}
                      onChange={() => void handleToggleEnabled(rule)}
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={busy}
                      onClick={() => void handleRunRule(rule.id, true)}
                    >
                      {!busy && <Eye className="size-3.5" />}
                      {t('smartPlaylists.dryRunBtn')}
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      loading={busy}
                      onClick={() => void handleRunRule(rule.id, false)}
                    >
                      {!busy && <Play className="size-3.5" />}
                      {t('smartPlaylists.runNowBtn')}
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => openEditModal(rule)}>
                      <Pencil className="size-3.5" />
                    </Button>
                    <Button variant="ghost" size="sm" onClick={() => void handleDelete(rule)}>
                      <Trash2 className="size-3.5 text-rose-500" />
                    </Button>
                  </div>
                </CardBody>
              </Card>
            );
          })}
        </div>
      )}

      {/* Create / Edit Modal */}
      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingRuleId ? t('smartPlaylists.editTitle') : t('smartPlaylists.createTitle')}
        size="lg"
      >
        <form onSubmit={handleSave} className="space-y-5">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
            <FormField label={t('smartPlaylists.nameLabel')}>
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={t('smartPlaylists.namePlaceholder')}
                required
              />
            </FormField>
            <FormField label={t('smartPlaylists.descLabel')}>
              <Input
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder={t('smartPlaylists.descPlaceholder')}
              />
            </FormField>
          </div>

          {/* Filter Builder */}
          <div className="rounded-xl border border-slate-200 dark:border-zinc-800 p-4 space-y-4 bg-slate-50/50 dark:bg-zinc-900/40">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[13px] font-semibold text-slate-800 dark:text-zinc-200">
                <Filter className="size-3.5 text-blue-600 dark:text-blue-400" />
                {t('smartPlaylists.filterSection')}
              </div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                loading={previewLoading}
                onClick={() => void runLivePreview(filters, artistsDraft)}
              >
                {!previewLoading && <RefreshCw className="size-3.5" />}
                {t('smartPlaylists.previewBtn')}
              </Button>
            </div>

            {/* Version Types */}
            <div className="space-y-1.5">
              <div className="text-[12px] font-medium text-slate-600 dark:text-zinc-400">
                {t('smartPlaylists.versionTypes')}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {VERSION_OPTIONS.map((vt) => {
                  const active = (filters.versionTypes ?? []).includes(vt);
                  return (
                    <button
                      key={vt}
                      type="button"
                      onClick={() =>
                        setFilters((prev) => ({
                          ...prev,
                          versionTypes: toggleArrayItem(prev.versionTypes, vt),
                        }))
                      }
                      className={cn(
                        'px-2.5 py-1 rounded-lg text-[12px] font-medium border cursor-pointer',
                        active
                          ? 'bg-blue-600 text-white border-blue-600'
                          : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-zinc-700',
                      )}
                    >
                      {t(`badges.version.${vt}` as TranslationKey)}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Languages & Decades */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              <div className="space-y-1.5">
                <div className="text-[12px] font-medium text-slate-600 dark:text-zinc-400">
                  {t('smartPlaylists.languages')}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {LANGUAGE_OPTIONS.map((opt) => {
                    const active = (filters.languages ?? []).includes(opt.value);
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() =>
                          setFilters((prev) => ({
                            ...prev,
                            languages: toggleArrayItem(prev.languages, opt.value),
                          }))
                        }
                        className={cn(
                          'px-2.5 py-1 rounded-lg text-[12px] font-medium border cursor-pointer',
                          active
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-zinc-700',
                        )}
                      >
                        {t(opt.key)}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-1.5">
                <div className="text-[12px] font-medium text-slate-600 dark:text-zinc-400">
                  {t('smartPlaylists.decades')}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {DECADE_OPTIONS.map((dec) => {
                    const active = (filters.decades ?? []).includes(dec);
                    return (
                      <button
                        key={dec}
                        type="button"
                        onClick={() =>
                          setFilters((prev) => ({
                            ...prev,
                            decades: toggleArrayItem(prev.decades, dec),
                          }))
                        }
                        className={cn(
                          'px-2.5 py-1 rounded-lg text-[12px] font-medium font-mono border cursor-pointer',
                          active
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-zinc-700',
                        )}
                      >
                        {dec}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Duration & Source Platforms */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              <div className="space-y-1.5">
                <div className="text-[12px] font-medium text-slate-600 dark:text-zinc-400">
                  {t('smartPlaylists.durationBuckets')}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {DURATION_OPTIONS.map((opt) => {
                    const active = (filters.durationBuckets ?? []).includes(opt.value);
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() =>
                          setFilters((prev) => ({
                            ...prev,
                            durationBuckets: toggleArrayItem(prev.durationBuckets, opt.value),
                          }))
                        }
                        className={cn(
                          'px-2.5 py-1 rounded-lg text-[12px] font-medium border cursor-pointer',
                          active
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-zinc-700',
                        )}
                      >
                        {t(opt.key)}
                      </button>
                    );
                  })}
                </div>
              </div>

              {availablePlatforms.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[12px] font-medium text-slate-600 dark:text-zinc-400">
                    {t('smartPlaylists.platforms')}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {availablePlatforms.map((p) => {
                      const active = (filters.platforms ?? []).includes(p);
                      return (
                        <button
                          key={p}
                          type="button"
                          onClick={() =>
                            setFilters((prev) => ({
                              ...prev,
                              platforms: toggleArrayItem(prev.platforms, p),
                            }))
                          }
                          className={cn(
                            'inline-flex items-center gap-1.5 px-2 py-1 rounded-lg text-[11.5px] font-medium border cursor-pointer',
                            active
                              ? 'bg-blue-600 text-white border-blue-600'
                              : 'bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 border-slate-200 dark:border-zinc-700',
                          )}
                        >
                          <PlatformLogo platform={p} className="size-3.5" />
                          {getPlatformLabel(p, isEn)}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>

            {/* Custom Tags */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[12px] font-medium text-slate-600 dark:text-zinc-400">
                  {t('smartPlaylists.tags')}
                </span>
                {(filters.tags?.length ?? 0) > 1 && (
                  <div className="flex items-center gap-2 text-[11.5px]">
                    <button
                      type="button"
                      onClick={() => setFilters((p) => ({ ...p, tagMatchMode: 'any' }))}
                      className={cn(
                        'px-2 py-0.5 rounded cursor-pointer',
                        (filters.tagMatchMode ?? 'any') === 'any'
                          ? 'bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 font-medium'
                          : 'text-slate-500 dark:text-zinc-400',
                      )}
                    >
                      {t('smartPlaylists.tagMatchAny')}
                    </button>
                    <button
                      type="button"
                      onClick={() => setFilters((p) => ({ ...p, tagMatchMode: 'all' }))}
                      className={cn(
                        'px-2 py-0.5 rounded cursor-pointer',
                        filters.tagMatchMode === 'all'
                          ? 'bg-blue-100 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 font-medium'
                          : 'text-slate-500 dark:text-zinc-400',
                      )}
                    >
                      {t('smartPlaylists.tagMatchAll')}
                    </button>
                  </div>
                )}
              </div>
              <div className="flex gap-2">
                <Input
                  value={tagDraft}
                  onChange={(e) => setTagDraft(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleAddTag(tagDraft);
                    }
                  }}
                  placeholder={t('smartPlaylists.tagsPlaceholder')}
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => handleAddTag(tagDraft)}
                >
                  <Plus className="size-3.5" />
                </Button>
              </div>
              {(filters.tags?.length ?? 0) > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {(filters.tags ?? []).map((tag) => (
                    <span
                      key={tag}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[12px] bg-blue-100 text-blue-800 dark:bg-blue-950/60 dark:text-blue-200"
                    >
                      {tag}
                      <button
                        type="button"
                        onClick={() =>
                          setFilters((p) => ({
                            ...p,
                            tags: (p.tags ?? []).filter((x) => x !== tag),
                          }))
                        }
                        className="hover:text-rose-500 cursor-pointer"
                      >
                        <X className="size-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
              {(libraryFilters?.tags?.length ?? 0) > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {(libraryFilters?.tags ?? []).slice(0, 14).map((tItem) => (
                    <button
                      key={tItem.tag}
                      type="button"
                      onClick={() => handleAddTag(tItem.tag)}
                      className="px-2 py-0.5 rounded text-[11.5px] bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:border-blue-400 cursor-pointer"
                    >
                      +{tItem.tag} ({tItem.count})
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Artists, Keyword, Sort, Max */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              <FormField label={t('smartPlaylists.artists')}>
                <Input
                  value={artistsDraft}
                  onChange={(e) => setArtistsDraft(e.target.value)}
                  placeholder={t('smartPlaylists.artistsPlaceholder')}
                />
              </FormField>
              <FormField label={t('smartPlaylists.keyword')}>
                <Input
                  value={filters.q ?? ''}
                  onChange={(e) => setFilters((p) => ({ ...p, q: e.target.value || undefined }))}
                  placeholder={t('smartPlaylists.keywordPlaceholder')}
                />
              </FormField>
              <FormField label={t('smartPlaylists.sortOrder')}>
                <Select
                  value={filters.sort ?? 'recent'}
                  options={sortOptions}
                  onChange={(e) =>
                    setFilters((p) => ({ ...p, sort: e.target.value as SmartPlaylistSort }))
                  }
                />
              </FormField>
              <FormField label={t('smartPlaylists.maxTracks')}>
                <Input
                  type="number"
                  min={1}
                  max={500}
                  value={filters.maxTracks ?? 100}
                  onChange={(e) =>
                    setFilters((p) => ({
                      ...p,
                      maxTracks: Math.max(1, Math.min(500, Number(e.target.value) || 100)),
                    }))
                  }
                />
              </FormField>
            </div>

            <div className="flex flex-wrap items-center gap-6 pt-1">
              <label className="inline-flex items-center gap-2 text-[12.5px] text-slate-700 dark:text-zinc-300 cursor-pointer">
                <Switch
                  checked={Boolean(filters.onlyStarred)}
                  onChange={(v) => setFilters((p) => ({ ...p, onlyStarred: v }))}
                />
                {t('smartPlaylists.onlyStarred')}
              </label>
              <label className="inline-flex items-center gap-2 text-[12.5px] text-slate-700 dark:text-zinc-300 cursor-pointer">
                <Switch
                  checked={filters.excludeDead !== false}
                  onChange={(v) => setFilters((p) => ({ ...p, excludeDead: v }))}
                />
                {t('smartPlaylists.excludeDead')}
              </label>
            </div>

            {/* Live Preview Box */}
            {preview && (
              <div className="rounded-lg border border-slate-200 dark:border-zinc-700/80 bg-white dark:bg-zinc-900 p-3 space-y-2">
                <div className="text-[12px] font-medium text-slate-700 dark:text-zinc-200">
                  {t('smartPlaylists.previewSummary', {
                    total: preview.totalMatched,
                    capped: preview.cappedCount,
                  })}
                </div>
                {preview.tracks.length === 0 ? (
                  <p className="text-[12px] text-slate-500 dark:text-zinc-400">
                    {t('smartPlaylists.previewEmpty')}
                  </p>
                ) : (
                  <div className="max-h-36 overflow-y-auto divide-y divide-slate-100 dark:divide-zinc-800 text-[12px]">
                    {preview.tracks.slice(0, 12).map((tr) => (
                      <div
                        key={tr.cacheKey}
                        className="py-1.5 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0 truncate">
                          <span className="font-medium text-slate-800 dark:text-zinc-100">
                            {tr.title}
                          </span>
                          <span className="text-slate-400 dark:text-zinc-500 ml-2">
                            {tr.artists.join(' / ')}
                          </span>
                        </div>
                        <VersionBadge version={tr.versionType} />
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Target Section */}
          <div className="space-y-3.5">
            <div className="text-[13px] font-semibold text-slate-800 dark:text-zinc-200">
              {t('smartPlaylists.targetSection')}
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
              <FormField label={t('smartPlaylists.targetAccount')}>
                <Select
                  value={targetAccountId}
                  options={accountSelectOptions}
                  onChange={(e) => {
                    setTargetAccountId(e.target.value);
                    if (!editingRuleId) setTargetPlaylistId(CREATE_NEW_PLAYLIST_VALUE);
                  }}
                />
              </FormField>

              <FormField label={t('smartPlaylists.targetPlaylist')}>
                <Select
                  value={targetPlaylistId}
                  options={playlistSelectOptions}
                  disabled={loadingPlaylists}
                  onChange={(e) => setTargetPlaylistId(e.target.value)}
                />
              </FormField>

              {!editingRuleId && targetPlaylistId === CREATE_NEW_PLAYLIST_VALUE && (
                <FormField label={t('smartPlaylists.newPlaylistName')}>
                  <Input
                    value={newPlaylistName}
                    onChange={(e) => setNewPlaylistName(e.target.value)}
                    placeholder={name || t('smartPlaylists.namePlaceholder')}
                    required
                  />
                </FormField>
              )}

              <FormField label={t('smartPlaylists.syncMode')}>
                <Select
                  value={syncMode}
                  options={syncModeOptions}
                  onChange={(e) => setSyncMode(e.target.value as 'APPEND_ONLY' | 'MIRROR')}
                />
              </FormField>

              <FormField label={t('smartPlaylists.scheduleLabel')}>
                <Select
                  value={String(pollIntervalMinutes)}
                  options={scheduleOptions}
                  onChange={(e) => setPollIntervalMinutes(Number(e.target.value) || 0)}
                />
              </FormField>
            </div>

            {selectedTargetAccount && isVideoPlatform(selectedTargetAccount.platform) && (
              <VideoMatchOptionsPanel
                targetPlatform={selectedTargetAccount.platform}
                value={videoOptions}
                onChange={setVideoOptions}
                targetAccountId={selectedTargetAccount.id}
              />
            )}
          </div>

          <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800">
            <Button type="button" variant="secondary" onClick={() => setModalOpen(false)}>
              {t('common.cancel')}
            </Button>
            <Button type="submit" variant="primary" loading={saving}>
              <CheckCircle2 className="size-3.5" />
              {t('scrobble.saveBtn')}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Run / Dry-Run Result Modal */}
      <Modal
        open={Boolean(runModalResult)}
        onClose={() => setRunModalResult(null)}
        title={
          runModalResult?.dryRun
            ? t('smartPlaylists.dryRunModalTitle')
            : t('smartPlaylists.runModalTitle')
        }
        size="lg"
      >
        {runModalResult && (
          <div className="space-y-4">
            <AlertBanner
              tone={runModalResult.status === 'FAILED' ? 'error' : 'info'}
              title={runModalResult.ruleName}
              description={runModalResult.message}
            />
            <div className="max-h-80 overflow-y-auto divide-y divide-slate-100 dark:divide-zinc-800 text-[12.5px]">
              {runModalResult.items.map((item, idx) => (
                <div
                  key={`${item.sourceCacheKey}-${idx}`}
                  className="py-2 flex items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-slate-800 dark:text-zinc-100 truncate">
                      {item.title}
                    </div>
                    <div className="text-[11.5px] text-slate-500 dark:text-zinc-400 truncate">
                      {item.artists.join(' / ')}
                      {item.targetTrack ? ` -> ${item.targetTrack.title}` : ''}
                    </div>
                  </div>
                  <Pill
                    tone={
                      item.action === 'ADD'
                        ? 'success'
                        : item.action === 'ALREADY_EXISTS'
                          ? 'neutral'
                          : item.action === 'REMOVE'
                            ? 'warning'
                            : 'error'
                    }
                  >
                    {item.action === 'ADD'
                      ? t('smartPlaylists.actionAdd')
                      : item.action === 'ALREADY_EXISTS'
                        ? t('smartPlaylists.actionExists')
                        : item.action === 'REMOVE'
                          ? t('smartPlaylists.actionRemove')
                          : t('smartPlaylists.actionNotFound')}
                  </Pill>
                </div>
              ))}
            </div>
            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-zinc-800">
              <Button variant="secondary" onClick={() => setRunModalResult(null)}>
                {t('common.close')}
              </Button>
              {runModalResult.dryRun && (
                <Button
                  variant="primary"
                  loading={runningRuleId === runModalResult.ruleId}
                  onClick={() => void handleRunRule(runModalResult.ruleId, false)}
                >
                  <Play className="size-3.5" />
                  {t('smartPlaylists.confirmSyncNow')}
                </Button>
              )}
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
