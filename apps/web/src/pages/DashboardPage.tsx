import { useEffect, useRef } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowLeftRight,
  ArrowRight,
  ListMusic,
  Play,
  Square,
  Terminal,
  Trash2,
  Users,
} from 'lucide-react';
import type {
  PlatformAccountDto,
  ReviewItemDto,
  SyncProgressEvent,
  SyncRuleDto,
  SyncRunDto,
} from '@tunesync/shared';
import {
  HealthBadge,
  PlatformBadge,
  RunStatusBadge,
  SyncModeBadge,
  getVersionPolicyLabel,
} from '../components/Badges';
import {
  AlertBanner,
  Button,
  Card,
  CardHeader,
  PageHeader,
  Pill,
  StatCard,
  StatusDot,
} from '../components/ui';
import {
  localizeEventMessage,
  localizeHealthMessage,
  localizeRunError,
  useI18n,
} from '../lib/i18n';

interface Props {
  accounts: PlatformAccountDto[];
  rules: SyncRuleDto[];
  runs: SyncRunDto[];
  reviews: ReviewItemDto[];
  events: SyncProgressEvent[];
  onClearEvents: () => void;
  onSyncRule: (ruleId: string) => void;
  onCancelSyncRule: (ruleId: string) => void;
  onSyncAllRules: () => void;
  syncingAll: boolean;
  onNavigate: (
    tab:
      | 'dashboard'
      | 'library'
      | 'insights'
      | 'accounts'
      | 'rules'
      | 'history'
      | 'reviews'
      | 'dead-tracks'
      | 'transfer'
      | 'settings',
  ) => void;
  busyRuleIds: ReadonlySet<string>;
}

