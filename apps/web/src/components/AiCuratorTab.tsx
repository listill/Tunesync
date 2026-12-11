import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Compass,
  ExternalLink,
  Heart,
  Loader2,
  Music2,
  Pause,
  Play,
  Plus,
  Settings,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import type {
  AiCuratedDroppedReason,
  AiCuratedPlaylistDto,
  AiCuratedTrackDto,
  AiCuratorLibraryBlend,
  AiCuratorStatusDto,
  AiCuratorVersionPref,
  Platform,
  PlatformAccountDto,
  PlaylistSummary,
} from '@tunesync/shared';
import { api } from '../api';
import { useI18n, type TranslationKey } from '../lib/i18n';
import {
  AlertBanner,
  Button,
  Card,
  CardBody,
  CardHeader,
  cn,
  EmptyState,
  Input,
  Modal,
  Pill,
  Select,
} from './ui';
import { formatDuration, PlatformBadge } from './Badges';

interface AiCuratorTabProps {
  writableAccounts: PlatformAccountDto[];
  onNotify: (msg: string, isError?: boolean) => void;
  onBlockTrack: (title: string, artist: string) => Promise<void>;
}

interface ChipOption {
  value: string;
  labelKey: TranslationKey;
}

const LANGUAGE_CHIPS: ChipOption[] = [
  { value: 'Mandopop', labelKey: 'aiCurator.langMandarin' },
  { value: 'Cantopop', labelKey: 'aiCurator.langCantonese' },
  { value: 'Western', labelKey: 'aiCurator.langWestern' },
  { value: 'J-Pop / Anime', labelKey: 'aiCurator.langJapanese' },
  { value: 'K-Pop', labelKey: 'aiCurator.langKorean' },
  { value: 'Instrumental', labelKey: 'aiCurator.langInstrumental' },
];

const ERA_CHIPS: ChipOption[] = [
  { value: '1980s', labelKey: 'aiCurator.era80s' },
  { value: '1990s', labelKey: 'aiCurator.era90s' },
  { value: '2000s', labelKey: 'aiCurator.era2000s' },
  { value: '2010s', labelKey: 'aiCurator.era2010s' },
  { value: '2020s / New', labelKey: 'aiCurator.era2020s' },
];

const GENRE_CHIPS: ChipOption[] = [
  { value: 'Pop', labelKey: 'aiCurator.genrePop' },
  { value: 'Folk', labelKey: 'aiCurator.genreFolk' },
  { value: 'Rock', labelKey: 'aiCurator.genreRock' },
  { value: 'R&B / Soul', labelKey: 'aiCurator.genreRnb' },
  { value: 'Guofeng / Traditional Chinese', labelKey: 'aiCurator.genreGufeng' },
  { value: 'Electronic / Ambient', labelKey: 'aiCurator.genreElectronic' },
  { value: 'Hip-Hop / Rap', labelKey: 'aiCurator.genreHiphop' },
  { value: 'Jazz / City Pop', labelKey: 'aiCurator.genreCitypop' },
  { value: 'ACG / Film OST', labelKey: 'aiCurator.genreOst' },
];

const MOOD_CHIPS: ChipOption[] = [
  { value: 'Late Night Solitude', labelKey: 'aiCurator.moodLateNight' },
  { value: 'Road Trip / Commute', labelKey: 'aiCurator.moodDrive' },
  { value: 'Deep Focus', labelKey: 'aiCurator.moodFocus' },
  { value: 'Workout / High Energy', labelKey: 'aiCurator.moodWorkout' },
  { value: 'Chill / Tipsy Relax', labelKey: 'aiCurator.moodChill' },
  { value: 'Nostalgic / Healing', labelKey: 'aiCurator.moodNostalgia' },
  { value: 'Retro Groove', labelKey: 'aiCurator.moodGroove' },
];

const VERSION_OPTIONS: Array<{ value: AiCuratorVersionPref; labelKey: TranslationKey }> = [
  { value: 'STUDIO', labelKey: 'aiCurator.verStudio' },
  { value: 'LIVE', labelKey: 'aiCurator.verLive' },
  { value: 'DJ_REMIX', labelKey: 'aiCurator.verDjRemix' },
  { value: 'ACOUSTIC', labelKey: 'aiCurator.verAcoustic' },
  { value: 'ANY', labelKey: 'aiCurator.verAny' },
];

const BLEND_OPTIONS: Array<{ value: AiCuratorLibraryBlend; labelKey: TranslationKey }> = [
  { value: 'close', labelKey: 'aiCurator.blendClose' },
  { value: 'balanced', labelKey: 'aiCurator.blendBalanced' },
  { value: 'adventurous', labelKey: 'aiCurator.blendAdventurous' },
];

function getTrackExternalUrl(platform: Platform, trackId: string, url?: string): string | null {
  if (url) return url;
  if (platform === 'qqmusic') return `https://y.qq.com/n/ryqq/songDetail/${trackId}`;
  if (platform === 'spotify') return `https://open.spotify.com/track/${trackId}`;
  if (platform === 'deezer') return `https://www.deezer.com/track/${trackId}`;
  if (platform === 'netease') return `https://music.163.com/#/song?id=${trackId}`;
  return null;
}

