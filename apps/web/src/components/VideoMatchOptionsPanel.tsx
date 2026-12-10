import { useEffect, useState } from 'react';
import {
  BadgeCheck,
  Ban,
  Check,
  ChevronDown,
  ChevronUp,
  GripVertical,
  Plus,
  Search,
  Video,
  X,
} from 'lucide-react';
import {
  DEFAULT_VIDEO_CONTENT_PRIORITIES,
  VIDEO_CONTENT_PRIORITIES,
  resolveVideoContentPriorities,
  type BilibiliCreatorSearchResultDto,
  type PreferredCreator,
  type VideoContentPriority,
  type VideoMatchOptions,
  type VideoMinQuality,
  type VideoPlatform,
} from '@tunesync/shared';
import { api } from '../api';
import { useI18n } from '../lib/i18n';
import { Button, Input, SegmentedControl, Switch, cn } from './ui';

export const DEFAULT_VIDEO_MATCH_OPTIONS: VideoMatchOptions = {
  contentMode: 'OFFICIAL_MV',
  contentPriorities: [...DEFAULT_VIDEO_CONTENT_PRIORITIES],
  preferOfficialLabels: true,
  preferredCreators: [],
  blockedCreators: [],
  strictCreatorsOnly: false,
  preferSinglePart: true,
  minQuality: 'HD_720P',
};

const FALLBACK_PRESETS: Record<VideoPlatform, PreferredCreator[]> = {
  bilibili: [],
  youtube: [
    { name: 'THE FIRST TAKE', platform: 'youtube', isOfficial: true },
    { name: 'VEVO', platform: 'youtube', isOfficial: true },
    { name: 'NPR Music', platform: 'youtube', isOfficial: true },
    { name: 'Warner Music', platform: 'youtube', isOfficial: true },
    { name: 'Sony Music', platform: 'youtube', isOfficial: true },
  ],
};

function formatFans(fans: number | undefined): string {
  if (!fans || fans <= 0) return '';
  if (fans >= 10_000) return `${(fans / 10_000).toFixed(1)}w`;
  return String(fans);
}

interface Props {
  targetPlatform: VideoPlatform;
  targetAccountId?: string;
  value: VideoMatchOptions;
  onChange: (next: VideoMatchOptions) => void;
}

