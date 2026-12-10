import { useState, type ReactNode } from 'react';
import { ArrowLeft, ArrowRight, Check, Copy } from 'lucide-react';
import { useI18n } from '../lib/i18n';
import { Button, cn } from './ui';

export function CopyChip({ value, label }: { value: string; label?: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard failure
    }
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      title={t('authGuide.clickToCopy', { value })}
      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-50 dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 hover:border-slate-300 dark:hover:border-zinc-600 text-xs font-mono text-slate-900 dark:text-zinc-100 cursor-pointer max-w-full"
    >
      <span className="truncate">{label ?? value}</span>
      {copied ? (
        <Check className="size-3.5 text-emerald-600 dark:text-emerald-400 shrink-0" />
      ) : (
        <Copy className="size-3.5 text-slate-400 dark:text-zinc-500 shrink-0" />
      )}
    </button>
  );
}

export interface WizardStep {
  key: string;
  shortTitle: string;
  title: string;
  subtitle?: string;
  body: ReactNode;
  canProceed?: boolean;
  nextLabel?: string;
}

export function StepWizard({
  steps,
  currentStep,
  onStepChange,
  finalAction,
}: {
  steps: WizardStep[];
  currentStep: number;
  onStepChange: (index: number) => void;
  finalAction?: ReactNode;
}) {
  const { t } = useI18n();
  const safeIndex = Math.max(0, Math.min(currentStep, steps.length - 1));
  const active = steps[safeIndex]!;
  const isFirst = safeIndex === 0;
  const isLast = safeIndex === steps.length - 1;

  return (
    <div className="space-y-5">
      <nav aria-label={t('authGuide.setupSteps')} className="flex items-center gap-1.5 overflow-x-auto pb-1">
        {steps.map((step, idx) => {
          const done = idx < safeIndex;
          const current = idx === safeIndex;
          return (
            <div key={step.key} className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => onStepChange(idx)}
                className={cn(
                  'inline-flex items-center gap-2 px-2.5 py-1.5 rounded-lg text-xs font-medium cursor-pointer',
                  current
                    ? 'bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300'
                    : done
                      ? 'text-slate-700 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
                      : 'text-slate-400 dark:text-zinc-500 hover:text-slate-600 dark:hover:text-zinc-300 hover:bg-slate-100/60 dark:hover:bg-zinc-800/60',
                )}
              >
                <span
                  className={cn(
                    'size-5 rounded-full inline-grid place-items-center text-[11px] font-mono shrink-0',
                    current
                      ? 'bg-blue-600 dark:bg-blue-500 text-white'
                      : done
                        ? 'bg-emerald-100 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-400'
                        : 'bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 border border-slate-200 dark:border-zinc-700',
                  )}
                >
                  {done ? <Check className="size-3" /> : idx + 1}
                </span>
                <span className="whitespace-nowrap">{step.shortTitle}</span>
              </button>

              {idx < steps.length - 1 && (
                <span
                  aria-hidden="true"
                  className="w-4 h-px bg-slate-200 dark:bg-zinc-700 shrink-0"
                />
              )}
            </div>
          );
        })}
      </nav>

      <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/60 p-4 sm:p-5 space-y-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-mono text-slate-400 dark:text-zinc-500">
              {t('authGuide.stepOf', { safeIndex1: safeIndex + 1, stepsLength: steps.length })}
            </span>
          </div>
          <h3 className="text-[15px] font-semibold text-slate-900 dark:text-zinc-100">
            {active.title}
          </h3>
          {active.subtitle && (
            <p className="text-xs text-slate-500 dark:text-zinc-400 leading-relaxed">
              {active.subtitle}
            </p>
          )}
        </div>

        <div>{active.body}</div>
      </div>

      <div className="flex items-center justify-between gap-3 pt-1">
        <div>
          {!isFirst && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => onStepChange(safeIndex - 1)}
            >
              <ArrowLeft className="size-3.5" />
              {t('authGuide.previous')}
            </Button>
          )}
        </div>

        <div className="flex items-center gap-2">
          {!isLast ? (
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={active.canProceed === false}
              onClick={() => onStepChange(safeIndex + 1)}
            >
              {active.nextLabel ?? t('authGuide.next')}
              <ArrowRight className="size-3.5" />
            </Button>
          ) : (
            finalAction
          )}
        </div>
      </div>
    </div>
  );
}

