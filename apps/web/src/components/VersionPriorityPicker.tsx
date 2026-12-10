import { useState } from 'react';
import { Check, ChevronDown, ChevronUp, GripVertical, Layers } from 'lucide-react';
import {
  DEFAULT_VERSION_PRIORITIES,
  VERSION_PRIORITY_TYPES,
  resolveRuleVersionPreferences,
  type VersionPolicy,
  type VersionPriorityType,
} from '@tunesync/shared';
import { useI18n } from '../lib/i18n';
import { Switch, cn } from './ui';

export interface VersionPriorityValue {
  versionPolicy: VersionPolicy;
  versionPriorities: VersionPriorityType[];
  strictVersionOnly: boolean;
  reviewOnVersionFallback: boolean;
}

export const DEFAULT_VERSION_PRIORITY_VALUE: VersionPriorityValue = {
  versionPolicy: 'KEEP_ORIGINAL',
  versionPriorities: [...DEFAULT_VERSION_PRIORITIES],
  strictVersionOnly: false,
  reviewOnVersionFallback: false,
};

export function toVersionPriorityValue(rule?: {
  versionPolicy?: VersionPolicy | null;
  versionPriorities?: VersionPriorityType[] | null;
  strictVersionOnly?: boolean | null;
  reviewOnVersionFallback?: boolean | null;
}): VersionPriorityValue {
  const resolved = resolveRuleVersionPreferences(rule);
  return {
    versionPolicy: rule?.versionPolicy ?? 'KEEP_ORIGINAL',
    versionPriorities: resolved.priorities,
    strictVersionOnly: resolved.strictOnly,
    reviewOnVersionFallback: resolved.reviewOnFallback,
  };
}

function deriveLegacyPolicy(
  followSourceFirst: boolean,
  priorities: VersionPriorityType[],
  strictOnly: boolean,
): VersionPolicy {
  if (followSourceFirst) return 'KEEP_ORIGINAL';
  const top = priorities[0] ?? 'STUDIO';
  if (strictOnly && priorities.length === 1) {
    if (top === 'LIVE') return 'STRICT_LIVE';
    if (top === 'STUDIO') return 'STRICT_STUDIO';
  }
  return top === 'LIVE' ? 'PREFER_LIVE' : 'PREFER_STUDIO';
}

interface Props {
  value: VersionPriorityValue;
  onChange: (next: VersionPriorityValue) => void;
}