export function VideoMatchOptionsPanel({
  targetPlatform,
  targetAccountId,
  value,
  onChange,
}: Props) {
  const { t } = useI18n();
  const [presets, setPresets] = useState<PreferredCreator[]>(FALLBACK_PRESETS[targetPlatform]);
  const [creatorInput, setCreatorInput] = useState('');
  const [searching, setSearching] = useState(false);
  const [searchResults, setSearchResults] = useState<BilibiliCreatorSearchResultDto[]>([]);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [blockedInput, setBlockedInput] = useState('');
  const [searchingBlocked, setSearchingBlocked] = useState(false);
  const [blockedSearchResults, setBlockedSearchResults] = useState<BilibiliCreatorSearchResultDto[]>(
    [],
  );
  const [blockedSearchError, setBlockedSearchError] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [priorityDragIndex, setPriorityDragIndex] = useState<number | null>(null);
  const [priorityDragOverIndex, setPriorityDragOverIndex] = useState<number | null>(null);

  useEffect(() => {
    setPresets(FALLBACK_PRESETS[targetPlatform]);
    setSearchResults([]);
    setSearchError(null);
    setBlockedSearchResults([]);
    setBlockedSearchError(null);
    let cancelled = false;
    api
      .getVideoCreatorsLibrary()
      .then((res) => {
        if (cancelled) return;
        const list = res.presets?.[targetPlatform];
        if (Array.isArray(list) && list.length > 0) {
          setPresets(list);
        }
      })
      .catch(() => {
        // Fallback to built-in presets silently
      });
    return () => {
      cancelled = true;
    };
  }, [targetPlatform]);

  const creators = value.preferredCreators ?? [];
  const blockedCreators = value.blockedCreators ?? [];

  const matchesCreatorItem = (
    a: { id?: string; name: string },
    b: { id?: string; name: string },
  ) =>
    Boolean(a.id && b.id && a.id === b.id) ||
    a.name.trim().toLowerCase() === b.name.trim().toLowerCase();

  const isSelected = (candidate: { id?: string; name: string }) =>
    creators.some((c) => matchesCreatorItem(c, candidate));

  const isBlocked = (candidate: { id?: string; name: string }) =>
    blockedCreators.some((c) => matchesCreatorItem(c, candidate));

  const addCreator = (creator: PreferredCreator) => {
    const cleanName = creator.name.trim();
    if (!cleanName || isSelected({ id: creator.id, name: cleanName })) return;
    // Remove from blacklist if user explicitly promotes to whitelist
    const nextBlocked = blockedCreators.filter(
      (b) => !matchesCreatorItem(b, { id: creator.id, name: cleanName }),
    );
    onChange({
      ...value,
      preferredCreators: [
        ...creators,
        {
          ...(creator.id ? { id: creator.id } : {}),
          name: cleanName,
          platform: targetPlatform,
          isOfficial: creator.isOfficial,
        },
      ],
      blockedCreators: nextBlocked,
    });
  };

  const addBlockedCreator = (creator: PreferredCreator) => {
    const cleanName = creator.name.trim();
    if (!cleanName || isBlocked({ id: creator.id, name: cleanName })) return;
    // Remove from whitelist if user explicitly blocks this creator
    const nextPreferred = creators.filter(
      (c) => !matchesCreatorItem(c, { id: creator.id, name: cleanName }),
    );
    onChange({
      ...value,
      preferredCreators: nextPreferred,
      strictCreatorsOnly: nextPreferred.length === 0 ? false : value.strictCreatorsOnly,
      blockedCreators: [
        ...blockedCreators,
        {
          ...(creator.id ? { id: creator.id } : {}),
          name: cleanName,
          platform: targetPlatform,
          isOfficial: creator.isOfficial,
        },
      ],
    });
  };

  const removeBlockedCreator = (index: number) => {
    onChange({
      ...value,
      blockedCreators: blockedCreators.filter((_, i) => i !== index),
    });
  };

  const handleManualAddBlocked = () => {
    const trimmed = blockedInput.trim();
    if (!trimmed) return;
    addBlockedCreator({ name: trimmed, platform: targetPlatform });
    setBlockedInput('');
  };

  const handleSearchBlockedBilibiliCreators = async () => {
    const q = blockedInput.trim();
    if (!q || !targetAccountId || targetPlatform !== 'bilibili') return;
    setSearchingBlocked(true);
    setBlockedSearchError(null);
    try {
      const results = await api.searchBilibiliCreators(targetAccountId, q);
      setBlockedSearchResults(results);
      if (results.length === 0) {
        setBlockedSearchError(t('rules.videoOptions.noCreatorsFound'));
      }
    } catch (err) {
      setBlockedSearchResults([]);
      setBlockedSearchError(err instanceof Error ? err.message : String(err));
    } finally {
      setSearchingBlocked(false);
    }
  };

  const removeCreator = (index: number) => {
    const nextCreators = creators.filter((_, i) => i !== index);
    onChange({
      ...value,
      preferredCreators: nextCreators,
      strictCreatorsOnly: nextCreators.length === 0 ? false : value.strictCreatorsOnly,
    });
  };

  const moveCreator = (fromIndex: number, toIndex: number) => {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= creators.length ||
      toIndex >= creators.length
    ) {
      return;
    }
    const next = [...creators];
    const [moved] = next.splice(fromIndex, 1);
    if (!moved) return;
    next.splice(toIndex, 0, moved);
    onChange({
      ...value,
      preferredCreators: next,
    });
  };

  const handleManualAdd = () => {
    const trimmed = creatorInput.trim();
    if (!trimmed) return;
    addCreator({ name: trimmed, platform: targetPlatform });
    setCreatorInput('');
  };

  const handleSearchBilibiliCreators = async () => {
    const q = creatorInput.trim();
    if (!q || !targetAccountId || targetPlatform !== 'bilibili') return;
    setSearching(true);
    setSearchError(null);
    try {
      const results = await api.searchBilibiliCreators(targetAccountId, q);
      setSearchResults(results);
      if (results.length === 0) {
        setSearchError(t('rules.videoOptions.noCreatorsFound'));
      }
    } catch (err) {
      setSearchResults([]);
      setSearchError(err instanceof Error ? err.message : String(err));
    } finally {
      setSearching(false);
    }
  };

  const activePriorities = resolveVideoContentPriorities(value);
  const inactivePriorities = VIDEO_CONTENT_PRIORITIES.filter((p) => !activePriorities.includes(p));

  const updatePriorities = (next: VideoContentPriority[]) => {
    onChange({
      ...value,
      contentPriorities: next,
      contentMode: next[0] ?? 'ANY',
    });
  };

  const togglePriority = (item: VideoContentPriority) => {
    if (activePriorities.includes(item)) {
      updatePriorities(activePriorities.filter((p) => p !== item));
    } else {
      updatePriorities([...activePriorities, item]);
    }
  };

  const movePriority = (fromIndex: number, toIndex: number) => {
    if (
      fromIndex === toIndex ||
      fromIndex < 0 ||
      toIndex < 0 ||
      fromIndex >= activePriorities.length ||
      toIndex >= activePriorities.length
    ) {
      return;
    }
    const next = [...activePriorities];
    const [moved] = next.splice(fromIndex, 1);
    if (!moved) return;
    next.splice(toIndex, 0, moved);
    updatePriorities(next);
  };

  const priorityMeta: Record<VideoContentPriority, { label: string; desc: string }> = {
    OFFICIAL_MV: {
      label: t('rules.videoOptions.modeOfficialMv'),
      desc: t('rules.videoOptions.modeOfficialMvDesc'),
    },
    STUDIO_AUDIO: {
      label: t('rules.videoOptions.modeStudioAudio'),
      desc: t('rules.videoOptions.modeStudioAudioDesc'),
    },
    LIVE_PERFORMANCE: {
      label: t('rules.videoOptions.modeLive'),
      desc: t('rules.videoOptions.modeLiveDesc'),
    },
  };

  const priorityQuickPresets: Array<{ label: string; priorities: VideoContentPriority[] }> = [
    { label: t('rules.videoOptions.presetMvThenStudio'), priorities: ['OFFICIAL_MV', 'STUDIO_AUDIO'] },
    { label: t('rules.videoOptions.presetStudioThenMv'), priorities: ['STUDIO_AUDIO', 'OFFICIAL_MV'] },
    { label: t('rules.videoOptions.presetLiveThenMv'), priorities: ['LIVE_PERFORMANCE', 'OFFICIAL_MV'] },
    { label: t('rules.videoOptions.modeAny'), priorities: [] },
  ];

  const isSamePriorityOrder = (a: VideoContentPriority[], b: VideoContentPriority[]) =>
    a.length === b.length && a.every((item, idx) => item === b[idx]);

  const minQualityOptions: Array<{ value: VideoMinQuality; label: string }> = [
    { value: 'ANY', label: t('rules.videoOptions.qualityAny') },
    { value: 'HD_720P', label: t('rules.videoOptions.quality720p') },
    { value: 'FHD_1080P', label: t('rules.videoOptions.quality1080p') },
  ];

  return (
    <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 p-3.5 space-y-3.5">
      <div className="flex items-start justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-2">
          <Video className="size-4 text-sky-600 dark:text-sky-400 shrink-0" />
          <div>
            <div className="text-xs font-semibold text-slate-900 dark:text-zinc-100">
              {t('rules.videoOptions.title')}
            </div>
            <p className="text-[11px] text-slate-500 dark:text-zinc-400">
              {t('rules.videoOptions.subtitle')}
            </p>
          </div>
        </div>
      </div>

      {/* Coexisting Ranked Content Priorities */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="text-xs font-medium text-slate-700 dark:text-zinc-300">
            {t('rules.videoOptions.contentPrioritiesLabel')}
          </span>
          <span className="text-[11px] text-slate-400 dark:text-zinc-500">
            {t('rules.videoOptions.contentPrioritiesHint')}
          </span>
        </div>

        <div className="rounded-lg border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 divide-y divide-slate-100 dark:divide-zinc-800/80 overflow-hidden">
          {activePriorities.map((item, idx) => {
            const isFirst = idx === 0;
            const isLast = idx === activePriorities.length - 1;
            const isDragging = priorityDragIndex === idx;
            const isDropTarget =
              priorityDragOverIndex === idx &&
              priorityDragIndex !== null &&
              priorityDragIndex !== idx;
            const meta = priorityMeta[item];

            return (
              <div
                key={item}
                draggable={activePriorities.length > 1}
                onDragStart={(e) => {
                  setPriorityDragIndex(idx);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', String(idx));
                }}
                onDragOver={(e) => {
                  if (priorityDragIndex === null) return;
                  e.preventDefault();
                  e.dataTransfer.dropEffect = 'move';
                  if (priorityDragOverIndex !== idx) setPriorityDragOverIndex(idx);
                }}
                onDragLeave={() => {
                  if (priorityDragOverIndex === idx) setPriorityDragOverIndex(null);
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  if (priorityDragIndex !== null && priorityDragIndex !== idx) {
                    movePriority(priorityDragIndex, idx);
                  }
                  setPriorityDragIndex(null);
                  setPriorityDragOverIndex(null);
                }}
                onDragEnd={() => {
                  setPriorityDragIndex(null);
                  setPriorityDragOverIndex(null);
                }}
                className={cn(
                  'flex items-center justify-between gap-2 px-2.5 py-2 text-xs transition-colors',
                  activePriorities.length > 1 && 'cursor-grab active:cursor-grabbing',
                  isDragging && 'opacity-40 bg-slate-50 dark:bg-zinc-800/50',
                  isDropTarget && 'bg-sky-50/70 dark:bg-sky-950/40 ring-1 ring-inset ring-sky-400/60',
                )}
              >
                <div className="flex items-center gap-2 min-w-0">
                  {activePriorities.length > 1 && (
                    <GripVertical
                      className="size-3.5 text-slate-300 dark:text-zinc-600 shrink-0"
                      aria-hidden="true"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => togglePriority(item)}
                    aria-label={meta.label}
                    className="size-4 rounded border border-sky-500 bg-sky-500 text-white grid place-items-center shrink-0 hover:bg-sky-600 transition-colors cursor-pointer"
                  >
                    <Check className="size-3 stroke-[2.5]" />
                  </button>
                  <span
                    className={cn(
                      'inline-flex items-center justify-center min-w-[24px] h-5 px-1.5 rounded font-mono text-[10.5px] font-semibold tabular-nums shrink-0 border',
                      isFirst
                        ? 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800/70'
                        : 'bg-slate-50 text-slate-500 border-slate-200 dark:bg-zinc-800/70 dark:text-zinc-400 dark:border-zinc-700',
                    )}
                  >
                    #{idx + 1}
                  </span>
                  <div className="min-w-0">
                    <div className="font-medium text-slate-800 dark:text-zinc-100 truncate">
                      {meta.label}
                    </div>
                    <div className="text-[10.5px] text-slate-400 dark:text-zinc-500 truncate">
                      {meta.desc}
                    </div>
                  </div>
                </div>

                {activePriorities.length > 1 && (
                  <div className="flex items-center gap-0.5 shrink-0">
                    <button
                      type="button"
                      disabled={isFirst}
                      onClick={() => movePriority(idx, idx - 1)}
                      title={t('rules.videoOptions.moveUp')}
                      aria-label={t('rules.videoOptions.moveUp')}
                      className={cn(
                        'size-6 rounded inline-grid place-items-center transition-colors',
                        isFirst
                          ? 'text-slate-200 dark:text-zinc-700 cursor-not-allowed'
                          : 'text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer',
                      )}
                    >
                      <ChevronUp className="size-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={isLast}
                      onClick={() => movePriority(idx, idx + 1)}
                      title={t('rules.videoOptions.moveDown')}
                      aria-label={t('rules.videoOptions.moveDown')}
                      className={cn(
                        'size-6 rounded inline-grid place-items-center transition-colors',
                        isLast
                          ? 'text-slate-200 dark:text-zinc-700 cursor-not-allowed'
                          : 'text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer',
                      )}
                    >
                      <ChevronDown className="size-3.5" />
                    </button>
                  </div>
                )}
              </div>
            );
          })}

          {inactivePriorities.map((item) => {
            const meta = priorityMeta[item];
            return (
              <div
                key={item}
                onClick={() => togglePriority(item)}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs bg-slate-50/60 dark:bg-zinc-950/40 text-slate-400 dark:text-zinc-500 hover:bg-slate-100/70 dark:hover:bg-zinc-800/40 transition-colors cursor-pointer"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="size-4 rounded border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 shrink-0" />
                  <span className="font-medium truncate">{meta.label}</span>
                  <span className="text-[10.5px] text-slate-400/80 dark:text-zinc-600 truncate hidden sm:inline">
                    {meta.desc}
                  </span>
                </div>
                <span className="text-[10.5px] text-slate-400 dark:text-zinc-500 shrink-0">
                  {t('rules.videoOptions.enablePriority')}
                </span>
              </div>
            );
          })}
        </div>

        {activePriorities.length === 0 && (
          <p className="text-[11px] text-sky-600 dark:text-sky-400">
            {t('rules.videoOptions.anyModeActiveHint')}
          </p>
        )}

        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-[11px] text-slate-400 dark:text-zinc-500">
            {t('rules.videoOptions.recommendedPresets')}
          </span>
          {priorityQuickPresets.map((preset) => {
            const active = isSamePriorityOrder(activePriorities, preset.priorities);
            return (
              <button
                key={preset.label}
                type="button"
                onClick={() => updatePriorities(preset.priorities)}
                className={cn(
                  'inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] transition-colors cursor-pointer',
                  active
                    ? 'border-sky-300 dark:border-sky-700 bg-sky-50 dark:bg-sky-950/50 text-sky-700 dark:text-sky-300 font-medium'
                    : 'border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:border-sky-400 dark:hover:border-sky-500 hover:text-sky-600 dark:hover:text-sky-400',
                )}
              >
                {preset.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Minimum Quality Gate */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="text-xs font-medium text-slate-700 dark:text-zinc-300">
            {t('rules.videoOptions.minQualityLabel')}
          </span>
          <span className="text-[11px] text-slate-400 dark:text-zinc-500">
            {t('rules.videoOptions.minQualityHint')}
          </span>
        </div>
        <SegmentedControl
          value={value.minQuality ?? 'HD_720P'}
          onChange={(minQuality) => onChange({ ...value, minQuality })}
          options={minQualityOptions}
        />
      </div>

      {/* Preferred Creators / UP Priority List */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="text-xs font-medium text-slate-700 dark:text-zinc-300">
            {targetPlatform === 'bilibili'
              ? t('rules.videoOptions.preferredUpLabel')
              : t('rules.videoOptions.preferredChannelLabel')}
          </span>
          <span className="text-[11px] text-slate-400 dark:text-zinc-500">
            {t('rules.videoOptions.priorityOrderHint')}
          </span>
        </div>

        {/* Ordered priority creator list (draggable + up/down arrows) */}
        {creators.length > 0 && (
          <div className="rounded-lg border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 divide-y divide-slate-100 dark:divide-zinc-800/80 overflow-hidden">
            {creators.map((creator, idx) => {
              const isFirst = idx === 0;
              const isLast = idx === creators.length - 1;
              const isDragging = dragIndex === idx;
              const isDropTarget = dragOverIndex === idx && dragIndex !== null && dragIndex !== idx;

              return (
                <div
                  key={`${creator.id ?? creator.name}-${idx}`}
                  draggable={creators.length > 1}
                  onDragStart={(e) => {
                    setDragIndex(idx);
                    e.dataTransfer.effectAllowed = 'move';
                    e.dataTransfer.setData('text/plain', String(idx));
                  }}
                  onDragOver={(e) => {
                    if (dragIndex === null) return;
                    e.preventDefault();
                    e.dataTransfer.dropEffect = 'move';
                    if (dragOverIndex !== idx) setDragOverIndex(idx);
                  }}
                  onDragLeave={() => {
                    if (dragOverIndex === idx) setDragOverIndex(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    if (dragIndex !== null && dragIndex !== idx) {
                      moveCreator(dragIndex, idx);
                    }
                    setDragIndex(null);
                    setDragOverIndex(null);
                  }}
                  onDragEnd={() => {
                    setDragIndex(null);
                    setDragOverIndex(null);
                  }}
                  className={cn(
                    'flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs transition-colors',
                    creators.length > 1 && 'cursor-grab active:cursor-grabbing',
                    isDragging && 'opacity-40 bg-slate-50 dark:bg-zinc-800/50',
                    isDropTarget && 'bg-sky-50/70 dark:bg-sky-950/40 ring-1 ring-inset ring-sky-400/60',
                  )}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {creators.length > 1 && (
                      <GripVertical
                        className="size-3.5 text-slate-300 dark:text-zinc-600 shrink-0"
                        aria-hidden="true"
                      />
                    )}
                    <span
                      className={cn(
                        'inline-flex items-center justify-center min-w-[24px] h-5 px-1.5 rounded font-mono text-[10.5px] font-semibold tabular-nums shrink-0 border',
                        isFirst
                          ? 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/60 dark:text-sky-300 dark:border-sky-800/70'
                          : 'bg-slate-50 text-slate-500 border-slate-200 dark:bg-zinc-800/70 dark:text-zinc-400 dark:border-zinc-700',
                      )}
                    >
                      #{idx + 1}
                    </span>
                    <div className="flex items-center gap-1.5 min-w-0">
                      {creator.isOfficial && (
                        <BadgeCheck className="size-3.5 text-sky-500 shrink-0" aria-hidden="true" />
                      )}
                      <span className="font-medium text-slate-800 dark:text-zinc-200 truncate">
                        {creator.name}
                      </span>
                      {creator.id && (
                        <span className="text-[10.5px] font-mono text-slate-400 dark:text-zinc-500 shrink-0">
                          #{creator.id}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-0.5 shrink-0">
                    {creators.length > 1 && (
                      <>
                        <button
                          type="button"
                          disabled={isFirst}
                          onClick={() => moveCreator(idx, idx - 1)}
                          title={t('rules.videoOptions.moveUp')}
                          aria-label={t('rules.videoOptions.moveUp')}
                          className={cn(
                            'size-6 rounded inline-grid place-items-center transition-colors',
                            isFirst
                              ? 'text-slate-200 dark:text-zinc-700 cursor-not-allowed'
                              : 'text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer',
                          )}
                        >
                          <ChevronUp className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={isLast}
                          onClick={() => moveCreator(idx, idx + 1)}
                          title={t('rules.videoOptions.moveDown')}
                          aria-label={t('rules.videoOptions.moveDown')}
                          className={cn(
                            'size-6 rounded inline-grid place-items-center transition-colors',
                            isLast
                              ? 'text-slate-200 dark:text-zinc-700 cursor-not-allowed'
                              : 'text-slate-400 hover:text-slate-700 dark:hover:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 cursor-pointer',
                          )}
                        >
                          <ChevronDown className="size-3.5" />
                        </button>
                      </>
                    )}
                    <button
                      type="button"
                      onClick={() => removeCreator(idx)}
                      title={t('common.delete')}
                      aria-label={t('common.delete')}
                      className="size-6 rounded inline-grid place-items-center text-slate-400 hover:text-rose-500 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors cursor-pointer"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Input + Manual Add / Bilibili Live UP Search */}
        <div className="flex items-center gap-2">
          <Input
            value={creatorInput}
            onChange={(e) => setCreatorInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (targetPlatform === 'bilibili' && targetAccountId) {
                  void handleSearchBilibiliCreators();
                } else {
                  handleManualAdd();
                }
              }
            }}
            placeholder={
              targetPlatform === 'bilibili'
                ? t('rules.videoOptions.searchUpPlaceholder')
                : t('rules.videoOptions.searchChannelPlaceholder')
            }
            className="flex-1"
          />
          {targetPlatform === 'bilibili' && targetAccountId && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={searching}
              disabled={!creatorInput.trim()}
              onClick={() => void handleSearchBilibiliCreators()}
            >
              {!searching && <Search className="size-3.5" />}
              {t('rules.videoOptions.searchUpBtn')}
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!creatorInput.trim()}
            onClick={handleManualAdd}
          >
            <Plus className="size-3.5" />
            {t('rules.videoOptions.addCreatorBtn')}
          </Button>
        </div>

        {/* Live Bilibili UP search results */}
        {searchError && (
          <p className="text-[11px] text-amber-600 dark:text-amber-400">{searchError}</p>
        )}
        {searchResults.length > 0 && (
          <div className="rounded-lg border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 divide-y divide-slate-100 dark:divide-zinc-800 max-h-48 overflow-y-auto">
            {searchResults.map((up) => {
              const alreadyAdded = isSelected({ id: up.mid, name: up.name });
              return (
                <button
                  key={up.mid}
                  type="button"
                  disabled={alreadyAdded}
                  onClick={() => {
                    addCreator({
                      id: up.mid,
                      name: up.name,
                      platform: 'bilibili',
                      isOfficial: up.isOfficial,
                    });
                    setSearchResults([]);
                    setCreatorInput('');
                  }}
                  className={cn(
                    'w-full px-2.5 py-2 flex items-center justify-between gap-2 text-left text-xs transition-colors',
                    alreadyAdded
                      ? 'opacity-50 cursor-default'
                      : 'hover:bg-slate-50 dark:hover:bg-zinc-800/70 cursor-pointer',
                  )}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {up.avatarUrl ? (
                      <img
                        src={up.avatarUrl}
                        alt=""
                        referrerPolicy="no-referrer"
                        className="size-6 rounded-full object-cover shrink-0 bg-slate-100 dark:bg-zinc-800"
                      />
                    ) : (
                      <span className="size-6 rounded-full bg-sky-100 dark:bg-sky-950 text-sky-600 dark:text-sky-300 grid place-items-center text-[10px] font-semibold shrink-0">
                        UP
                      </span>
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-1 font-medium text-slate-900 dark:text-zinc-100 truncate">
                        <span className="truncate">{up.name}</span>
                        {up.isOfficial && (
                          <BadgeCheck className="size-3.5 text-sky-500 shrink-0" />
                        )}
                      </div>
                      <div className="text-[10.5px] text-slate-400 dark:text-zinc-500 truncate">
                        UID {up.mid}
                        {up.fans ? ` · ${formatFans(up.fans)}` : ''}
                        {up.officialTitle ? ` · ${up.officialTitle}` : ''}
                      </div>
                    </div>
                  </div>
                  <span className="text-[11px] font-medium text-blue-600 dark:text-blue-400 shrink-0">
                    {alreadyAdded
                      ? t('rules.videoOptions.addedCreator')
                      : t('rules.videoOptions.addCreatorBtn')}
                  </span>
                </button>
              );
            })}
          </div>
        )}

        {/* Curated quick-add presets */}
        <div className="flex items-center gap-1.5 flex-wrap pt-0.5">
          <span className="text-[11px] text-slate-400 dark:text-zinc-500">
            {t('rules.videoOptions.recommendedPresets')}
          </span>
          {presets.map((preset) => {
            const added = isSelected(preset);
            return (
              <button
                key={preset.id ?? preset.name}
                type="button"
                disabled={added}
                title={preset.id ? `${preset.name} (${preset.id})` : preset.name}
                onClick={() => addCreator(preset)}
                className={cn(
                  'inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] transition-colors',
                  added
                    ? 'border-slate-200/70 dark:border-zinc-800 text-slate-400 dark:text-zinc-600 cursor-default'
                    : 'border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:border-blue-400 dark:hover:border-blue-500 hover:text-blue-600 dark:hover:text-blue-400 cursor-pointer',
                )}
              >
                {preset.isOfficial && (
                  <BadgeCheck className="size-3 text-sky-500 shrink-0" aria-hidden="true" />
                )}
                <span>{preset.name}</span>
              </button>
            );
          })}
        </div>
      </div>

      {/* Blocked Creators / Channel Blacklist */}
      <div className="space-y-2 pt-2 border-t border-slate-200/70 dark:border-zinc-800/80">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-300">
            <Ban className="size-3.5 text-rose-500 shrink-0" aria-hidden="true" />
            {targetPlatform === 'bilibili'
              ? t('rules.videoOptions.blockedUpLabel')
              : t('rules.videoOptions.blockedChannelLabel')}
          </span>
          <span className="text-[11px] text-slate-400 dark:text-zinc-500">
            {t('rules.videoOptions.blockedHint')}
          </span>
        </div>

        {blockedCreators.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {blockedCreators.map((creator, idx) => (
              <span
                key={`${creator.id ?? creator.name}-${idx}`}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200/90 dark:border-rose-900/70 bg-rose-50/70 dark:bg-rose-950/30 px-2.5 py-1 text-xs text-rose-800 dark:text-rose-200"
              >
                <Ban className="size-3 text-rose-500 shrink-0" aria-hidden="true" />
                <span className="font-medium">{creator.name}</span>
                {creator.id && (
                  <span className="text-[10.5px] font-mono text-rose-500/80 dark:text-rose-400/80">
                    #{creator.id}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => removeBlockedCreator(idx)}
                  title={t('common.delete')}
                  aria-label={t('common.delete')}
                  className="ml-0.5 text-rose-400 hover:text-rose-600 dark:hover:text-rose-300 cursor-pointer"
                >
                  <X className="size-3" />
                </button>
              </span>
            ))}
          </div>
        )}

        <div className="flex items-center gap-2">
          <Input
            value={blockedInput}
            onChange={(e) => setBlockedInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                if (targetPlatform === 'bilibili' && targetAccountId) {
                  void handleSearchBlockedBilibiliCreators();
                } else {
                  handleManualAddBlocked();
                }
              }
            }}
            placeholder={
              targetPlatform === 'bilibili'
                ? t('rules.videoOptions.blockedUpPlaceholder')
                : t('rules.videoOptions.blockedChannelPlaceholder')
            }
            className="flex-1"
          />
          {targetPlatform === 'bilibili' && targetAccountId && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              loading={searchingBlocked}
              disabled={!blockedInput.trim()}
              onClick={() => void handleSearchBlockedBilibiliCreators()}
            >
              {!searchingBlocked && <Search className="size-3.5" />}
              {t('rules.videoOptions.searchUpBtn')}
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={!blockedInput.trim()}
            onClick={handleManualAddBlocked}
          >
            <Ban className="size-3.5 text-rose-500" />
            {t('rules.videoOptions.addBlockedBtn')}
          </Button>
        </div>

        {blockedSearchError && (
          <p className="text-[11px] text-amber-600 dark:text-amber-400">{blockedSearchError}</p>
        )}
        {blockedSearchResults.length > 0 && (
          <div className="rounded-lg border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 divide-y divide-slate-100 dark:divide-zinc-800 max-h-48 overflow-y-auto">
            {blockedSearchResults.map((up) => {
              const alreadyBlocked = isBlocked({ id: up.mid, name: up.name });
              return (
                <button
                  key={up.mid}
                  type="button"
                  disabled={alreadyBlocked}
                  onClick={() => {
                    addBlockedCreator({
                      id: up.mid,
                      name: up.name,
                      platform: 'bilibili',
                      isOfficial: up.isOfficial,
                    });
                    setBlockedSearchResults([]);
                    setBlockedInput('');
                  }}
                  className={cn(
                    'w-full px-2.5 py-2 flex items-center justify-between gap-2 text-left text-xs transition-colors',
                    alreadyBlocked
                      ? 'opacity-50 cursor-default'
                      : 'hover:bg-rose-50/50 dark:hover:bg-rose-950/20 cursor-pointer',
                  )}
                >
                  <div className="flex items-center gap-2 min-w-0">
                    {up.avatarUrl ? (
                      <img
                        src={up.avatarUrl}
                        alt=""
                        referrerPolicy="no-referrer"
                        className="size-6 rounded-full object-cover shrink-0 bg-slate-100 dark:bg-zinc-800"
                      />
                    ) : (
                      <span className="size-6 rounded-full bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 grid place-items-center text-[10px] font-semibold shrink-0">
                        UP
                      </span>
                    )}
                    <div className="min-w-0">
                      <div className="flex items-center gap-1 font-medium text-slate-900 dark:text-zinc-100 truncate">
                        <span className="truncate">{up.name}</span>
                        {up.isOfficial && (
                          <BadgeCheck className="size-3.5 text-sky-500 shrink-0" />
                        )}
                      </div>
                      <div className="text-[10.5px] text-slate-400 dark:text-zinc-500 truncate">
                        UID {up.mid}
                        {up.fans ? ` · ${formatFans(up.fans)}` : ''}
                        {up.officialTitle ? ` · ${up.officialTitle}` : ''}
                      </div>
                    </div>
                  </div>
                  <span className="text-[11px] font-medium text-rose-600 dark:text-rose-400 shrink-0">
                    {alreadyBlocked
                      ? t('rules.videoOptions.addedBlocked')
                      : t('rules.videoOptions.addBlockedBtn')}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Behavior switches */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1 border-t border-slate-200/70 dark:border-zinc-800/80">
        <div className="flex items-center justify-between gap-3 rounded-lg bg-white/80 dark:bg-zinc-900/60 border border-slate-200/70 dark:border-zinc-800 px-3 py-2">
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-800 dark:text-zinc-200">
              {t('rules.videoOptions.preferOfficialLabel')}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-zinc-400">
              {t('rules.videoOptions.preferOfficialDesc')}
            </div>
          </div>
          <Switch
            checked={value.preferOfficialLabels ?? true}
            onChange={(checked) => onChange({ ...value, preferOfficialLabels: checked })}
            ariaLabel={t('rules.videoOptions.preferOfficialLabel')}
          />
        </div>

        <div className="flex items-center justify-between gap-3 rounded-lg bg-white/80 dark:bg-zinc-900/60 border border-slate-200/70 dark:border-zinc-800 px-3 py-2">
          <div className="min-w-0">
            <div className="text-xs font-medium text-slate-800 dark:text-zinc-200">
              {t('rules.videoOptions.strictCreatorsLabel')}
            </div>
            <div className="text-[11px] text-slate-500 dark:text-zinc-400">
              {t('rules.videoOptions.strictCreatorsDesc')}
            </div>
          </div>
          <Switch
            checked={Boolean(value.strictCreatorsOnly) && creators.length > 0}
            disabled={creators.length === 0}
            onChange={(checked) => onChange({ ...value, strictCreatorsOnly: checked })}
            ariaLabel={t('rules.videoOptions.strictCreatorsLabel')}
          />
        </div>

        {targetPlatform === 'bilibili' && (
          <div className="sm:col-span-2 flex items-center justify-between gap-3 rounded-lg bg-white/80 dark:bg-zinc-900/60 border border-slate-200/70 dark:border-zinc-800 px-3 py-2">
            <div className="min-w-0">
              <div className="text-xs font-medium text-slate-800 dark:text-zinc-200">
                {t('rules.videoOptions.preferSinglePartLabel')}
              </div>
              <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                {t('rules.videoOptions.preferSinglePartDesc')}
              </div>
            </div>
            <Switch
              checked={value.preferSinglePart ?? true}
              onChange={(checked) => onChange({ ...value, preferSinglePart: checked })}
              ariaLabel={t('rules.videoOptions.preferSinglePartLabel')}
            />
          </div>
        )}
      </div>
    </div>
  );
}