export function AiCuratorTab({
  writableAccounts,
  onNotify,
  onBlockTrack,
}: AiCuratorTabProps) {
  const { t } = useI18n();
  const goToSettings = () => {
    window.history.pushState({}, '', '/settings');
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<AiCuratorStatusDto | null>(null);
  const [history, setHistory] = useState<AiCuratedPlaylistDto[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Dimension filters
  const [languages, setLanguages] = useState<string[]>(['Mandopop']);
  const [eras, setEras] = useState<string[]>(['2000s', '2010s']);
  const [genres, setGenres] = useState<string[]>(['Pop', 'R&B / Soul']);
  const [moods, setMoods] = useState<string[]>(['Nostalgic / Healing']);
  const [versionPref, setVersionPref] = useState<AiCuratorVersionPref>('STUDIO');
  const [libraryBlend, setLibraryBlend] = useState<AiCuratorLibraryBlend>('balanced');
  const [trackCount, setTrackCount] = useState<number>(20);
  const [excludeLibrary, setExcludeLibrary] = useState<boolean>(true);
  const [customPrompt, setCustomPrompt] = useState<string>('');
  const [generating, setGenerating] = useState(false);

  // Full playlist multi-platform export
  const [exportAccountIds, setExportAccountIds] = useState<string[]>([]);
  const [exportName, setExportName] = useState('');
  const [exporting, setExporting] = useState(false);
  const [showDroppedDetails, setShowDroppedDetails] = useState(false);

  // Single-track save modal
  const [saveTrack, setSaveTrack] = useState<AiCuratedTrackDto | null>(null);
  const [saveAccountId, setSaveAccountId] = useState('');
  const [savePlaylists, setSavePlaylists] = useState<PlaylistSummary[]>([]);
  const [savePlaylistId, setSavePlaylistId] = useState('');
  const [loadingSavePlaylists, setLoadingSavePlaylists] = useState(false);
  const [savingSingle, setSavingSingle] = useState(false);

  // Preview audio
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const [playingTrackId, setPlayingTrackId] = useState<string | null>(null);

  useEffect(() => {
    if (writableAccounts.length > 0) {
      setExportAccountIds((prev) => {
        const valid = prev.filter((id) => writableAccounts.some((a) => a.id === id));
        return valid.length > 0 ? valid : [writableAccounts[0]!.id];
      });
      if (!saveAccountId) setSaveAccountId(writableAccounts[0]!.id);
    }
  }, [writableAccounts, saveAccountId]);

  const stopPreview = useCallback(() => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.src = '';
    }
    setPlayingTrackId(null);
  }, []);

  useEffect(() => () => stopPreview(), [stopPreview]);

  const togglePreview = useCallback(
    (tr: AiCuratedTrackDto) => {
      if (!tr.previewUrl) return;
      if (playingTrackId === tr.id) {
        stopPreview();
        return;
      }
      if (!audioRef.current) {
        audioRef.current = new Audio();
        audioRef.current.onended = () => setPlayingTrackId(null);
      }
      audioRef.current.src = tr.previewUrl;
      void audioRef.current.play().catch(() => setPlayingTrackId(null));
      setPlayingTrackId(tr.id);
    },
    [playingTrackId, stopPreview],
  );

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [st, hist] = await Promise.all([
        api.getAiCuratorStatus(),
        api.getAiCuratorHistory(30),
      ]);
      setStatus(st);
      setHistory(hist.playlists);
      setSelectedId((prev) => prev ?? hist.playlists[0]?.id ?? null);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setLoading(false);
    }
  }, [onNotify]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Auto-poll while any playlist record is still generating in the background
  const hasGenerating = useMemo(
    () => history.some((p) => p.status === 'GENERATING'),
    [history],
  );
  const prevStatusMapRef = useRef<Map<string, string>>(new Map());

  useEffect(() => {
    const nextMap = new Map<string, string>();
    for (const pl of history) {
      const st = pl.status ?? 'READY';
      const prevSt = prevStatusMapRef.current.get(pl.id);
      if (prevSt === 'GENERATING' && st === 'READY') {
        onNotify(
          t('aiCurator.generatedSuccess', {
            title: pl.title,
            count: pl.verifiedCount,
          }),
        );
      } else if (prevSt === 'GENERATING' && st === 'FAILED') {
        onNotify(pl.errorMessage || t('aiCurator.failedCardTitle'), true);
      }
      nextMap.set(pl.id, st);
    }
    prevStatusMapRef.current = nextMap;
  }, [history, onNotify, t]);

  useEffect(() => {
    if (!hasGenerating) return;
    const timer = window.setInterval(() => {
      void api
        .getAiCuratorHistory(30)
        .then((hist) => {
          setHistory(hist.playlists);
        })
        .catch(() => {
          // keep polling
        });
    }, 2500);
    return () => window.clearInterval(timer);
  }, [hasGenerating]);

  const selectedPlaylist = useMemo(
    () => history.find((p) => p.id === selectedId) ?? history[0] ?? null,
    [history, selectedId],
  );

  useEffect(() => {
    if (selectedPlaylist) {
      setExportName(selectedPlaylist.title);
      setShowDroppedDetails(false);
    }
  }, [selectedPlaylist?.id, selectedPlaylist?.title]);

  useEffect(() => {
    if (!saveTrack || !saveAccountId) return;
    let cancelled = false;
    setLoadingSavePlaylists(true);
    api
      .getPlaylists(saveAccountId)
      .then((list) => {
        if (cancelled) return;
        setSavePlaylists(list);
        setSavePlaylistId(list[0]?.id ?? '');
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

  const toggleChip = (list: string[], setter: (v: string[]) => void, value: string) => {
    setter(list.includes(value) ? list.filter((x) => x !== value) : [...list, value]);
  };

  const applyPreset = (preset: 'millennium' | 'latenight' | 'live' | 'gufeng') => {
    if (preset === 'millennium') {
      setLanguages(['Mandopop']);
      setEras(['2000s']);
      setGenres(['Pop', 'R&B / Soul']);
      setMoods(['Nostalgic / Healing']);
      setVersionPref('STUDIO');
      setLibraryBlend('balanced');
    } else if (preset === 'latenight') {
      setLanguages(['Mandopop', 'J-Pop / Anime', 'Western']);
      setEras(['1990s', '2000s', '2020s / New']);
      setGenres(['Jazz / City Pop', 'R&B / Soul']);
      setMoods(['Late Night Solitude', 'Chill / Tipsy Relax']);
      setVersionPref('STUDIO');
      setLibraryBlend('adventurous');
    } else if (preset === 'live') {
      setLanguages(['Mandopop', 'Western']);
      setEras([]);
      setGenres(['Rock', 'Pop']);
      setMoods(['Workout / High Energy']);
      setVersionPref('LIVE');
      setLibraryBlend('balanced');
    } else {
      setLanguages(['Mandopop']);
      setEras(['2010s', '2020s / New']);
      setGenres(['Guofeng / Traditional Chinese', 'ACG / Film OST']);
      setMoods(['Nostalgic / Healing']);
      setVersionPref('STUDIO');
      setLibraryBlend('balanced');
    }
  };

  const handleGenerate = async () => {
    setGenerating(true);
    try {
      const pending = await api.startAiCuratedPlaylist({
        languages,
        eras,
        genres,
        moods,
        versionPref,
        libraryBlend,
        excludeLibrary,
        trackCount,
        customPrompt: customPrompt.trim() || undefined,
      });
      setHistory((prev) => [pending, ...prev.filter((p) => p.id !== pending.id)]);
      setSelectedId(pending.id);
      onNotify(t('aiCurator.startedBackground'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setGenerating(false);
    }
  };

  const toggleExportAccount = (accountId: string) => {
    setExportAccountIds((prev) =>
      prev.includes(accountId) ? prev.filter((id) => id !== accountId) : [...prev, accountId],
    );
  };

  const handleExport = async () => {
    if (!selectedPlaylist || exportAccountIds.length === 0) return;
    setExporting(true);
    try {
      const res = await api.exportAiCuratedPlaylist(selectedPlaylist.id, {
        accountIds: exportAccountIds,
        playlistName: exportName.trim() || selectedPlaylist.title,
      });
      setHistory((prev) =>
        prev.map((p) => (p.id === res.playlist.id ? res.playlist : p)),
      );
      if (res.failed.length > 0) {
        const detail = res.failed.map((f) => `${f.accountName}: ${f.error}`).join(' / ');
        onNotify(
          t('aiCurator.exportedBatchPartial', {
            ok: res.records.length,
            fail: res.failed.length,
            detail,
          }),
          true,
        );
      } else if (res.records.length === 1) {
        const rec = res.records[0]!;
        onNotify(
          t('aiCurator.exportedSuccess', {
            name: rec.playlistName,
            added: rec.addedCount,
          }),
        );
      } else {
        const summary = res.records
          .map((r) => `${r.accountName || r.platform} (${r.addedCount})`)
          .join(', ');
        onNotify(
          t('aiCurator.exportedBatchSuccess', {
            count: res.records.length,
            summary,
          }),
        );
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setExporting(false);
    }
  };

  const handleDeletePlaylist = async (id: string) => {
    if (!window.confirm(t('aiCurator.deleteConfirm'))) return;
    try {
      await api.deleteAiCuratedPlaylist(id);
      setHistory((prev) => {
        const next = prev.filter((p) => p.id !== id);
        if (selectedId === id) {
          setSelectedId(next[0]?.id ?? null);
        }
        return next;
      });
      onNotify(t('aiCurator.deletedSuccess'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    }
  };

  const handleSaveSingleTrack = async () => {
    if (!selectedPlaylist || !saveTrack || !saveAccountId || !savePlaylistId) return;
    const pl = savePlaylists.find((p) => p.id === savePlaylistId);
    setSavingSingle(true);
    try {
      const res = await api.saveAiCuratedTrack(selectedPlaylist.id, saveTrack.id, {
        accountId: saveAccountId,
        playlistId: savePlaylistId,
        playlistName: pl?.name,
      });
      onNotify(t('aiCurator.saveSingleSuccess', { name: res.playlistName }));
      setSaveTrack(null);
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setSavingSingle(false);
    }
  };

  const renderChipGroup = (
    label: string,
    options: ChipOption[],
    selected: string[],
    setter: (v: string[]) => void,
  ) => (
    <div className="space-y-1.5">
      <div className="text-xs font-medium text-slate-600 dark:text-zinc-400">{label}</div>
      <div className="flex items-center gap-1.5 flex-wrap">
        {options.map((opt) => {
          const active = selected.includes(opt.value);
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => toggleChip(selected, setter, opt.value)}
              className={cn(
                'px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors cursor-pointer',
                active
                  ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                  : 'bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-300 border-slate-200 dark:border-zinc-800 hover:border-blue-400 dark:hover:border-blue-500',
              )}
            >
              {t(opt.labelKey)}
            </button>
          );
        })}
      </div>
    </div>
  );

  if (loading) {
    return (
      <Card>
        <CardBody className="py-12 flex items-center justify-center gap-2 text-sm text-slate-500">
          <Loader2 className="size-4 animate-spin" />
          {t('common.loading')}
        </CardBody>
      </Card>
    );
  }

  return (
    <div className="space-y-5">
      {/* Cloud LLM Gate / DNA Status Banner */}
      {status && !status.cloudReady ? (
        <AlertBanner
          tone="warning"
          title={t('aiCurator.cloudRequiredTitle')}
          description={t('aiCurator.cloudRequiredDesc')}
          action={
            <Button variant="primary" size="sm" onClick={goToSettings}>
              <Settings className="size-3.5" />
              {t('aiCurator.goToSettings')}
            </Button>
          }
        />
      ) : (
        status && (
          <div className="rounded-xl border border-emerald-200/80 dark:border-emerald-900/60 bg-emerald-50/50 dark:bg-emerald-950/20 px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
            <div className="flex items-center gap-2 flex-wrap">
              <Pill tone="success">
                <CheckCircle2 className="size-3" />
                {t('aiCurator.cloudReadyBadge', { model: status.cloudModel || '' })}
              </Pill>
              <span className="text-slate-700 dark:text-zinc-300 font-medium">
                {t('aiCurator.dnaSummary', {
                  count: status.totalLibraryTracks,
                  lang: status.languageSummary,
                })}
              </span>
            </div>
            {status.topArtists.length > 0 && (
              <span className="text-slate-500 dark:text-zinc-400 truncate max-w-md">
                {t('aiCurator.dnaTopArtists', {
                  artists: status.topArtists.slice(0, 6).join(' / '),
                })}
              </span>
            )}
          </div>
        )
      )}

      {/* Multi-Dimensional Taste Curation Studio */}
      <Card>
        <CardHeader
          title={t('aiCurator.panelTitle')}
          description={t('aiCurator.panelDesc')}
          action={
            <Button
              variant="ghost"
              size="xs"
              onClick={() => {
                setLanguages([]);
                setEras([]);
                setGenres([]);
                setMoods([]);
                setCustomPrompt('');
              }}
            >
              <X className="size-3" />
              {t('aiCurator.clearAll')}
            </Button>
          }
        />
        <CardBody className="space-y-4">
          {/* Quick Presets */}
          <div className="flex items-center gap-2 flex-wrap pb-3 border-b border-slate-100 dark:border-zinc-800">
            <span className="text-xs font-medium text-slate-500 dark:text-zinc-400">
              {t('aiCurator.presetsLabel')}:
            </span>
            <Button variant="secondary" size="xs" onClick={() => applyPreset('millennium')}>
              <Sparkles className="size-3 text-amber-500" />
              {t('aiCurator.presetMillennium')}
            </Button>
            <Button variant="secondary" size="xs" onClick={() => applyPreset('latenight')}>
              <Sparkles className="size-3 text-indigo-500" />
              {t('aiCurator.presetLateNight')}
            </Button>
            <Button variant="secondary" size="xs" onClick={() => applyPreset('live')}>
              <Sparkles className="size-3 text-rose-500" />
              {t('aiCurator.presetHighLive')}
            </Button>
            <Button variant="secondary" size="xs" onClick={() => applyPreset('gufeng')}>
              <Sparkles className="size-3 text-emerald-500" />
              {t('aiCurator.presetGufeng')}
            </Button>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {renderChipGroup(t('aiCurator.dimLanguages'), LANGUAGE_CHIPS, languages, setLanguages)}
            {renderChipGroup(t('aiCurator.dimEras'), ERA_CHIPS, eras, setEras)}
            {renderChipGroup(t('aiCurator.dimGenres'), GENRE_CHIPS, genres, setGenres)}
            {renderChipGroup(t('aiCurator.dimMoods'), MOOD_CHIPS, moods, setMoods)}
          </div>

          {/* Version Preference & Library Blend */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2 border-t border-slate-100 dark:border-zinc-800">
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-slate-600 dark:text-zinc-400">
                {t('aiCurator.dimVersion')}
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                {VERSION_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setVersionPref(opt.value)}
                    className={cn(
                      'px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors cursor-pointer',
                      versionPref === opt.value
                        ? 'bg-slate-900 dark:bg-zinc-100 text-white dark:text-zinc-900 border-slate-900 dark:border-zinc-100'
                        : 'bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-300 border-slate-200 dark:border-zinc-800 hover:border-slate-400',
                    )}
                  >
                    {t(opt.labelKey)}
                  </button>
                ))}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-xs font-medium text-slate-600 dark:text-zinc-400">
                {t('aiCurator.dimBlend')}
              </div>
              <div className="flex items-center gap-1.5 flex-wrap">
                {BLEND_OPTIONS.map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() => setLibraryBlend(opt.value)}
                    className={cn(
                      'px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors cursor-pointer',
                      libraryBlend === opt.value
                        ? 'bg-slate-900 dark:bg-zinc-100 text-white dark:text-zinc-900 border-slate-900 dark:border-zinc-100'
                        : 'bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-300 border-slate-200 dark:border-zinc-800 hover:border-slate-400',
                    )}
                  >
                    {t(opt.labelKey)}
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Prompt + Track Count + Generate CTA */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 pt-2 border-t border-slate-100 dark:border-zinc-800 items-end">
            <div className="lg:col-span-7 space-y-1">
              <label className="text-xs font-medium text-slate-600 dark:text-zinc-400">
                {t('aiCurator.customPromptLabel')}
              </label>
              <Input
                value={customPrompt}
                onChange={(e) => setCustomPrompt(e.target.value)}
                placeholder={t('aiCurator.customPromptPlaceholder')}
              />
            </div>

            <div className="lg:col-span-2 space-y-1">
              <label className="text-xs font-medium text-slate-600 dark:text-zinc-400">
                {t('aiCurator.trackCountLabel')} ({trackCount})
              </label>
              <Select
                value={String(trackCount)}
                onChange={(e) => setTrackCount(Number(e.target.value))}
              >
                <option value="12">12</option>
                <option value="15">15</option>
                <option value="20">20</option>
                <option value="30">30</option>
              </Select>
            </div>

            <div className="lg:col-span-3 flex justify-end">
              <Button
                variant="primary"
                disabled={generating || !status?.cloudReady}
                onClick={() => void handleGenerate()}
                className="w-full"
              >
                {generating ? (
                  <Loader2 className="size-4 animate-spin" />
                ) : (
                  <Wand2 className="size-4" />
                )}
                {generating ? t('aiCurator.generating') : t('aiCurator.generateBtn')}
              </Button>
            </div>
          </div>

          <label className="inline-flex items-center gap-2 text-xs text-slate-600 dark:text-zinc-400 cursor-pointer">
            <input
              type="checkbox"
              checked={excludeLibrary}
              onChange={(e) => setExcludeLibrary(e.target.checked)}
              className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
            />
            <span>{t('aiCurator.excludeLibrary')}</span>
          </label>
        </CardBody>
      </Card>

      {/* Curated History Selector */}
      {history.length > 0 && (
        <div className="flex items-center gap-2 overflow-x-auto pb-1">
          <span className="text-xs font-medium text-slate-500 dark:text-zinc-400 shrink-0">
            {t('aiCurator.historyTitle')}:
          </span>
          {history.map((pl) => {
            const active = selectedPlaylist?.id === pl.id;
            const isGen = pl.status === 'GENERATING';
            const isFail = pl.status === 'FAILED';
            return (
              <button
                key={pl.id}
                type="button"
                onClick={() => setSelectedId(pl.id)}
                className={cn(
                  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium whitespace-nowrap border transition-colors cursor-pointer shrink-0',
                  active
                    ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                    : isFail
                      ? 'bg-rose-50/70 dark:bg-rose-950/20 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-900/60 hover:border-rose-400'
                      : 'bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-300 border-slate-200 dark:border-zinc-800 hover:border-blue-400',
                )}
              >
                {isGen ? (
                  <Loader2 className="size-3 animate-spin" />
                ) : (
                  <Sparkles className="size-3" />
                )}
                <span>{pl.title}</span>
                <span
                  className={cn(
                    'text-[11px] font-mono',
                    active ? 'text-blue-100' : 'text-slate-400 dark:text-zinc-500',
                  )}
                >
                  {isGen
                    ? `(${t('aiCurator.statusGenerating')})`
                    : isFail
                      ? `(${t('aiCurator.statusFailed')})`
                      : `(${pl.verifiedCount})`}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Selected Curated Playlist View */}
      {!selectedPlaylist ? (
        <Card>
          <CardBody>
            <EmptyState
              icon={<Compass className="size-6" />}
              title={t('aiCurator.emptyTitle')}
              description={t('aiCurator.emptyDesc')}
            />
          </CardBody>
        </Card>
      ) : (
        <Card>
          <CardHeader
            title={selectedPlaylist.title}
            description={selectedPlaylist.description || undefined}
            action={
              <div className="flex items-center gap-1.5 flex-wrap">
                <Pill tone="info">
                  <Sparkles className="size-3" />
                  {selectedPlaylist.modelName}
                </Pill>
                {selectedPlaylist.status === 'GENERATING' ? (
                  <Pill tone="warning">
                    <Loader2 className="size-3 animate-spin" />
                    {t('aiCurator.statusGenerating')}
                  </Pill>
                ) : selectedPlaylist.status === 'FAILED' ? (
                  <Pill tone="error">{t('aiCurator.statusFailed')}</Pill>
                ) : (
                  <Pill tone="success">
                    {t('aiCurator.verifiedBadge', { count: selectedPlaylist.verifiedCount })}
                  </Pill>
                )}
                {selectedPlaylist.droppedUnverifiedCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowDroppedDetails((v) => !v)}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-200 dark:hover:bg-zinc-700 transition-colors cursor-pointer"
                  >
                    <span>
                      {t('aiCurator.droppedBadge', {
                        count: selectedPlaylist.droppedUnverifiedCount,
                      })}
                    </span>
                    {showDroppedDetails ? (
                      <ChevronUp className="size-3" />
                    ) : (
                      <ChevronDown className="size-3" />
                    )}
                  </button>
                )}
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => void handleDeletePlaylist(selectedPlaylist.id)}
                  className="text-slate-400 hover:text-rose-600"
                >
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            }
          />

          {selectedPlaylist.status === 'GENERATING' ? (
            <CardBody className="py-12 flex flex-col items-center justify-center text-center gap-3">
              <div className="size-11 rounded-full bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 inline-grid place-items-center">
                <Loader2 className="size-5 animate-spin" />
              </div>
              <div className="space-y-1 max-w-md">
                <div className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                  {t('aiCurator.generatingCardTitle')}
                </div>
                {selectedPlaylist.progressMessage && (
                  <p className="text-xs font-medium text-blue-600 dark:text-blue-400">
                    {selectedPlaylist.progressMessage}
                  </p>
                )}
                <p className="text-xs text-slate-500 dark:text-zinc-400 leading-relaxed">
                  {t('aiCurator.generatingCardHint')}
                </p>
              </div>
            </CardBody>
          ) : selectedPlaylist.status === 'FAILED' ? (
            <CardBody>
              <AlertBanner
                tone="error"
                title={t('aiCurator.failedCardTitle')}
                description={selectedPlaylist.errorMessage || t('aiCurator.failedCardTitle')}
              />
            </CardBody>
          ) : (
            <>

          {/* Expandable Filtered Candidates Details Panel */}
          {showDroppedDetails && selectedPlaylist.droppedUnverifiedCount > 0 && (
            <div className="px-5 py-3.5 bg-amber-50/50 dark:bg-amber-950/15 border-b border-amber-200/70 dark:border-amber-900/40 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <div className="text-xs font-semibold text-amber-900 dark:text-amber-200">
                  {t('aiCurator.droppedPanelTitle', {
                    count:
                      selectedPlaylist.droppedCandidates?.length ||
                      selectedPlaylist.droppedUnverifiedCount,
                  })}
                </div>
                <button
                  type="button"
                  onClick={() => setShowDroppedDetails(false)}
                  className="text-slate-400 hover:text-slate-600 dark:hover:text-zinc-200 cursor-pointer"
                >
                  <X className="size-3.5" />
                </button>
              </div>
              {!selectedPlaylist.droppedCandidates ||
              selectedPlaylist.droppedCandidates.length === 0 ? (
                <p className="text-xs text-slate-600 dark:text-zinc-400">
                  {t('aiCurator.droppedLegacyHint')}
                </p>
              ) : (
                <div className="max-h-60 overflow-y-auto divide-y divide-amber-200/40 dark:divide-amber-900/30 rounded-lg border border-amber-200/60 dark:border-amber-900/40 bg-white/80 dark:bg-zinc-900/80">
                  {selectedPlaylist.droppedCandidates.map((item, idx) => {
                    const reasonTone: Record<
                      AiCuratedDroppedReason,
                      'error' | 'warning' | 'info' | 'neutral'
                    > = {
                      COPYRIGHT_UNAVAILABLE: 'error',
                      NOT_FOUND: 'warning',
                      VERSION_MISMATCH: 'warning',
                      IN_LIBRARY: 'info',
                      BLOCKED: 'neutral',
                      DUPLICATE_OR_CAP: 'neutral',
                    };
                    const reasonLabelKey: Record<AiCuratedDroppedReason, TranslationKey> = {
                      COPYRIGHT_UNAVAILABLE: 'aiCurator.dropReasonCopyright',
                      NOT_FOUND: 'aiCurator.dropReasonNotFound',
                      VERSION_MISMATCH: 'aiCurator.dropReasonVersion',
                      IN_LIBRARY: 'aiCurator.dropReasonInLibrary',
                      BLOCKED: 'aiCurator.dropReasonBlocked',
                      DUPLICATE_OR_CAP: 'aiCurator.dropReasonInLibrary',
                    };
                    return (
                      <div
                        key={`${item.title}:${item.artist}:${idx}`}
                        className="px-3 py-2 flex flex-col sm:flex-row sm:items-center justify-between gap-1.5 text-xs"
                      >
                        <div className="min-w-0 flex items-center gap-2 flex-wrap">
                          <span className="font-medium text-slate-800 dark:text-zinc-200">
                            {item.title}
                          </span>
                          <span className="text-slate-500 dark:text-zinc-400">{item.artist}</span>
                          <Pill tone={reasonTone[item.reason] ?? 'neutral'}>
                            {t(reasonLabelKey[item.reason] ?? 'aiCurator.dropReasonNotFound')}
                          </Pill>
                        </div>
                        <span className="text-[11px] text-slate-500 dark:text-zinc-400 sm:text-right">
                          {item.detail}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* AI Taste Analysis + One-Click Export Bar */}
          <div className="px-5 py-3.5 bg-slate-50/70 dark:bg-zinc-950/50 border-b border-slate-100 dark:border-zinc-800 space-y-3">
            {selectedPlaylist.tasteAnalysis && (
              <p className="text-xs text-slate-600 dark:text-zinc-300 leading-relaxed">
                <span className="font-semibold text-slate-800 dark:text-zinc-100">
                  {t('aiCurator.tasteAnalysisLabel')}:{' '}
                </span>
                {selectedPlaylist.tasteAnalysis}
              </p>
            )}

            {writableAccounts.length > 0 && (
              <div className="space-y-2.5 pt-1">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="text-xs font-medium text-slate-700 dark:text-zinc-300">
                    {t('aiCurator.exportBarTitle')}
                  </div>
                  {writableAccounts.length > 1 && (
                    <button
                      type="button"
                      onClick={() => {
                        if (exportAccountIds.length === writableAccounts.length) {
                          setExportAccountIds([writableAccounts[0]!.id]);
                        } else {
                          setExportAccountIds(writableAccounts.map((a) => a.id));
                        }
                      }}
                      className="text-xs font-medium text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      {exportAccountIds.length === writableAccounts.length
                        ? t('aiCurator.exportUnselectAll')
                        : t('aiCurator.exportSelectAll')}
                    </button>
                  )}
                </div>

                {/* Multi-select platform account chips */}
                <div className="flex items-center gap-2 flex-wrap">
                  {writableAccounts.map((acc) => {
                    const checked = exportAccountIds.includes(acc.id);
                    return (
                      <button
                        key={acc.id}
                        type="button"
                        onClick={() => toggleExportAccount(acc.id)}
                        className={cn(
                          'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors cursor-pointer',
                          checked
                            ? 'border-blue-500 dark:border-blue-400 bg-blue-50 dark:bg-blue-950/40 text-blue-800 dark:text-blue-200 ring-1 ring-blue-500/20'
                            : 'border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-400 hover:border-slate-300 dark:hover:border-zinc-700',
                        )}
                      >
                        <span
                          className={cn(
                            'size-3.5 rounded inline-grid place-items-center border shrink-0',
                            checked
                              ? 'bg-blue-600 border-blue-600 text-white'
                              : 'border-slate-300 dark:border-zinc-600',
                          )}
                        >
                          {checked && <Check className="size-2.5" />}
                        </span>
                        <PlatformBadge platform={acc.platform} />
                        <span>{acc.displayName}</span>
                      </button>
                    );
                  })}
                </div>

                <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap">
                  <Input
                    value={exportName}
                    onChange={(e) => setExportName(e.target.value)}
                    placeholder={t('aiCurator.exportNamePlaceholder')}
                    className="flex-1 min-w-[200px]"
                  />
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={exporting || exportAccountIds.length === 0}
                    onClick={() => void handleExport()}
                    className="shrink-0"
                  >
                    {exporting ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <Plus className="size-3.5" />
                    )}
                    {exporting
                      ? t('aiCurator.exporting')
                      : exportAccountIds.length > 1
                        ? t('aiCurator.exportBtnCount', { count: exportAccountIds.length })
                        : t('aiCurator.exportBtn')}
                  </Button>
                </div>
              </div>
            )}

            {selectedPlaylist.exportedTargets.length > 0 && (
              <div className="flex items-center gap-2 flex-wrap text-xs">
                {selectedPlaylist.exportedTargets.map((ex, idx) => (
                  <span
                    key={`${ex.accountId}:${ex.playlistId}:${idx}`}
                    className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md border border-emerald-200 dark:border-emerald-900/60 bg-white dark:bg-zinc-900 text-emerald-700 dark:text-emerald-300"
                  >
                    <PlatformBadge platform={ex.platform} />
                    <span>
                      {t('aiCurator.exportedBadge', {
                        name: ex.playlistName,
                        count: ex.addedCount,
                      })}
                    </span>
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Verified Track List */}
          <div className="divide-y divide-slate-100 dark:divide-zinc-800">
            {selectedPlaylist.tracks.map((tr) => {
              const isPlaying = playingTrackId === tr.id;
              const links = Object.entries(tr.platformLinks ?? {}) as Array<
                [Platform, { trackId: string; url?: string }]
              >;
              return (
                <div
                  key={tr.id}
                  className="px-4 py-3 flex flex-col sm:flex-row sm:items-center gap-3 hover:bg-slate-50/80 dark:hover:bg-zinc-800/40 transition-colors"
                >
                  <div className="flex items-center gap-3 min-w-0 flex-1">
                    <span className="w-6 text-xs font-mono text-slate-400 dark:text-zinc-500 text-right shrink-0">
                      {String(tr.position).padStart(2, '0')}
                    </span>
                    <div className="relative size-11 rounded-lg overflow-hidden bg-slate-100 dark:bg-zinc-800 border border-slate-200/80 dark:border-zinc-700/80 shrink-0 flex items-center justify-center">
                      {tr.coverUrl ? (
                        <img
                          src={tr.coverUrl}
                          alt={tr.title}
                          className="size-full object-cover"
                          loading="lazy"
                        />
                      ) : (
                        <Music2 className="size-5 text-slate-400" />
                      )}
                      {tr.previewUrl && (
                        <button
                          type="button"
                          onClick={() => togglePreview(tr)}
                          title={
                            isPlaying
                              ? t('dailyDiscovery.stopPreview')
                              : t('dailyDiscovery.playPreview')
                          }
                          className="absolute inset-0 bg-black/45 text-white flex items-center justify-center opacity-0 hover:opacity-100 focus:opacity-100 transition-opacity cursor-pointer"
                        >
                          {isPlaying ? (
                            <Pause className="size-4 fill-current" />
                          ) : (
                            <Play className="size-4 fill-current" />
                          )}
                        </button>
                      )}
                    </div>

                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-semibold text-slate-900 dark:text-zinc-100 truncate">
                          {tr.title}
                        </span>
                        {tr.eraTag && <Pill tone="neutral">{tr.eraTag}</Pill>}
                        {tr.genreTag && <Pill tone="info">{tr.genreTag}</Pill>}
                      </div>
                      <div className="text-xs text-slate-600 dark:text-zinc-400 truncate">
                        {tr.artists.join(' / ')}
                        {tr.album ? ` · ${tr.album}` : ''}
                        {tr.durationMs ? ` · ${formatDuration(tr.durationMs)}` : ''}
                      </div>
                      <div className="flex items-center gap-2 flex-wrap text-[11px] text-slate-500 dark:text-zinc-400">
                        <span>{tr.reason}</span>
                        {links.map(([plat, info]) => {
                          const href = getTrackExternalUrl(plat, info.trackId, info.url);
                          if (!href) return null;
                          return (
                            <a
                              key={plat}
                              href={href}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 hover:text-blue-600 dark:hover:text-blue-400 transition-colors"
                            >
                              <PlatformBadge platform={plat} />
                              <ExternalLink className="size-3" />
                            </a>
                          );
                        })}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0 pl-9 sm:pl-0">
                    {tr.previewUrl && (
                      <Button variant="ghost" size="xs" onClick={() => togglePreview(tr)}>
                        {isPlaying ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                      </Button>
                    )}
                    <Button
                      variant="secondary"
                      size="xs"
                      disabled={writableAccounts.length === 0}
                      onClick={() => setSaveTrack(tr)}
                    >
                      <Heart className="size-3.5" />
                      {t('dailyDiscovery.saveToPlaylist')}
                    </Button>
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => void onBlockTrack(tr.title, tr.artists[0] ?? '')}
                      title={t('dailyDiscovery.dislikeTrack')}
                      className="text-slate-400 hover:text-rose-600 dark:hover:text-rose-400"
                    >
                      <Ban className="size-3.5" />
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
            </>
          )}
        </Card>
      )}

      {/* Save Single Curated Track Modal */}
      <Modal
        open={Boolean(saveTrack)}
        onClose={() => setSaveTrack(null)}
        title={t('dailyDiscovery.saveModalTitle')}
      >
        {saveTrack && (
          <div className="space-y-4">
            <div className="p-3 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800">
              <div className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                {saveTrack.title}
              </div>
              <div className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                {saveTrack.artists.join(' / ')}
              </div>
            </div>

            <div className="space-y-3">
              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-600 dark:text-zinc-300">
                  {t('dailyDiscovery.selectTargetAccount')}
                </label>
                <Select
                  value={saveAccountId}
                  onChange={(e) => setSaveAccountId(e.target.value)}
                >
                  {writableAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      {acc.displayName} ({acc.platform})
                    </option>
                  ))}
                </Select>
              </div>

              <div className="space-y-1">
                <label className="text-xs font-medium text-slate-600 dark:text-zinc-300">
                  {t('dailyDiscovery.selectTargetPlaylist')}
                </label>
                <Select
                  value={savePlaylistId}
                  disabled={loadingSavePlaylists || savePlaylists.length === 0}
                  onChange={(e) => setSavePlaylistId(e.target.value)}
                >
                  {savePlaylists.map((pl) => (
                    <option key={pl.id} value={pl.id}>
                      {pl.name}
                      {typeof pl.trackCount === 'number' ? ` (${pl.trackCount})` : ''}
                    </option>
                  ))}
                </Select>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="ghost" size="sm" onClick={() => setSaveTrack(null)}>
                {t('common.cancel')}
              </Button>
              <Button
                variant="primary"
                size="sm"
                disabled={savingSingle || !saveAccountId || !savePlaylistId}
                onClick={() => void handleSaveSingleTrack()}
              >
                {savingSingle ? (
                  <Loader2 className="size-3.5 animate-spin" />
                ) : (
                  <Heart className="size-3.5" />
                )}
                {savingSingle ? t('dailyDiscovery.saving') : t('dailyDiscovery.confirmSave')}
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