export function VersionPriorityPicker({ value, onChange }: Props) {
  const { t } = useI18n();
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const followSourceFirst = value.versionPolicy === 'KEEP_ORIGINAL';
  const activePriorities =
    value.versionPriorities.length > 0 ? value.versionPriorities : [...DEFAULT_VERSION_PRIORITIES];
  const inactivePriorities = VERSION_PRIORITY_TYPES.filter((p) => !activePriorities.includes(p));

  const commit = (patch: {
    followSourceFirst?: boolean;
    priorities?: VersionPriorityType[];
    strictVersionOnly?: boolean;
    reviewOnVersionFallback?: boolean;
  }) => {
    const nextFollow = patch.followSourceFirst ?? followSourceFirst;
    const nextPriorities =
      patch.priorities && patch.priorities.length > 0 ? patch.priorities : activePriorities;
    const nextStrict = patch.strictVersionOnly ?? value.strictVersionOnly;
    const nextReview = patch.reviewOnVersionFallback ?? value.reviewOnVersionFallback;
    onChange({
      versionPolicy: deriveLegacyPolicy(nextFollow, nextPriorities, nextStrict),
      versionPriorities: nextPriorities,
      strictVersionOnly: nextStrict,
      reviewOnVersionFallback: nextReview,
    });
  };

  const toggleVersion = (item: VersionPriorityType) => {
    if (activePriorities.includes(item)) {
      if (activePriorities.length <= 1) return; // Keep at least 1 active priority
      commit({ priorities: activePriorities.filter((p) => p !== item) });
    } else {
      commit({ priorities: [...activePriorities, item] });
    }
  };

  const moveVersion = (fromIndex: number, toIndex: number) => {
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
    commit({ priorities: next });
  };

  const versionMeta: Record<VersionPriorityType, { label: string; desc: string }> = {
    STUDIO: {
      label: t('rules.versionPriority.STUDIO'),
      desc: t('rules.versionPriority.STUDIO_desc'),
    },
    LIVE: {
      label: t('rules.versionPriority.LIVE'),
      desc: t('rules.versionPriority.LIVE_desc'),
    },
    ACOUSTIC: {
      label: t('rules.versionPriority.ACOUSTIC'),
      desc: t('rules.versionPriority.ACOUSTIC_desc'),
    },
    REMIX: {
      label: t('rules.versionPriority.REMIX'),
      desc: t('rules.versionPriority.REMIX_desc'),
    },
    INSTRUMENTAL: {
      label: t('rules.versionPriority.INSTRUMENTAL'),
      desc: t('rules.versionPriority.INSTRUMENTAL_desc'),
    },
  };

  const quickPresets: Array<{
    label: string;
    followSource: boolean;
    priorities: VersionPriorityType[];
    strictOnly: boolean;
  }> = [
    {
      label: t('rules.versionPriority.presetKeepOriginal'),
      followSource: true,
      priorities: ['STUDIO', 'LIVE', 'ACOUSTIC'],
      strictOnly: false,
    },
    {
      label: t('rules.versionPriority.presetStudioFirst'),
      followSource: false,
      priorities: ['STUDIO', 'LIVE', 'ACOUSTIC'],
      strictOnly: false,
    },
    {
      label: t('rules.versionPriority.presetLiveFirst'),
      followSource: false,
      priorities: ['LIVE', 'STUDIO', 'ACOUSTIC'],
      strictOnly: false,
    },
    {
      label: t('rules.versionPriority.presetStrictStudio'),
      followSource: false,
      priorities: ['STUDIO'],
      strictOnly: true,
    },
  ];

  const isPresetActive = (p: (typeof quickPresets)[number]) =>
    p.followSource === followSourceFirst &&
    p.strictOnly === value.strictVersionOnly &&
    p.priorities.length === activePriorities.length &&
    p.priorities.every((item, idx) => item === activePriorities[idx]);

  return (
    <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 p-3 space-y-2.5">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-zinc-200">
          <Layers className="size-3.5 text-blue-600 dark:text-blue-400 shrink-0" />
          <span>{t('rules.versionPriority.title')}</span>
        </div>
        <span className="text-[11px] text-slate-400 dark:text-zinc-500">
          {t('rules.versionPriority.hint')}
        </span>
      </div>

      {/* Quick Presets */}
      <div className="flex items-center gap-1.5 flex-wrap">
        {quickPresets.map((preset) => {
          const active = isPresetActive(preset);
          return (
            <button
              key={preset.label}
              type="button"
              onClick={() =>
                commit({
                  followSourceFirst: preset.followSource,
                  priorities: preset.priorities,
                  strictVersionOnly: preset.strictOnly,
                })
              }
              className={cn(
                'inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] transition-colors cursor-pointer',
                active
                  ? 'border-blue-300 dark:border-blue-700 bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 font-medium'
                  : 'border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-600 dark:text-zinc-300 hover:border-blue-400 dark:hover:border-blue-500',
              )}
            >
              {preset.label}
            </button>
          );
        })}
      </div>

      {/* Ranked Priority List */}
      <div className="rounded-lg border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 divide-y divide-slate-100 dark:divide-zinc-800/80 overflow-hidden">
        {activePriorities.map((item, idx) => {
          const isFirst = idx === 0;
          const isLast = idx === activePriorities.length - 1;
          const isDragging = dragIndex === idx;
          const isDropTarget = dragOverIndex === idx && dragIndex !== null && dragIndex !== idx;
          const meta = versionMeta[item];

          return (
            <div
              key={item}
              draggable={activePriorities.length > 1}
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
                  moveVersion(dragIndex, idx);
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
                activePriorities.length > 1 && 'cursor-grab active:cursor-grabbing',
                isDragging && 'opacity-40 bg-slate-50 dark:bg-zinc-800/50',
                isDropTarget && 'bg-blue-50/70 dark:bg-blue-950/40 ring-1 ring-inset ring-blue-400/60',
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
                  disabled={activePriorities.length <= 1}
                  onClick={() => toggleVersion(item)}
                  aria-label={meta.label}
                  className={cn(
                    'size-4 rounded border grid place-items-center shrink-0 transition-colors',
                    activePriorities.length <= 1
                      ? 'border-blue-300 bg-blue-400 text-white cursor-not-allowed'
                      : 'border-blue-500 bg-blue-500 text-white hover:bg-blue-600 cursor-pointer',
                  )}
                >
                  <Check className="size-3 stroke-[2.5]" />
                </button>
                <span
                  className={cn(
                    'inline-flex items-center justify-center min-w-[24px] h-5 px-1.5 rounded font-mono text-[10.5px] font-semibold tabular-nums shrink-0 border',
                    isFirst
                      ? 'bg-blue-50 text-blue-700 border-blue-200 dark:bg-blue-950/60 dark:text-blue-300 dark:border-blue-800/70'
                      : 'bg-slate-50 text-slate-500 border-slate-200 dark:bg-zinc-800/70 dark:text-zinc-400 dark:border-zinc-700',
                  )}
                >
                  #{idx + 1}
                </span>
                <div className="min-w-0">
                  <span className="font-medium text-slate-800 dark:text-zinc-100">{meta.label}</span>
                  <span className="ml-1.5 text-[10.5px] text-slate-400 dark:text-zinc-500 hidden sm:inline">
                    {meta.desc}
                  </span>
                </div>
              </div>

              {activePriorities.length > 1 && (
                <div className="flex items-center gap-0.5 shrink-0">
                  <button
                    type="button"
                    disabled={isFirst}
                    onClick={() => moveVersion(idx, idx - 1)}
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
                    onClick={() => moveVersion(idx, idx + 1)}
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
          const meta = versionMeta[item];
          return (
            <div
              key={item}
              onClick={() => toggleVersion(item)}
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

      {/* Behavior Switches */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 pt-0.5">
        <div className="flex items-center justify-between gap-2 rounded-lg bg-white/80 dark:bg-zinc-900/60 border border-slate-200/70 dark:border-zinc-800 px-2.5 py-1.5">
          <div className="min-w-0">
            <div className="text-[11.5px] font-medium text-slate-800 dark:text-zinc-200 truncate">
              {t('rules.versionPriority.followSourceLabel')}
            </div>
            <div className="text-[10.5px] text-slate-400 dark:text-zinc-500 truncate">
              {t('rules.versionPriority.followSourceDesc')}
            </div>
          </div>
          <Switch
            checked={followSourceFirst}
            onChange={(checked) => commit({ followSourceFirst: checked })}
            ariaLabel={t('rules.versionPriority.followSourceLabel')}
          />
        </div>

        <div className="flex items-center justify-between gap-2 rounded-lg bg-white/80 dark:bg-zinc-900/60 border border-slate-200/70 dark:border-zinc-800 px-2.5 py-1.5">
          <div className="min-w-0">
            <div className="text-[11.5px] font-medium text-slate-800 dark:text-zinc-200 truncate">
              {t('rules.versionPriority.strictOnlyLabel')}
            </div>
            <div className="text-[10.5px] text-slate-400 dark:text-zinc-500 truncate">
              {t('rules.versionPriority.strictOnlyDesc')}
            </div>
          </div>
          <Switch
            checked={value.strictVersionOnly}
            onChange={(checked) => commit({ strictVersionOnly: checked })}
            ariaLabel={t('rules.versionPriority.strictOnlyLabel')}
          />
        </div>

        <div className="flex items-center justify-between gap-2 rounded-lg bg-white/80 dark:bg-zinc-900/60 border border-slate-200/70 dark:border-zinc-800 px-2.5 py-1.5">
          <div className="min-w-0">
            <div className="text-[11.5px] font-medium text-slate-800 dark:text-zinc-200 truncate">
              {t('rules.versionPriority.reviewOnFallbackLabel')}
            </div>
            <div className="text-[10.5px] text-slate-400 dark:text-zinc-500 truncate">
              {t('rules.versionPriority.reviewOnFallbackDesc')}
            </div>
          </div>
          <Switch
            checked={value.reviewOnVersionFallback}
            onChange={(checked) => commit({ reviewOnVersionFallback: checked })}
            ariaLabel={t('rules.versionPriority.reviewOnFallbackLabel')}
          />
        </div>
      </div>
    </div>
  );
}
