import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Ban,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Compass,
  ExternalLink,
  Heart,
  Loader2,
  Music2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Settings,
  SlidersHorizontal,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import type {
  AiCuratedDroppedReason,
  AiCuratedPlaylistDto,
  AiCuratedTrackDto,
  AiCuratorFiltersDto,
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
import { formatDuration, getPlatformLabel, PlatformBadge } from './Badges';
import { PlatformLogo } from './PlatformLogos';

interface AiCuratorTabProps {
  writableAccounts: PlatformAccountDto[];
  onNotify: (msg: string, isError?: boolean) => void;
  onBlockTrack: (title: string, artist: string) => Promise<void>;
}

interface ChipOption {
  value: string;
  labelKey: TranslationKey;
}

const CURATOR_FILTERS_STORAGE_KEY = 'tunesync_ai_curator_filters_v1';

const LANGUAGE_CHIPS: ChipOption[] = [
  { value: 'Mandopop', labelKey: 'aiCurator.langMandarin' },
  { value: 'Cantopop', labelKey: 'aiCurator.langCantonese' },
  { value: 'Hokkien / Taiwanese', labelKey: 'aiCurator.langHokkien' },
  { value: 'Western', labelKey: 'aiCurator.langWestern' },
  { value: 'Japanese / J-Pop', labelKey: 'aiCurator.langJapanese' },
  { value: 'Korean / K-Pop', labelKey: 'aiCurator.langKorean' },
  { value: 'European / World', labelKey: 'aiCurator.langEuropean' },
];

const ERA_CHIPS: ChipOption[] = [
  { value: '1970s & Earlier', labelKey: 'aiCurator.era70s' },
  { value: '1980s', labelKey: 'aiCurator.era80s' },
  { value: '1990s', labelKey: 'aiCurator.era90s' },
  { value: '2000s', labelKey: 'aiCurator.era2000s' },
  { value: '2010s', labelKey: 'aiCurator.era2010s' },
  { value: '2020s', labelKey: 'aiCurator.era2020s' },
  { value: 'Latest Releases (Past 1 Year)', labelKey: 'aiCurator.eraLatest' },
];

const GENRE_CHIPS: ChipOption[] = [
  { value: 'Pop', labelKey: 'aiCurator.genrePop' },
  { value: 'Rock', labelKey: 'aiCurator.genreRock' },
  { value: 'Folk', labelKey: 'aiCurator.genreFolk' },
  { value: 'R&B / Soul', labelKey: 'aiCurator.genreRnb' },
  { value: 'Guofeng / Traditional Chinese', labelKey: 'aiCurator.genreGufeng' },
  { value: 'Anime OP / ED & Insert Songs', labelKey: 'aiCurator.genreAnime' },
  { value: 'Game OST & Soundtrack', labelKey: 'aiCurator.genreGameOst' },
  { value: 'Vocaloid / Doujin / Utaite', labelKey: 'aiCurator.genreVocaloid' },
  { value: 'Film & Drama OST', labelKey: 'aiCurator.genreFilmOst' },
  { value: 'Indie Band / Alt-Rock', labelKey: 'aiCurator.genreIndieBand' },
  { value: 'Post-Rock / Shoegaze / Dream Pop', labelKey: 'aiCurator.genrePostRock' },
  { value: 'Jazz / City Pop', labelKey: 'aiCurator.genreCitypop' },
  { value: 'Electronic / Synthwave / EDM', labelKey: 'aiCurator.genreElectronic' },
  { value: 'Lo-Fi / Chillhop / Easy Listening', labelKey: 'aiCurator.genreLofi' },
  { value: 'Hip-Hop / Rap', labelKey: 'aiCurator.genreHiphop' },
  { value: 'Classical / New Age / Piano', labelKey: 'aiCurator.genreClassical' },
  { value: 'Instrumental', labelKey: 'aiCurator.genreInstrumental' },
];

const MOOD_CHIPS: ChipOption[] = [
  { value: 'Late Night Solitude', labelKey: 'aiCurator.moodLateNight' },
  { value: 'Road Trip / Commute', labelKey: 'aiCurator.moodDrive' },
  { value: 'Deep Focus / Study', labelKey: 'aiCurator.moodFocus' },
  { value: 'Workout / High Energy', labelKey: 'aiCurator.moodWorkout' },
  { value: 'Chill / Tipsy Relax', labelKey: 'aiCurator.moodChill' },
  { value: 'Nostalgic / Healing', labelKey: 'aiCurator.moodNostalgia' },
  { value: 'Retro Groove', labelKey: 'aiCurator.moodGroove' },
  { value: 'Rainy Day / Melancholy', labelKey: 'aiCurator.moodRainy' },
  { value: 'Anime Hype / Epic Battle', labelKey: 'aiCurator.moodAnimeHype' },
  { value: 'Morning Energy / Upbeat', labelKey: 'aiCurator.moodMorning' },
];

const ALL_CHIP_LABEL_MAP = new Map<string, TranslationKey>(
  [...LANGUAGE_CHIPS, ...ERA_CHIPS, ...GENRE_CHIPS, ...MOOD_CHIPS].map((c) => [c.value, c.labelKey]),
);

function loadSavedCuratorFilters(): Partial<AiCuratorFiltersDto> | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = window.localStorage.getItem(CURATOR_FILTERS_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AiCuratorFiltersDto>;
    // Migrate legacy 'Instrumental' from languages to genres
    if (parsed.languages?.includes('Instrumental')) {
      parsed.languages = parsed.languages.filter((x) => x !== 'Instrumental');
      const nextGenres = parsed.genres ? [...parsed.genres] : [];
      if (!nextGenres.includes('Instrumental')) nextGenres.push('Instrumental');
      parsed.genres = nextGenres;
    }
    return parsed;
  } catch {
    return null;
  }
}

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
  const { t, isEn } = useI18n();
  const goToSettings = () => {
    window.history.pushState({}, '', '/settings');
    window.dispatchEvent(new PopStateEvent('popstate'));
  };

  const [loading, setLoading] = useState(true);
  const [status, setStatus] = useState<AiCuratorStatusDto | null>(null);
  const [history, setHistory] = useState<AiCuratedPlaylistDto[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [studioExpanded, setStudioExpanded] = useState(false);
  const [wizardStep, setWizardStep] = useState<1 | 2 | 3>(1);
  const initializedStudioRef = useRef(false);

  // Dimension filters (auto-restored from localStorage)
  const initialSaved = useMemo(() => loadSavedCuratorFilters(), []);
  const [languages, setLanguages] = useState<string[]>(
    () => initialSaved?.languages ?? ['Mandopop'],
  );
  const [eras, setEras] = useState<string[]>(() => initialSaved?.eras ?? ['2000s', '2010s']);
  const [genres, setGenres] = useState<string[]>(
    () => initialSaved?.genres ?? ['Pop', 'R&B / Soul'],
  );
  const [moods, setMoods] = useState<string[]>(
    () => initialSaved?.moods ?? ['Nostalgic / Healing'],
  );
  const [versionPref, setVersionPref] = useState<AiCuratorVersionPref>(
    () => initialSaved?.versionPref ?? 'STUDIO',
  );
  const [libraryBlend, setLibraryBlend] = useState<AiCuratorLibraryBlend>(
    () => initialSaved?.libraryBlend ?? 'balanced',
  );
  const [trackCount, setTrackCount] = useState<number>(() => initialSaved?.trackCount ?? 20);
  const [excludeLibrary, setExcludeLibrary] = useState<boolean>(
    () => initialSaved?.excludeLibrary ?? true,
  );
  const [customPrompt, setCustomPrompt] = useState<string>(
    () => initialSaved?.customPrompt ?? '',
  );
  const [verifyPlatforms, setVerifyPlatforms] = useState<Platform[]>(
    () => initialSaved?.verifyPlatforms ?? [],
  );
  const [generating, setGenerating] = useState(false);

  // Build available catalog verification platforms from connected accounts + public QQ Music / Deezer
  const availableVerifyPlatforms = useMemo<Platform[]>(() => {
    const out: Platform[] = [];
    const seen = new Set<Platform>();
    const push = (p: Platform) => {
      if (!seen.has(p)) {
        seen.add(p);
        out.push(p);
      }
    };
    const priorityOrder: Platform[] = [
      'qqmusic',
      'netease',
      'spotify',
      'apple_music',
      'youtube_music',
      'tidal',
      'qobuz',
      'deezer',
      'navidrome',
      'jellyfin',
      'plex',
    ];
    const connectedSet = new Set(writableAccounts.map((a) => a.platform));
    for (const p of priorityOrder) {
      if (connectedSet.has(p)) push(p);
    }
    // Always keep QQ Music & Deezer selectable as free public catalog sources
    push('qqmusic');
    push('deezer');
    return out;
  }, [writableAccounts]);

  // Initialize default verifyPlatforms from user's connected main platforms (preferring QQ/Netease/Spotify over Deezer)
  useEffect(() => {
    if (verifyPlatforms.length > 0) return;
    const connectedMain = availableVerifyPlatforms.filter(
      (p) => p !== 'deezer' && writableAccounts.some((a) => a.platform === p),
    );
    if (connectedMain.length > 0) {
      setVerifyPlatforms(connectedMain.slice(0, 2));
    } else {
      setVerifyPlatforms(['qqmusic']);
    }
  }, [availableVerifyPlatforms, writableAccounts, verifyPlatforms.length]);

  // Auto-persist studio filters + prompt + verifyPlatforms to localStorage
  useEffect(() => {
    if (typeof window === 'undefined') return;
    try {
      const payload: AiCuratorFiltersDto = {
        languages,
        eras,
        genres,
        moods,
        versionPref,
        libraryBlend,
        excludeLibrary,
        trackCount,
        verifyPlatforms,
        ...(customPrompt.trim() ? { customPrompt: customPrompt.trim() } : {}),
      };
      window.localStorage.setItem(CURATOR_FILTERS_STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // ignore storage quota errors
    }
  }, [
    languages,
    eras,
    genres,
    moods,
    versionPref,
    libraryBlend,
    excludeLibrary,
    trackCount,
    verifyPlatforms,
    customPrompt,
  ]);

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
      if (!initializedStudioRef.current) {
        initializedStudioRef.current = true;
        setStudioExpanded(hist.playlists.length === 0);
      }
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

  const applyPreset = (
    preset: 'millennium' | 'latenight' | 'anime' | 'gameost' | 'live' | 'gufeng',
  ) => {
    if (preset === 'millennium') {
      setLanguages(['Mandopop']);
      setEras(['2000s']);
      setGenres(['Pop', 'R&B / Soul']);
      setMoods(['Nostalgic / Healing']);
      setVersionPref('STUDIO');
      setLibraryBlend('balanced');
    } else if (preset === 'latenight') {
      setLanguages(['Mandopop', 'Japanese / J-Pop', 'Western']);
      setEras(['1990s', '2000s', '2020s']);
      setGenres(['Jazz / City Pop', 'R&B / Soul']);
      setMoods(['Late Night Solitude', 'Chill / Tipsy Relax']);
      setVersionPref('STUDIO');
      setLibraryBlend('adventurous');
    } else if (preset === 'anime') {
      setLanguages(['Japanese / J-Pop']);
      setEras(['2000s', '2010s', '2020s']);
      setGenres(['Anime OP / ED & Insert Songs', 'Rock']);
      setMoods(['Anime Hype / Epic Battle', 'Nostalgic / Healing']);
      setVersionPref('STUDIO');
      setLibraryBlend('balanced');
    } else if (preset === 'gameost') {
      setLanguages(['Japanese / J-Pop', 'Western']);
      setEras(['2010s', '2020s']);
      setGenres(['Game OST & Soundtrack', 'Classical / New Age / Piano', 'Instrumental']);
      setMoods(['Deep Focus / Study', 'Anime Hype / Epic Battle']);
      setVersionPref('STUDIO');
      setLibraryBlend('adventurous');
    } else if (preset === 'live') {
      setLanguages(['Mandopop', 'Western']);
      setEras([]);
      setGenres(['Rock', 'Pop', 'Indie Band / Alt-Rock']);
      setMoods(['Workout / High Energy']);
      setVersionPref('LIVE');
      setLibraryBlend('balanced');
    } else {
      setLanguages(['Mandopop']);
      setEras(['2010s', '2020s']);
      setGenres(['Guofeng / Traditional Chinese', 'Film & Drama OST']);
      setMoods(['Nostalgic / Healing']);
      setVersionPref('STUDIO');
      setLibraryBlend('balanced');
    }
  };

  const applySavedFiltersToStudio = (filters: AiCuratorFiltersDto, notify = false) => {
    const rawLangs = filters.languages ?? [];
    const hadLegacyInstrumental = rawLangs.includes('Instrumental');
    const nextLangs = rawLangs.filter((x) => x !== 'Instrumental');
    const nextGenres = [...(filters.genres ?? [])];
    if (hadLegacyInstrumental && !nextGenres.includes('Instrumental')) {
      nextGenres.push('Instrumental');
    }
    setLanguages(nextLangs);
    setEras(filters.eras ?? []);
    setGenres(nextGenres);
    setMoods(filters.moods ?? []);
    setVersionPref(filters.versionPref ?? 'STUDIO');
    setLibraryBlend(filters.libraryBlend ?? 'balanced');
    setExcludeLibrary(filters.excludeLibrary !== false);
    setTrackCount(filters.trackCount ?? 20);
    setCustomPrompt(filters.customPrompt ?? '');
    if (filters.verifyPlatforms && filters.verifyPlatforms.length > 0) {
      setVerifyPlatforms(filters.verifyPlatforms);
    }
    if (notify) {
      setStudioExpanded(true);
      setWizardStep(1);
      onNotify(t('aiCurator.filtersLoadedToast'));
    }
  };

  const toggleVerifyPlatform = (plat: Platform) => {
    setVerifyPlatforms((prev) => {
      if (prev.includes(plat)) {
        // Keep at least 1 platform selected
        return prev.length > 1 ? prev.filter((p) => p !== plat) : prev;
      }
      return [...prev, plat];
    });
  };

  const startGeneration = async (
    overrideFilters?: AiCuratorFiltersDto,
    excludeCuratedId?: string,
  ) => {
    setGenerating(true);
    try {
      const f = overrideFilters ?? {
        languages,
        eras,
        genres,
        moods,
        versionPref,
        libraryBlend,
        excludeLibrary,
        trackCount,
        verifyPlatforms,
        customPrompt: customPrompt.trim() || undefined,
      };
      const pending = await api.startAiCuratedPlaylist({
        ...f,
        verifyPlatforms:
          f.verifyPlatforms && f.verifyPlatforms.length > 0 ? f.verifyPlatforms : verifyPlatforms,
        ...(excludeCuratedId ? { excludeCuratedId } : {}),
      });
      setHistory((prev) => [pending, ...prev.filter((p) => p.id !== pending.id)]);
      setSelectedId(pending.id);
      setStudioExpanded(false);
      setWizardStep(1);
      onNotify(t('aiCurator.startedBackground'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setGenerating(false);
    }
  };

  const handleGenerate = async () => {
    await startGeneration();
  };

  const handleAnotherBatch = async (playlist: AiCuratedPlaylistDto) => {
    applySavedFiltersToStudio(playlist.filters, false);
    await startGeneration(
      playlist.filters,
      playlist.status === 'FAILED' ? undefined : playlist.id,
    );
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

  const renderUsedFilters = (f: AiCuratorFiltersDto) => {
    const rawTags = [
      ...(f.languages ?? []),
      ...(f.eras ?? []),
      ...(f.genres ?? []),
      ...(f.moods ?? []),
    ];
    if (rawTags.length === 0 && !f.customPrompt && !(f.verifyPlatforms?.length)) {
      return null;
    }
    return (
      <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
        <span className="font-medium text-slate-500 dark:text-zinc-400">
          {t('aiCurator.usedFiltersLabel')}:
        </span>
        {rawTags.map((tag) => {
          const key = ALL_CHIP_LABEL_MAP.get(tag);
          return (
            <span
              key={tag}
              className="px-2 py-0.5 rounded-md bg-white dark:bg-zinc-900 border border-slate-200/80 dark:border-zinc-800 text-slate-600 dark:text-zinc-300"
            >
              {key ? t(key) : tag}
            </span>
          );
        })}
        {f.verifyPlatforms?.map((plat) => (
          <PlatformBadge key={plat} platform={plat} />
        ))}
        {f.customPrompt && (
          <span className="px-2 py-0.5 rounded-md bg-blue-50/80 dark:bg-blue-950/30 border border-blue-200/70 dark:border-blue-900/50 text-blue-700 dark:text-blue-300">
            "{f.customPrompt}"
          </span>
        )}
      </div>
    );
  };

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

      {/* Collapsible 3-Step Guided Taste Curation Studio */}
      {(() => {
        const currentFilters: AiCuratorFiltersDto = {
          languages,
          eras,
          genres,
          moods,
          versionPref,
          libraryBlend,
          excludeLibrary,
          trackCount,
          verifyPlatforms,
          ...(customPrompt.trim() ? { customPrompt: customPrompt.trim() } : {}),
        };
        const step1Count = languages.length + eras.length + genres.length;
        const step2Count = moods.length;
        const totalTagCount = step1Count + step2Count;
        const previewTags = [...languages, ...eras, ...genres, ...moods];

        if (!studioExpanded) {
          return (
            <Card>
              <div className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0 flex-1">
                  <div className="size-8 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 inline-grid place-items-center shrink-0">
                    <Wand2 className="size-4" />
                  </div>
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                      {t('aiCurator.panelTitle')}
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap text-[11px]">
                      {previewTags.slice(0, 4).map((tag) => {
                        const key = ALL_CHIP_LABEL_MAP.get(tag);
                        return (
                          <span
                            key={tag}
                            className="px-2 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300"
                          >
                            {key ? t(key) : tag}
                          </span>
                        );
                      })}
                      {previewTags.length > 4 && (
                        <span className="text-slate-400 dark:text-zinc-500">
                          +{previewTags.length - 4}
                        </span>
                      )}
                      {verifyPlatforms.map((plat) => (
                        <span
                          key={plat}
                          className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300"
                        >
                          <PlatformLogo platform={plat} className="size-3.5" />
                          <span>{getPlatformLabel(plat, isEn)}</span>
                        </span>
                      ))}
                      <span className="text-slate-400 dark:text-zinc-500 font-mono">
                        {t('dailyDiscovery.trackCountOption', { count: trackCount })}
                      </span>
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={generating || !status?.cloudReady}
                    onClick={() => void handleGenerate()}
                  >
                    {generating ? (
                      <Loader2 className="size-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="size-3.5" />
                    )}
                    {t('aiCurator.quickGenerateBtn')}
                  </Button>
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => {
                      setWizardStep(1);
                      setStudioExpanded(true);
                    }}
                  >
                    <SlidersHorizontal className="size-3.5" />
                    {t('aiCurator.newPlaylistBtn')}
                    <ChevronDown className="size-3.5" />
                  </Button>
                </div>
              </div>
            </Card>
          );
        }

        const steps: Array<{
          id: 1 | 2 | 3;
          title: string;
          meta: string;
        }> = [
          {
            id: 1,
            title: t('aiCurator.step1Title'),
            meta: t('aiCurator.selectedCount', { count: step1Count }),
          },
          {
            id: 2,
            title: t('aiCurator.step2Title'),
            meta:
              step2Count > 0
                ? t('aiCurator.selectedCount', { count: step2Count })
                : t(VERSION_OPTIONS.find((v) => v.value === versionPref)?.labelKey ?? 'aiCurator.verStudio'),
          },
          {
            id: 3,
            title: t('aiCurator.step3Title'),
            meta: t('dailyDiscovery.trackCountOption', { count: trackCount }),
          },
        ];

        return (
          <Card>
            <CardHeader
              title={t('aiCurator.panelTitle')}
              description={t('aiCurator.panelDesc')}
              action={
                <div className="flex items-center gap-1.5">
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
                  {history.length > 0 && (
                    <Button
                      variant="ghost"
                      size="xs"
                      onClick={() => setStudioExpanded(false)}
                    >
                      <ChevronUp className="size-3.5" />
                      {t('aiCurator.collapseStudio')}
                    </Button>
                  )}
                </div>
              }
            />

            {/* Stepper Navigation */}
            <div className="px-5 pt-4">
              <div className="grid grid-cols-3 gap-2">
                {steps.map((s) => {
                  const active = wizardStep === s.id;
                  const completed = wizardStep > s.id;
                  return (
                    <button
                      key={s.id}
                      type="button"
                      onClick={() => setWizardStep(s.id)}
                      className={cn(
                        'px-3 py-2 rounded-xl border text-left transition-colors cursor-pointer flex items-center gap-2.5 min-w-0',
                        active
                          ? 'border-blue-600 bg-blue-50/70 dark:bg-blue-950/35 text-blue-700 dark:text-blue-300'
                          : completed
                            ? 'border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-900/60 text-slate-700 dark:text-zinc-200 hover:border-blue-300'
                            : 'border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-slate-500 dark:text-zinc-400 hover:border-slate-300 dark:hover:border-zinc-700',
                      )}
                    >
                      <span
                        className={cn(
                          'size-5 rounded-full text-[11px] font-semibold inline-grid place-items-center shrink-0',
                          active
                            ? 'bg-blue-600 text-white'
                            : completed
                              ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                              : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400',
                        )}
                      >
                        {s.id}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold truncate">{s.title}</div>
                        <div className="text-[11px] opacity-75 truncate">{s.meta}</div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>

            <CardBody className="space-y-4">
              {/* Step 1: Quick Presets + Languages + Eras + Genres */}
              {wizardStep === 1 && (
                <div className="space-y-4">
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
                    <Button variant="secondary" size="xs" onClick={() => applyPreset('anime')}>
                      <Sparkles className="size-3 text-sky-500" />
                      {t('aiCurator.presetAnime')}
                    </Button>
                    <Button variant="secondary" size="xs" onClick={() => applyPreset('gameost')}>
                      <Sparkles className="size-3 text-violet-500" />
                      {t('aiCurator.presetGameOst')}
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
                  </div>

                  {renderChipGroup(t('aiCurator.dimGenres'), GENRE_CHIPS, genres, setGenres)}
                </div>
              )}

              {/* Step 2: Moods + Version + Library Blend */}
              {wizardStep === 2 && (
                <div className="space-y-4">
                  {renderChipGroup(t('aiCurator.dimMoods'), MOOD_CHIPS, moods, setMoods)}

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-3 border-t border-slate-100 dark:border-zinc-800">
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
                </div>
              )}

              {/* Step 3: Preferred Platforms + Prompt + Track Count + Summary */}
              {wizardStep === 3 && (
                <div className="space-y-4">
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <div className="text-xs font-medium text-slate-600 dark:text-zinc-400">
                        {t('aiCurator.dimVerifyPlatforms')}
                      </div>
                      <span className="text-[11px] text-slate-400 dark:text-zinc-500">
                        {t('aiCurator.verifyPlatformsHint')}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {availableVerifyPlatforms.map((plat) => {
                        const checked = verifyPlatforms.includes(plat);
                        return (
                          <button
                            key={plat}
                            type="button"
                            onClick={() => toggleVerifyPlatform(plat)}
                            className={cn(
                              'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors cursor-pointer',
                              checked
                                ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                                : 'bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-300 border-slate-200 dark:border-zinc-800 hover:border-blue-400 dark:hover:border-blue-500',
                            )}
                          >
                            <PlatformLogo platform={plat} className="size-4" />
                            <span>{getPlatformLabel(plat, isEn)}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 pt-3 border-t border-slate-100 dark:border-zinc-800 items-end">
                    <div className="lg:col-span-8 space-y-1">
                      <label className="text-xs font-medium text-slate-600 dark:text-zinc-400">
                        {t('aiCurator.customPromptLabel')}
                      </label>
                      <Input
                        value={customPrompt}
                        onChange={(e) => setCustomPrompt(e.target.value)}
                        placeholder={t('aiCurator.customPromptPlaceholder')}
                      />
                    </div>

                    <div className="lg:col-span-4 space-y-1">
                      <label className="text-xs font-medium text-slate-600 dark:text-zinc-400">
                        {t('aiCurator.trackCountLabel')}
                      </label>
                      <div className="flex items-center gap-1.5">
                        {[12, 15, 20, 30].map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => setTrackCount(n)}
                            className={cn(
                              'flex-1 py-1.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer',
                              trackCount === n
                                ? 'bg-slate-900 dark:bg-zinc-100 text-white dark:text-zinc-900 border-slate-900 dark:border-zinc-100'
                                : 'bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-300 border-slate-200 dark:border-zinc-800 hover:border-slate-400',
                            )}
                          >
                            {t('dailyDiscovery.trackCountOption', { count: n })}
                          </button>
                        ))}
                      </div>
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

                  {(() => {
                    const summary = renderUsedFilters(currentFilters);
                    if (!summary) return null;
                    return (
                      <div className="p-3 rounded-xl bg-slate-50/80 dark:bg-zinc-950/60 border border-slate-200/70 dark:border-zinc-800">
                        {summary}
                      </div>
                    );
                  })()}
                </div>
              )}

              {/* Wizard Footer Controls */}
              <div className="pt-3 border-t border-slate-100 dark:border-zinc-800 flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2">
                  {wizardStep > 1 ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => setWizardStep((s) => (s > 1 ? ((s - 1) as 1 | 2 | 3) : s))}
                    >
                      <ChevronLeft className="size-3.5" />
                      {t('aiCurator.prevStep')}
                    </Button>
                  ) : (
                    <span className="text-xs text-slate-400 dark:text-zinc-500">
                      {t('aiCurator.selectedCount', { count: totalTagCount })}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  {wizardStep < 3 ? (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={generating || !status?.cloudReady}
                        onClick={() => void handleGenerate()}
                      >
                        {generating ? (
                          <Loader2 className="size-3.5 animate-spin" />
                        ) : (
                          <Wand2 className="size-3.5" />
                        )}
                        {t('aiCurator.quickGenerateBtn')}
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => setWizardStep((s) => (s < 3 ? ((s + 1) as 1 | 2 | 3) : s))}
                      >
                        {t('aiCurator.nextStep')}
                        <ChevronRight className="size-3.5" />
                      </Button>
                    </>
                  ) : (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={generating || !status?.cloudReady}
                      onClick={() => void handleGenerate()}
                    >
                      {generating ? (
                        <Loader2 className="size-4 animate-spin" />
                      ) : (
                        <Wand2 className="size-4" />
                      )}
                      {generating ? t('aiCurator.generating') : t('aiCurator.generateBtn')}
                    </Button>
                  )}
                </div>
              </div>
            </CardBody>
          </Card>
        );
      })()}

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
                <span>{pl.title || t('aiCurator.pendingTitle')}</span>
                {!isGen && (
                  <span
                    className={cn(
                      'text-[11px] font-mono',
                      active ? 'text-blue-100' : 'text-slate-400 dark:text-zinc-500',
                    )}
                  >
                    {isFail ? `(${t('aiCurator.statusFailed')})` : `(${pl.verifiedCount})`}
                  </span>
                )}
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
            title={selectedPlaylist.title || t('aiCurator.pendingTitle')}
            description={selectedPlaylist.description || undefined}
            action={
              <div className="flex items-center gap-1.5 flex-wrap">
                <Pill tone="info">
                  <Sparkles className="size-3" />
                  {selectedPlaylist.modelName}
                </Pill>
                {selectedPlaylist.status === 'FAILED' ? (
                  <Pill tone="error">{t('aiCurator.statusFailed')}</Pill>
                ) : selectedPlaylist.status !== 'GENERATING' ? (
                  <Pill tone="success">
                    {t('aiCurator.verifiedBadge', { count: selectedPlaylist.verifiedCount })}
                  </Pill>
                ) : null}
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
                {selectedPlaylist.status !== 'GENERATING' && (
                  <>
                    <Button
                      variant="secondary"
                      size="xs"
                      onClick={() => applySavedFiltersToStudio(selectedPlaylist.filters, true)}
                    >
                      <SlidersHorizontal className="size-3" />
                      {t('aiCurator.loadFiltersBtn')}
                    </Button>
                    <Button
                      variant="primary"
                      size="xs"
                      disabled={generating || !status?.cloudReady}
                      onClick={() => void handleAnotherBatch(selectedPlaylist)}
                    >
                      <RefreshCw className={cn('size-3', generating && 'animate-spin')} />
                      {selectedPlaylist.status === 'FAILED'
                        ? t('aiCurator.retryBtn')
                        : t('aiCurator.anotherBatchBtn')}
                    </Button>
                  </>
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
            <div>
              {(() => {
                const used = renderUsedFilters(selectedPlaylist.filters);
                if (!used) return null;
                return (
                  <div className="px-5 py-3 bg-slate-50/70 dark:bg-zinc-950/50 border-b border-slate-100 dark:border-zinc-800">
                    {used}
                  </div>
                );
              })()}
              <CardBody className="py-10 flex items-center justify-center gap-3">
                <div className="size-9 rounded-full bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 inline-grid place-items-center shrink-0">
                  <Loader2 className="size-4 animate-spin" />
                </div>
                <span className="text-sm font-medium text-slate-700 dark:text-zinc-200">
                  {selectedPlaylist.progressMessage || t('aiCurator.generatingCardTitle')}
                </span>
              </CardBody>
            </div>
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
                      DUPLICATE_OR_CAP: 'aiCurator.dropReasonRecentDup',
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

          {/* AI Taste Analysis + Saved Filters Summary + One-Click Export Bar */}
          <div className="px-5 py-3.5 bg-slate-50/70 dark:bg-zinc-950/50 border-b border-slate-100 dark:border-zinc-800 space-y-3">
            {renderUsedFilters(selectedPlaylist.filters)}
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
                <div className="flex items-center gap-1.5 flex-wrap">
                  {writableAccounts.map((acc) => {
                    const checked = exportAccountIds.includes(acc.id);
                    const platLabel = getPlatformLabel(acc.platform, isEn);
                    const showDisplayName =
                      acc.displayName.trim().toLowerCase() !== platLabel.trim().toLowerCase();
                    return (
                      <button
                        key={acc.id}
                        type="button"
                        onClick={() => toggleExportAccount(acc.id)}
                        className={cn(
                          'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-xs font-medium border transition-colors cursor-pointer',
                          checked
                            ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                            : 'bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-300 border-slate-200 dark:border-zinc-800 hover:border-blue-400 dark:hover:border-blue-500',
                        )}
                      >
                        <PlatformLogo platform={acc.platform} className="size-4" />
                        <span>{platLabel}</span>
                        {showDisplayName && (
                          <span
                            className={cn(
                              'text-[11px]',
                              checked ? 'text-blue-100' : 'text-slate-400 dark:text-zinc-500',
                            )}
                          >
                            {acc.displayName}
                          </span>
                        )}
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