export function DashboardPage({
  accounts,
  rules,
  runs,
  reviews,
  events,
  onClearEvents,
  onSyncRule,
  onCancelSyncRule,
  onSyncAllRules,
  syncingAll,
  onNavigate,
  busyRuleIds,
}: Props) {
  const { locale, isEn, t } = useI18n();
  const activeAccountsCount = accounts.filter((a) => a.healthStatus === 'ACTIVE').length;
  const expiredAccounts = accounts.filter((a) => a.healthStatus !== 'ACTIVE');
  const enabledRulesCount = rules.filter((r) => r.enabled).length;
  const totalAddedCount = runs.reduce((acc, r) => acc + r.addedCount, 0);
  const ruleMap = new Map(rules.map((r) => [r.id, r]));
  const terminalRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = terminalRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [events]);

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('common.overview')}
        description={t('dashboard.monitorMusicPlatformAccount')}
        actions={
          <>
            <Button variant="secondary" onClick={() => onNavigate('accounts')}>
              {t('common.accounts')}
            </Button>
            <Button variant="primary" onClick={() => onNavigate('rules')}>
              {t('dashboard.manageRules')}
            </Button>
          </>
        }
      />

      {expiredAccounts.length > 0 && (
        <AlertBanner
          tone="warning"
          title={t('dashboard.expiredAccountsAlertTitle', {
            count: expiredAccounts.length,
          })}
          description={t('dashboard.expiredAccountsAlertDesc', {
            names: expiredAccounts.map((a) => a.displayName).join(isEn ? ', ' : '、'),
          })}
          action={
            <Button variant="secondary" size="sm" onClick={() => onNavigate('accounts')}>
              {t('dashboard.renew')}
            </Button>
          }
        />
      )}

      {/* KPI Stat Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <StatCard
          label={t('dashboard.connectedAccounts')}
          value={accounts.length}
          meta={t('dashboard.activeAttention', { activeAccountsCount, expiredAccountsLength: expiredAccounts.length })}
          icon={<Users className="size-4" />}
          onClick={() => onNavigate('accounts')}
        />

        <StatCard
          label={t('common.syncRules')}
          value={rules.length}
          meta={t('dashboard.enabledTotal', { enabledRulesCount, rulesLength: rules.length })}
          icon={<ListMusic className="size-4" />}
          onClick={() => onNavigate('rules')}
        />

        <StatCard
          label={t('dashboard.pendingReviews')}
          value={reviews.length}
          meta={t('dashboard.degradedLowConfidenceUnavailable')}
          icon={<AlertTriangle className="size-4" />}
          onClick={() => onNavigate('reviews')}
        />

        <StatCard
          label={t('dashboard.totalSyncRuns')}
          value={runs.length}
          meta={t('dashboard.tracksAdded', { totalAddedCount })}
          icon={<Activity className="size-4" />}
          onClick={() => onNavigate('history')}
        />
      </div>

      {/* Main 2/3 + 1/3 Grid: Quick Sync Rules & SSE Live Log */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-stretch">
        <Card className="lg:col-span-2 overflow-hidden flex flex-col">
          <CardHeader
            title={t('dashboard.quickSyncTasks')}
            description={t('dashboard.triggerAnImmediateSync')}
            action={
              <div className="flex items-center gap-1.5">
                {rules.length > 1 && (
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={syncingAll}
                    onClick={onSyncAllRules}
                  >
                    {!syncingAll && <Play className="size-3.5" aria-hidden="true" />}
                    {syncingAll
                      ? t('common.syncingAll')
                      : t('dashboard.syncAll')}
                  </Button>
                )}
                <Button variant="ghost" size="sm" onClick={() => onNavigate('rules')}>
                  {t('dashboard.allRules')}
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </Button>
              </div>
            }
          />

          {rules.length === 0 ? (
            <div className="flex-1 px-6 py-12 text-center flex flex-col items-center justify-center gap-3">
              <div className="size-11 rounded-xl bg-slate-100 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 grid place-items-center">
                <ListMusic className="size-5" />
              </div>
              <div className="space-y-1 max-w-sm">
                <p className="text-sm font-medium text-slate-900 dark:text-zinc-100">
                  {t('dashboard.noSyncRulesConfigured')}
                </p>
                <p className="text-xs leading-relaxed text-slate-500 dark:text-zinc-400">
                  {t('dashboard.connectYourMusicPlatforms')}
                </p>
              </div>
              <div className="pt-1 flex items-center gap-2 flex-wrap justify-center">
                <Button variant="secondary" size="sm" onClick={() => onNavigate('accounts')}>
                  {t('dashboard.connectAccounts')}
                </Button>
                <Button variant="secondary" size="sm" onClick={() => onNavigate('rules')}>
                  {t('dashboard.createRule')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="divide-y divide-slate-200 dark:divide-zinc-800">
              {rules.map((rule) => {
                const isBusy = busyRuleIds.has(rule.id) || Boolean(rule.isRunning);
                const policyLabel = getVersionPolicyLabel(rule.versionPolicy, isEn);
                const isMultiSource = (rule.sources?.length ?? 1) > 1;
                const uniqueSourcePlatforms = isMultiSource
                  ? [...new Set(rule.sources!.map((s) => s.platform))]
                  : [rule.sourcePlatform];
                return (
                  <div
                    key={rule.id}
                    className="px-4 py-3.5 sm:px-5 flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 hover:bg-slate-50 dark:hover:bg-zinc-800/50"
                  >
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-sm font-medium text-slate-900 dark:text-zinc-100 truncate">
                          {rule.name}
                        </span>
                        {isMultiSource ? (
                          <>
                            <span className="inline-flex items-center gap-1 flex-wrap">
                              {uniqueSourcePlatforms.map((platform) => (
                                <PlatformBadge key={platform} platform={platform} />
                              ))}
                            </span>
                            <Pill tone="info" mono>
                              {rule.sources!.length}→1
                            </Pill>
                          </>
                        ) : (
                          <PlatformBadge platform={rule.sourcePlatform} />
                        )}
                        <span className="inline-flex items-center gap-1.5 shrink-0">
                          {rule.syncMode === 'BIDIRECTIONAL' ? (
                            <ArrowLeftRight
                              className="size-3.5 text-blue-600 dark:text-blue-400 shrink-0"
                              aria-hidden="true"
                            />
                          ) : (
                            <ArrowRight
                              className="size-3.5 text-slate-400 dark:text-zinc-500 shrink-0"
                              aria-hidden="true"
                            />
                          )}
                          <PlatformBadge platform={rule.targetPlatform} />
                        </span>
                        <SyncModeBadge mode={rule.syncMode} />
                        {!rule.enabled && (
                          <StatusDot
                            tone="neutral"
                            label={t('dashboard.paused')}
                            className="text-xs text-slate-400 dark:text-zinc-500"
                          />
                        )}
                      </div>
                      <div className="flex items-center gap-x-3 gap-y-0.5 flex-wrap text-xs text-slate-500 dark:text-zinc-400">
                        <span>{t('dashboard.policy', { policyLabel })}</span>
                        {(rule.sourceTrackCount != null || rule.targetTrackCount != null) && (
                          <span className="font-mono text-slate-700 dark:text-zinc-200">
                            {t('dashboard.srcDst', { ruleSourceTrackCount: rule.sourceTrackCount ?? '-', ruleTargetTrackCount: rule.targetTrackCount ?? '-' })}
                          </span>
                        )}
                        <span className="font-mono">
                          {t('dashboard.everyM', { rulePollIntervalMinutes: rule.pollIntervalMinutes })}
                        </span>
                        {rule.lastRunAt && (
                          <span className="font-mono">
                            {t('dashboard.last')}
                            {new Date(rule.lastRunAt).toLocaleString(locale)}
                          </span>
                        )}
                      </div>
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {isBusy ? (
                        <Button
                          variant="danger-soft"
                          size="sm"
                          onClick={() => onCancelSyncRule(rule.id)}
                        >
                          <Square className="size-3 fill-current" aria-hidden="true" />
                          {t('dashboard.stop')}
                        </Button>
                      ) : (
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() => onSyncRule(rule.id)}
                        >
                          <Play className="size-3.5" aria-hidden="true" />
                          {t('common.syncNow')}
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        {/* Live SSE Terminal */}
        <div className="rounded-xl bg-slate-900 dark:bg-zinc-950 border border-slate-800 dark:border-zinc-800 text-slate-200 overflow-hidden flex flex-col min-h-[280px] lg:min-h-[340px] shadow-xs">
          <div className="bg-slate-950/60 dark:bg-zinc-900/80 border-b border-slate-800 dark:border-zinc-800 px-4 py-3 flex items-center justify-between gap-2 shrink-0">
            <div className="flex items-center gap-2 min-w-0">
              <Terminal className="size-4 text-slate-400 shrink-0" aria-hidden="true" />
              <h2 className="text-[13px] font-medium text-slate-100 truncate">
                {t('dashboard.liveSyncStream')}
              </h2>
              <span className="text-[11px] font-mono text-slate-400 shrink-0">SSE</span>
            </div>
            <div className="flex items-center gap-3 shrink-0">
              {events.length > 0 && (
                <button
                  type="button"
                  onClick={onClearEvents}
                  className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-100 cursor-pointer"
                  title={t('dashboard.clearLogs')}
                >
                  <Trash2 className="size-3" />
                  {t('common.clear')}
                </button>
              )}
              <StatusDot
                tone="success"
                pulse
                label={
                  <span className="text-[11.5px] text-slate-400">
                    {t('dashboard.listening')}
                  </span>
                }
              />
            </div>
          </div>

          <div
            ref={terminalRef}
            className="flex-1 min-h-56 max-h-80 overflow-y-auto px-4 py-3 space-y-2 text-xs font-mono"
          >
            {events.length === 0 ? (
              <div className="text-slate-400 leading-relaxed">
                {t('common.waitingForSyncEvents')}
              </div>
            ) : (
              events.map((ev, idx) => (
                <div key={`${ev.timestamp}-${idx}`} className="leading-relaxed break-words">
                  <span className="text-slate-500">
                    [{new Date(ev.timestamp).toLocaleTimeString(locale)}]
                  </span>{' '}
                  {ev.processed !== undefined && ev.total !== undefined && (
                    <span className="text-blue-400">
                      ({ev.processed}/{ev.total}){' '}
                    </span>
                  )}
                  <span
                    className={
                      ev.type === 'sync_error'
                        ? 'text-rose-400'
                        : ev.type === 'sync_finished'
                          ? 'text-emerald-400'
                          : 'text-slate-200'
                    }
                  >
                    {localizeEventMessage(ev.message, isEn)}
                  </span>
                </div>
              ))
            )}
          </div>
        </div>
      </div>

      {/* Bottom Row: Recent Runs & Account Health */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-start">
        <Card className="overflow-hidden">
          <CardHeader
            title={t('dashboard.recentSyncRuns')}
            description={t('dashboard.showingResultsFromThe')}
            action={
              <Button variant="ghost" size="sm" onClick={() => onNavigate('history')}>
                {t('dashboard.viewAll')}
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Button>
            }
          />
          {runs.length === 0 ? (
            <div className="px-5 py-10 text-center text-xs text-slate-500 dark:text-zinc-400">
              {t('dashboard.noSyncHistoryYet')}
            </div>
          ) : (
            <div className="divide-y divide-slate-200 dark:divide-zinc-800 max-h-96 overflow-y-auto">
              {runs.slice(0, 10).map((run) => {
                const rule = ruleMap.get(run.ruleId);
                const runDate = new Date(run.startedAt);
                const isToday = runDate.toDateString() === new Date().toDateString();
                const timeLabel = isToday
                  ? runDate.toLocaleTimeString(locale, {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                      hour12: false,
                    })
                  : `${String(runDate.getMonth() + 1).padStart(2, '0')}-${String(
                      runDate.getDate(),
                    ).padStart(2, '0')} ${runDate.toLocaleTimeString(locale, {
                      hour: '2-digit',
                      minute: '2-digit',
                      hour12: false,
                    })}`;

                const removedCount = run.removedCount ?? 0;
                const detailParts: string[] = [];
                if (removedCount > 0 && run.addedCount > 0) {
                  detailParts.push(t('dashboard.removed', { removedCount }));
                }
                if (run.degradedCount > 0) {
                  detailParts.push(t('dashboard.degraded', { runDegradedCount: run.degradedCount }));
                }
                if (run.reviewCount > 0) {
                  detailParts.push(t('dashboard.review', { runReviewCount: run.reviewCount }));
                }
                if (run.notFoundCount > 0) {
                  detailParts.push(
                    t('dashboard.notFound', { runNotFoundCount: run.notFoundCount }),
                  );
                }

                return (
                  <div
                    key={run.id}
                    className="px-4 py-3.5 sm:px-5 hover:bg-slate-50/80 dark:hover:bg-zinc-800/40 transition-colors"
                  >
                    {/* Top row: Rule Name + Status on left, Diff Badge + Timestamp on right */}
                    <div className="flex items-center justify-between gap-3">
                      <div className="min-w-0 flex items-center gap-2">
                        <span className="text-[13px] font-medium text-slate-900 dark:text-zinc-100 truncate">
                          {run.ruleName ?? run.ruleId}
                        </span>
                        <RunStatusBadge status={run.status} className="shrink-0" />
                      </div>

                      <div className="shrink-0 flex items-center gap-2">
                        {run.addedCount > 0 ? (
                          <Pill tone="success" mono>
                            {t('dashboard.label', { runAddedCount: run.addedCount })}
                          </Pill>
                        ) : removedCount > 0 ? (
                          <Pill tone="warning" mono>
                            {t('dashboard.label2', { removedCount })}
                          </Pill>
                        ) : (
                          <span className="text-[11.5px] font-mono text-slate-400 dark:text-zinc-500">
                            {t('dashboard.noChanges')}
                          </span>
                        )}
                        <span className="text-xs font-mono tabular-nums text-slate-400 dark:text-zinc-500">
                          {timeLabel}
                        </span>
                      </div>
                    </div>

                    {/* Second row: Platform flow + only non-zero secondary counters */}
                    <div className="mt-2 flex items-center justify-between gap-2 flex-wrap">
                      {rule ? (
                        (() => {
                          const isMultiSource = (rule.sources?.length ?? 1) > 1;
                          const uniqueSourcePlatforms = isMultiSource
                            ? [...new Set(rule.sources!.map((s) => s.platform))]
                            : [rule.sourcePlatform];
                          return (
                            <div className="flex items-center gap-1.5 flex-wrap">
                              {isMultiSource ? (
                                <>
                                  <span className="inline-flex items-center gap-1 flex-wrap">
                                    {uniqueSourcePlatforms.map((platform) => (
                                      <PlatformBadge key={platform} platform={platform} />
                                    ))}
                                  </span>
                                  <Pill tone="info" mono>
                                    {rule.sources!.length}→1
                                  </Pill>
                                </>
                              ) : (
                                <PlatformBadge platform={rule.sourcePlatform} />
                              )}
                              <span className="inline-flex items-center gap-1.5 shrink-0">
                                {rule.syncMode === 'BIDIRECTIONAL' ? (
                                  <ArrowLeftRight className="size-3 text-blue-600 dark:text-blue-400 shrink-0" />
                                ) : (
                                  <ArrowRight className="size-3 text-slate-400 dark:text-zinc-500 shrink-0" />
                                )}
                                <PlatformBadge platform={rule.targetPlatform} />
                              </span>
                            </div>
                          );
                        })()
                      ) : (
                        <span />
                      )}

                      {detailParts.length > 0 && (
                        <div className="text-[11.5px] text-slate-500 dark:text-zinc-400 font-mono">
                          {detailParts.join(' · ')}
                        </div>
                      )}
                    </div>

                    {/* Full-width notice callout when errorMessage exists */}
                    {run.errorMessage && (
                      <div
                        className={`mt-2.5 rounded-lg px-3 py-2 text-xs leading-relaxed break-words border ${
                          run.status === 'PARTIAL'
                            ? 'bg-amber-50/80 dark:bg-amber-950/30 border-amber-200/80 dark:border-amber-900/50 text-amber-800 dark:text-amber-300'
                            : 'bg-rose-50/80 dark:bg-rose-950/30 border-rose-200/80 dark:border-rose-900/50 text-rose-700 dark:text-rose-300'
                        }`}
                      >
                        {localizeRunError(run.errorMessage, isEn)}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        <Card className="overflow-hidden">
          <CardHeader
            title={t('dashboard.accountHealth')}
            description={t('dashboard.authorizationValidityAndConnectivity')}
            action={
              <Button variant="ghost" size="sm" onClick={() => onNavigate('accounts')}>
                {t('dashboard.manage')}
                <ArrowRight className="size-3.5" aria-hidden="true" />
              </Button>
            }
          />
          {accounts.length === 0 ? (
            <div className="px-5 py-10 text-center text-xs text-slate-500 dark:text-zinc-400">
              {t('dashboard.noPlatformAccountsConnected')}
            </div>
          ) : (
            <div className="overflow-x-auto max-h-96 overflow-y-auto">
              <table className="w-full border-collapse text-left">
                <thead>
                  <tr className="bg-slate-50 dark:bg-zinc-950/60 border-b border-slate-200 dark:border-zinc-800">
                    <th className="px-4 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                      {t('dashboard.account')}
                    </th>
                    <th className="px-4 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 whitespace-nowrap">
                      {t('dashboard.platform')}
                    </th>
                    <th className="px-4 py-2.5 text-xs font-medium text-slate-500 dark:text-zinc-400 text-right whitespace-nowrap">
                      {t('common.status')}
                    </th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 dark:divide-zinc-800">
                  {accounts.map((acc) => (
                    <tr
                      key={acc.id}
                      className="hover:bg-slate-50 dark:hover:bg-zinc-800/50"
                    >
                      <td className="px-4 py-3 align-top">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="text-[13px] font-medium text-slate-900 dark:text-zinc-100">
                            {acc.displayName}
                          </span>
                          {acc.storefront && (
                            <Pill mono className="uppercase">
                              {acc.storefront}
                            </Pill>
                          )}
                        </div>
                        {acc.healthMessage && (
                          <div className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5 break-words">
                            {localizeHealthMessage(acc.healthMessage, isEn)}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 align-top whitespace-nowrap">
                        <PlatformBadge platform={acc.platform} />
                      </td>
                      <td className="px-4 py-3 align-top text-right whitespace-nowrap">
                        <HealthBadge status={acc.healthStatus} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}