export function DevToolsMockup({
  siteUrl,
  filterKeyword,
  requestName,
  headers,
}: {
  siteUrl: string;
  filterKeyword: string;
  requestName: string;
  headers: Array<{ name: string; preview: string }>;
}) {
  const { t } = useI18n();
  return (
    <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden text-xs">
      <div className="px-3 py-2 bg-slate-50 dark:bg-zinc-950 border-b border-slate-200 dark:border-zinc-800 flex items-center gap-2.5">
        <div className="flex items-center gap-1 shrink-0">
          <span className="size-2 rounded-full bg-slate-300 dark:bg-zinc-700" />
          <span className="size-2 rounded-full bg-slate-300 dark:bg-zinc-700" />
          <span className="size-2 rounded-full bg-slate-300 dark:bg-zinc-700" />
        </div>
        <div className="px-2.5 py-0.5 rounded bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-[11px] font-mono text-slate-500 dark:text-zinc-400 truncate">
          {siteUrl}
        </div>
      </div>

      <div className="px-3 py-2 border-b border-slate-200 dark:border-zinc-800 flex items-center gap-3 flex-wrap">
        <div className="flex items-center gap-3 text-[11px] shrink-0">
          <span className="text-slate-400 dark:text-zinc-500">Elements</span>
          <span className="text-slate-400 dark:text-zinc-500">Console</span>
          <span className="font-semibold text-blue-600 dark:text-blue-400 border-b-2 border-blue-600 dark:border-blue-400 pb-0.5">
            Network
          </span>
        </div>
        <div className="px-2 py-0.5 rounded bg-slate-50 dark:bg-zinc-950 border border-blue-300 dark:border-blue-700 text-[11px] font-mono text-slate-900 dark:text-zinc-100">
          Filter: {filterKeyword}
        </div>
        <span className="text-[11px] text-slate-400 dark:text-zinc-500">Fetch/XHR</span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-12 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-zinc-800">
        <div className="sm:col-span-4 p-2.5 space-y-1.5">
          <div className="text-[10.5px] text-slate-400 dark:text-zinc-500 px-1.5">Name</div>
          <div className="px-2 py-1.5 rounded-md bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-medium text-[11px] font-mono truncate">
            {requestName}
          </div>
          <div className="px-2 py-1 text-[11px] text-slate-400/70 dark:text-zinc-500/70 font-mono truncate">
            config.json
          </div>
          <div className="px-2 py-1 text-[11px] text-slate-400/70 dark:text-zinc-500/70 font-mono truncate">
            metrics
          </div>
        </div>

        <div className="sm:col-span-8 p-2.5 space-y-2">
          <div className="text-[11px] font-medium text-slate-500 dark:text-zinc-400">
            ▼ Request Headers
          </div>
          <div className="space-y-1.5">
            {headers.map((h) => (
              <div
                key={h.name}
                className="rounded-lg border border-blue-200 dark:border-blue-800/70 bg-blue-50/50 dark:bg-blue-950/30 px-2.5 py-2 flex items-center justify-between gap-2"
              >
                <div className="min-w-0">
                  <div className="text-[11px] font-semibold font-mono text-blue-700 dark:text-blue-300">
                    {h.name}
                  </div>
                  <div className="text-[10.5px] font-mono text-slate-500 dark:text-zinc-400 truncate">
                    {h.preview}
                  </div>
                </div>
                <span className="px-2 py-0.5 rounded bg-blue-600 dark:bg-blue-500 text-white text-[10px] font-medium shrink-0">
                  {t('authGuide.copyThis')}
                </span>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

export function SpotifyCurlMockup() {
  const { t } = useI18n();
  return (
    <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden text-xs">
      <div className="px-3 py-2 bg-slate-50 dark:bg-zinc-950 border-b border-slate-200 dark:border-zinc-800 flex items-center gap-2.5">
        <div className="flex items-center gap-1 shrink-0">
          <span className="size-2 rounded-full bg-slate-300 dark:bg-zinc-700" />
          <span className="size-2 rounded-full bg-slate-300 dark:bg-zinc-700" />
          <span className="size-2 rounded-full bg-slate-300 dark:bg-zinc-700" />
        </div>
        <div className="px-2.5 py-0.5 rounded bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-[11px] font-mono text-slate-500 dark:text-zinc-400 truncate">
          {t('authGuide.httpsOpenSpotifyCom')}
        </div>
      </div>

      <div className="px-3 py-2 border-b border-slate-200 dark:border-zinc-800 flex items-center gap-3 flex-wrap">
        <span className="font-semibold text-blue-600 dark:text-blue-400 border-b-2 border-blue-600 dark:border-blue-400 pb-0.5 text-[11px]">
          Network
        </span>
        <div className="px-2 py-0.5 rounded bg-slate-50 dark:bg-zinc-950 border border-blue-300 dark:border-blue-700 text-[11px] font-mono text-slate-900 dark:text-zinc-100">
          Filter: pathfinder
        </div>
        <span className="text-[11px] text-slate-400 dark:text-zinc-500">Fetch/XHR</span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-12 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-zinc-800">
        <div className="sm:col-span-5 p-2.5 space-y-1.5">
          <div className="text-[10.5px] text-slate-400 dark:text-zinc-500 px-1.5">
            {t('authGuide.nameAnyQueryRequest')}
          </div>
          <div className="px-2 py-1.5 rounded-md bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-medium text-[11px] font-mono flex items-center justify-between gap-2">
            <span className="truncate">query</span>
            <span className="text-[10px] opacity-80 shrink-0">{t('authGuide.postAnyRequest')}</span>
          </div>
          <div className="px-2 py-1 text-[11px] text-slate-400/70 dark:text-zinc-500/70 font-mono">
            query
          </div>
        </div>

        <div className="sm:col-span-7 p-2.5 space-y-2">
          <div className="text-[11px] text-slate-500 dark:text-zinc-400">
            {t('authGuide.rightClickAnyQuery')}
          </div>
          <div className="rounded-lg border border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-950 p-2 space-y-1 text-[11.5px]">
            <div className="px-2 py-1 text-slate-400 dark:text-zinc-500">Open in new tab</div>
            <div className="px-2 py-1 rounded bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-medium flex items-center justify-between">
              <span>Copy → Copy as cURL (bash)</span>
              <span className="px-1.5 py-0.5 rounded bg-blue-600 dark:bg-blue-500 text-white text-[10px]">
                {t('authGuide.clickHere')}
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

export function SpotifyDashboardMockup({ redirectUri }: { redirectUri: string }) {
  const { t } = useI18n();
  return (
    <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden text-xs">
      <div className="px-3 py-2 bg-slate-50 dark:bg-zinc-950 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-slate-900 dark:text-zinc-100 font-mono">
          developer.spotify.com/dashboard → App Settings
        </span>
        <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
          {t('authGuide.checkWebApi')}
        </span>
      </div>

      <div className="p-3.5 space-y-3">
        <div className="space-y-1">
          <div className="text-[11px] text-slate-500 dark:text-zinc-400">
            {t('authGuide.n1CopyClientId')}
          </div>
          <div className="px-2.5 py-1.5 rounded-lg border border-blue-200 dark:border-blue-800/70 bg-blue-50/50 dark:bg-blue-950/30 text-[11.5px] font-mono text-blue-700 dark:text-blue-300">
            a1b2c3d4e5f67890a1b2c3d4e5f67890
          </div>
        </div>

        <div className="space-y-1">
          <div className="text-[11px] text-slate-500 dark:text-zinc-400">
            {t('authGuide.n2AddToRedirect')}
          </div>
          <div className="flex items-center gap-2">
            <div className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-blue-200 dark:border-blue-800/70 bg-blue-50/50 dark:bg-blue-950/30 text-[11px] font-mono text-blue-700 dark:text-blue-300 truncate">
              {redirectUri}
            </div>
            <span className="px-2.5 py-1.5 rounded-lg bg-blue-600 dark:bg-blue-500 text-white text-[11px] font-medium shrink-0">
              Save
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}

export function QQPlaylistMockup() {
  const { t } = useI18n();
  return (
    <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3.5 space-y-2 text-xs">
      <div className="text-[11px] text-slate-500 dark:text-zinc-400">
        {t('authGuide.shareLinkExamplePaste')}
      </div>
      <div className="px-3 py-2 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 font-mono text-[11.5px] flex items-center flex-wrap gap-1">
        <span className="text-slate-500 dark:text-zinc-400">
          https://y.qq.com/n/ryqq/playlist/
        </span>
        <span className="px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-semibold">
          7823412345
        </span>
      </div>
    </div>
  );
}

export function NetEasePlaylistMockup() {
  const { t } = useI18n();
  return (
    <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3.5 space-y-2 text-xs">
      <div className="text-[11px] text-slate-500 dark:text-zinc-400">
        {t('authGuide.shareLinkExampleSupports')}
      </div>
      <div className="px-3 py-2 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 font-mono text-[11.5px] flex items-center flex-wrap gap-1">
        <span className="text-slate-500 dark:text-zinc-400">
          https://music.163.com/#/playlist?id=
        </span>
        <span className="px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-semibold">
          2829883282
        </span>
      </div>
    </div>
  );
}

export function YouTubeMusicPlaylistMockup() {
  const { t } = useI18n();
  return (
    <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3.5 space-y-2 text-xs">
      <div className="text-[11px] text-slate-500 dark:text-zinc-400">
        {t('authGuide.publicPlaylistLinkExample')}
      </div>
      <div className="px-3 py-2 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 font-mono text-[11.5px] flex items-center flex-wrap gap-1">
        <span className="text-slate-500 dark:text-zinc-400">
          https://music.youtube.com/playlist?list=
        </span>
        <span className="px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-semibold">
          PLxxxxxxxxxxxx
        </span>
      </div>
    </div>
  );
}

export function TidalDashboardMockup({ redirectUri }: { redirectUri: string }) {
  const { t } = useI18n();
  return (
    <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden text-xs">
      <div className="px-3 py-2 bg-slate-50 dark:bg-zinc-950 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-2 flex-wrap">
        <span className="text-[11px] font-medium text-slate-900 dark:text-zinc-100 font-mono">
          developer.tidal.com/dashboard → Create new app → App Details
        </span>
        <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
          {t('authGuide.pkceNoClientSecret')}
        </span>
      </div>

      <div className="p-3.5 space-y-3">
        <div className="space-y-1">
          <div className="text-[11px] text-slate-500 dark:text-zinc-400">
            {t('authGuide.n1EnterAnApp')}
          </div>
        </div>

        <div className="space-y-1">
          <div className="text-[11px] text-slate-500 dark:text-zinc-400">
            {t('authGuide.n2AddTheExact')}
          </div>
          <div className="flex items-center gap-2">
            <div className="flex-1 min-w-0 px-2.5 py-1.5 rounded-lg border border-blue-200 dark:border-blue-800/70 bg-blue-50/50 dark:bg-blue-950/30 text-[11px] font-mono text-blue-700 dark:text-blue-300 truncate">
              {redirectUri}
            </div>
            <span className="px-2.5 py-1.5 rounded-lg bg-blue-600 dark:bg-blue-500 text-white text-[11px] font-medium shrink-0">
              Save
            </span>
          </div>
        </div>

        <div className="space-y-1.5">
          <div className="text-[11px] text-slate-500 dark:text-zinc-400">
            {t('authGuide.n3EnableThese3')}
          </div>
          <div className="flex flex-wrap gap-1.5">
            {['user.read', 'playlists.read', 'playlists.write'].map((scope) => (
              <span
                key={scope}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-emerald-200 dark:border-emerald-800/70 bg-emerald-50/70 dark:bg-emerald-950/40 text-[11px] font-mono text-emerald-700 dark:text-emerald-300"
              >
                <Check className="size-3" />
                {scope}
              </span>
            ))}
          </div>
        </div>

        <div className="space-y-1">
          <div className="text-[11px] text-slate-500 dark:text-zinc-400">
            {t('authGuide.n4CopyTheClient')}
          </div>
        </div>
      </div>
    </div>
  );
}

export function DeezerPlaylistMockup() {
  const { t } = useI18n();
  return (
    <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-3.5 space-y-2 text-xs">
      <div className="text-[11px] text-slate-500 dark:text-zinc-400">
        {t('authGuide.publicPlaylistLinkExample2')}
      </div>
      <div className="px-3 py-2 rounded-lg bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 font-mono text-[11.5px] flex items-center flex-wrap gap-1">
        <span className="text-slate-500 dark:text-zinc-400">
          https://www.deezer.com/playlist/
        </span>
        <span className="px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-semibold">
          1234567890
        </span>
      </div>
    </div>
  );
}

export function DeezerArlCookieMockup() {
  const { t, isEn } = useI18n();
  return (
    <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden text-xs">
      <div className="px-3 py-2 bg-slate-50 dark:bg-zinc-950 border-b border-slate-200 dark:border-zinc-800 flex items-center gap-2.5">
        <div className="flex items-center gap-1 shrink-0">
          <span className="size-2 rounded-full bg-slate-300 dark:bg-zinc-700" />
          <span className="size-2 rounded-full bg-slate-300 dark:bg-zinc-700" />
          <span className="size-2 rounded-full bg-slate-300 dark:bg-zinc-700" />
        </div>
        <div className="px-2.5 py-0.5 rounded bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 text-[11px] font-mono text-slate-500 dark:text-zinc-400 truncate">
          https://www.deezer.com
        </div>
      </div>

      <div className="px-3 py-2 border-b border-slate-200 dark:border-zinc-800 flex items-center gap-3 flex-wrap text-[11px]">
        <span className="text-slate-400 dark:text-zinc-500">Elements</span>
        <span className="text-slate-400 dark:text-zinc-500">Network</span>
        <span className="font-semibold text-blue-600 dark:text-blue-400 border-b-2 border-blue-600 dark:border-blue-400 pb-0.5">
          Application (Firefox: Storage)
        </span>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-12 divide-y sm:divide-y-0 sm:divide-x divide-slate-200 dark:divide-zinc-800">
        <div className="sm:col-span-4 p-2.5 space-y-1 text-[11px]">
          <div className="text-slate-500 dark:text-zinc-400 font-medium">▼ Cookies</div>
          <div className="pl-3 px-2 py-1.5 rounded-md bg-blue-50 dark:bg-blue-950/60 text-blue-700 dark:text-blue-300 font-mono truncate">
            https://www.deezer.com
          </div>
          <div className="pl-3 px-2 py-1 text-slate-400/70 dark:text-zinc-500/70 font-mono truncate">
            Local Storage
          </div>
        </div>

        <div className="sm:col-span-8 p-2.5 space-y-2">
          <div className="grid grid-cols-[72px_1fr] text-[10.5px] text-slate-400 dark:text-zinc-500 px-2">
            <span>Name</span>
            <span>Value</span>
          </div>
          <div className="rounded-lg border border-blue-200 dark:border-blue-800/70 bg-blue-50/50 dark:bg-blue-950/30 px-2.5 py-2 flex items-center justify-between gap-2">
            <div className="min-w-0 flex items-center gap-3">
              <span className="text-[11px] font-semibold font-mono text-blue-700 dark:text-blue-300 shrink-0">
                arl
              </span>
              <span className="text-[10.5px] font-mono text-slate-500 dark:text-zinc-400 truncate">
                {t('authGuide.a1b2c3d4e5f6192CharHex')}
              </span>
            </div>
            <span className="px-2 py-0.5 rounded bg-blue-600 dark:bg-blue-500 text-white text-[10px] font-medium shrink-0">
              {t('authGuide.doubleClickValue')}
            </span>
          </div>
          <div className="text-[11px] text-slate-500 dark:text-zinc-400 leading-relaxed px-0.5">
            {t('authGuide.deezerArlNotePrefix')}{' '}
            <span className="font-mono">arl</span>{' '}
            {t('authGuide.deezerArlNoteSuffix')}
          </div>
        </div>
      </div>
    </div>
  );
}

export function DeezerTokenGuideMockup() {
  const { t, isEn } = useI18n();
  return (
    <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 overflow-hidden text-xs">
      <div className="px-3 py-2 bg-slate-50 dark:bg-zinc-950 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-2">
        <span className="text-[11px] font-medium text-slate-900 dark:text-zinc-100 font-mono">
          developers.deezer.com/myapps → OAuth Access Token
        </span>
        <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
          {t('authGuide.offlineLongLivedToken')}
        </span>
      </div>
      <div className="p-3.5 space-y-2.5 text-[11.5px] text-slate-600 dark:text-zinc-300 leading-relaxed">
        <div>
          <span className="font-semibold text-slate-900 dark:text-zinc-100">
            {t('authGuide.n1CreateApp')}
          </span>
          {t('authGuide.signInToDeezer')}
        </div>
        <div>
          <span className="font-semibold text-slate-900 dark:text-zinc-100">
            {t('authGuide.n2SelectPermissions')}
          </span>
          {t('authGuide.includeTheFollowingPermissions')}
          <div className="flex flex-wrap gap-1.5 mt-1.5">
            {['basic_access', 'manage_library', 'delete_library', 'offline_access'].map((perm) => (
              <span
                key={perm}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-blue-200 dark:border-blue-800/70 bg-blue-50/60 dark:bg-blue-950/30 text-[11px] font-mono text-blue-700 dark:text-blue-300"
              >
                {perm}
              </span>
            ))}
          </div>
        </div>
        <div>
          <span className="font-semibold text-slate-900 dark:text-zinc-100">
            {t('authGuide.n3ExchangeToken')}
          </span>
          {t('authGuide.deezerTokenNotePrefix')}{' '}
          <span className="font-mono">access_token</span>{' '}
          {t('authGuide.deezerTokenNoteSuffix')}
        </div>
      </div>
    </div>
  );
}

export function ModeCard({
  title,
  tag,
  selected,
  onClick,
  bullets,
}: {
  title: string;
  tag: string;
  selected?: boolean;
  onClick?: () => void;
  bullets: Array<{ label: string; text: string }>;
}) {
  const Tag = onClick ? 'button' : 'div';
  return (
    <Tag
      type={onClick ? 'button' : undefined}
      onClick={onClick}
      className={cn(
        'text-left rounded-xl p-4 sm:px-5 sm:py-4 flex flex-col justify-start gap-2.5 w-full border transition-colors',
        onClick && 'cursor-pointer',
        selected
          ? 'bg-blue-50/50 dark:bg-blue-950/30 border-blue-500 dark:border-blue-400 ring-1 ring-blue-500/30'
          : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 hover:border-slate-300 dark:hover:border-zinc-700',
      )}
    >
      <div className="flex items-center justify-between gap-3 w-full">
        <div className="flex items-center gap-2.5 min-w-0">
          {onClick && (
            <span
              aria-hidden="true"
              className={cn(
                'size-4 rounded-full inline-grid place-items-center shrink-0',
                selected
                  ? 'bg-blue-600 dark:bg-blue-500 text-white'
                  : 'border border-slate-300 dark:border-zinc-600 bg-white dark:bg-zinc-900',
              )}
            >
              {selected && <Check className="size-2.5 stroke-[3]" />}
            </span>
          )}
          <span className="text-[13.5px] font-semibold text-slate-900 dark:text-zinc-100 leading-snug">
            {title}
          </span>
        </div>
        <span
          className={cn(
            'text-[11px] px-2.5 py-0.5 rounded-full whitespace-nowrap shrink-0 font-medium',
            selected
              ? 'bg-blue-100 dark:bg-blue-950/70 text-blue-700 dark:text-blue-300'
              : 'bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-400',
          )}
        >
          {tag}
        </span>
      </div>
      <dl
        className={cn(
          'grid grid-cols-[auto_1fr] gap-x-3.5 gap-y-1.5 text-xs leading-relaxed w-full',
          onClick && 'pl-6',
        )}
      >
        {bullets.map((b) => (
          <div key={b.label} className="contents">
            <dt className="text-slate-400 dark:text-zinc-500 whitespace-nowrap">{b.label}</dt>
            <dd className="text-slate-700 dark:text-zinc-300 min-w-0">{b.text}</dd>
          </div>
        ))}
      </dl>
    </Tag>
  );
}
