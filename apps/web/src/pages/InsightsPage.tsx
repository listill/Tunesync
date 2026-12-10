import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  BarChart3,
  CheckCircle2,
  Clock,
  Disc3,
  Headphones,
  Layers,
  Mic2,
  PieChart,
  RefreshCw,
  ShieldAlert,
  TrendingUp,
} from 'lucide-react';
import type {
  InsightsOverviewDto,
  InsightsRange,
  PlatformAccountDto,
  TrackVersionType,
} from '@tunesync/shared';
import { api } from '../api';
import { useI18n, type TranslationKey } from '../lib/i18n';
import { getPlatformLabel } from '../components/Badges';
import { EChartBox, useIsDarkTheme, type TelemetryChartOption } from '../components/EChartBox';
import { PlatformLogo } from '../components/PlatformLogos';
import { ScrobbleInsightsPanel } from '../components/ScrobbleInsightsPanel';
import {
  AlertBanner,
  Button,
  Card,
  CardBody,
  CardHeader,
  EmptyState,
  PageHeader,
  Pill,
  SegmentedControl,
  StatCard,
  cn,
} from '../components/ui';

interface InsightsPageProps {
  accounts: PlatformAccountDto[];
  onNotify: (msg: string, isError?: boolean) => void;
}

interface VersionVisualMeta {
  key: TranslationKey;
  shortKey: TranslationKey;
  stroke: string;
  dotClass: string;
  badgeClass: string;
}

const VERSION_VISUALS: Record<TrackVersionType, VersionVisualMeta> = {
  STUDIO: {
    key: 'insights.version.STUDIO',
    shortKey: 'badges.version.STUDIO',
    stroke: '#2563eb',
    dotClass: 'bg-blue-600 dark:bg-blue-500',
    badgeClass: 'bg-blue-50 text-blue-700 dark:bg-blue-950/50 dark:text-blue-300',
  },
  LIVE: {
    key: 'insights.version.LIVE',
    shortKey: 'badges.version.LIVE',
    stroke: '#f59e0b',
    dotClass: 'bg-amber-500',
    badgeClass: 'bg-amber-50 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300',
  },
  ACOUSTIC: {
    key: 'insights.version.ACOUSTIC',
    shortKey: 'badges.version.ACOUSTIC',
    stroke: '#14b8a6',
    dotClass: 'bg-teal-500',
    badgeClass: 'bg-teal-50 text-teal-700 dark:bg-teal-950/50 dark:text-teal-300',
  },
  REMIX: {
    key: 'insights.version.REMIX',
    shortKey: 'badges.version.REMIX',
    stroke: '#0ea5e9',
    dotClass: 'bg-sky-500',
    badgeClass: 'bg-sky-50 text-sky-700 dark:bg-sky-950/50 dark:text-sky-300',
  },
  INSTRUMENTAL: {
    key: 'insights.version.INSTRUMENTAL',
    shortKey: 'badges.version.INSTRUMENTAL',
    stroke: '#10b981',
    dotClass: 'bg-emerald-500',
    badgeClass: 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300',
  },
  UNKNOWN: {
    key: 'insights.version.UNKNOWN',
    shortKey: 'badges.version.UNKNOWN',
    stroke: '#94a3b8',
    dotClass: 'bg-slate-400 dark:bg-zinc-500',
    badgeClass: 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-300',
  },
};

function formatDurationHuman(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0s';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    return `${totalSec >= 10 ? Math.round(totalSec) : totalSec.toFixed(1)}s`;
  }
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  if (mins < 60) {
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hours}h ${remMins}m` : `${hours}h`;
}

function formatShortDate(isoDate: string): string {
  const parts = isoDate.split('-');
  if (parts.length === 3) {
    return `${parts[1]}-${parts[2]}`;
  }
  return isoDate;
}

function InsightsSkeleton() {
  return (
    <div className="space-y-6 animate-pulse">
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        {Array.from({ length: 4 }).map((_, idx) => (
          <div
            key={idx}
            className="h-28 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 p-5 space-y-3"
          >
            <div className="h-3 w-24 rounded bg-slate-200 dark:bg-zinc-800" />
            <div className="h-7 w-28 rounded bg-slate-200 dark:bg-zinc-800" />
            <div className="h-3 w-40 rounded bg-slate-100 dark:bg-zinc-800/70" />
          </div>
        ))}
      </div>
      <div className="h-56 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800" />
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        <div className="h-72 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800" />
        <div className="h-72 rounded-xl bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800" />
      </div>
    </div>
  );
}

export function InsightsPage({ accounts, onNotify }: InsightsPageProps) {
  const { t, locale, isEn } = useI18n();
  const isDark = useIsDarkTheme();
  const [insightsTab, setInsightsTab] = useState<'library' | 'scrobble'>(() => {
    try {
      const saved = window.localStorage.getItem('tunesync:insights-tab');
      if (saved === 'library' || saved === 'scrobble') return saved;
    } catch {
      // ignore storage errors
    }
    return 'library';
  });
  const handleInsightsTabChange = (next: 'library' | 'scrobble') => {
    setInsightsTab(next);
    try {
      window.localStorage.setItem('tunesync:insights-tab', next);
    } catch {
      // ignore storage errors
    }
  };
  const [range, setRange] = useState<InsightsRange>('30d');
  const [trendMetric, setTrendMetric] = useState<'all' | 'added' | 'runs'>('all');
  const [data, setData] = useState<InsightsOverviewDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [hoveredVersion, setHoveredVersion] = useState<TrackVersionType | null>(null);

  const loadInsights = useCallback(
    async (targetRange: InsightsRange, isManualRefresh = false) => {
      if (isManualRefresh) {
        setRefreshing(true);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await api.getInsightsOverview(targetRange);
        setData(res);
        if (isManualRefresh) {
          onNotify(t('insights.libraryInsightsRefreshed'));
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        if (isManualRefresh) {
          onNotify(
            t('insights.failedToRefreshInsights', { message }),
            true,
          );
        }
      } finally {
        setLoading(false);
        setRefreshing(false);
      }
    },
    [onNotify, t],
  );

  useEffect(() => {
    void loadInsights(range, false);
  }, [range, loadInsights]);

  const rangeOptions = useMemo<Array<{ value: InsightsRange; label: string }>>(
    () => [
      { value: '7d', label: t('insights.n7Days') },
      { value: '30d', label: t('insights.n30Days') },
      { value: 'all', label: t('insights.allTime') },
    ],
    [t],
  );

  const rangeSubtitle = useMemo(() => {
    if (range === '7d') return t('insights.last7Days');
    if (range === '30d') return t('insights.last30Days');
    return t('insights.allTime2');
  }, [range, t]);

  const isEmptyLibrary = Boolean(
    data &&
      data.summary.totalCachedTracks === 0 &&
      data.summary.totalMappings === 0 &&
      data.summary.totalRunsInRange === 0 &&
      data.platformCoverage.length === 0,
  );

  const maxArtistTracks = useMemo(() => {
    if (!data || data.topArtists.length === 0) return 1;
    return Math.max(1, ...data.topArtists.map((a) => a.trackCount));
  }, [data]);

  const totalCopyrightGaps = useMemo(() => {
    if (!data) return 0;
    return data.copyrightGaps.reduce((sum, g) => sum + g.totalGap, 0);
  }, [data]);

  // Donut geometry for Version Distribution
  const donutGeometry = useMemo(() => {
    const radius = 64;
    const circumference = 2 * Math.PI * radius;
    const items = data?.versionDistribution ?? [];
    const total = items.reduce((acc, item) => acc + item.count, 0);
    let offset = 0;

    const segments = items
      .filter((item) => item.count > 0)
      .map((item) => {
        const fraction = total > 0 ? item.count / total : 0;
        const dashLength = fraction * circumference;
        const segment = {
          ...item,
          dashLength,
          dashOffset: -offset,
          visual: VERSION_VISUALS[item.versionType],
        };
        offset += dashLength;
        return segment;
      });

    return { radius, circumference, total, segments };
  }, [data]);

  const activeDonutItem = useMemo(() => {
    if (!hoveredVersion || !data) return null;
    return data.versionDistribution.find((item) => item.versionType === hoveredVersion) ?? null;
  }, [hoveredVersion, data]);

  // Activity Trend summary metrics & ECharts option
  const trendSummary = useMemo(() => {
    const points = data?.activityTrend ?? [];
    const totalAdded = points.reduce((sum, p) => sum + p.addedTracks, 0);
    const totalRuns = points.reduce((sum, p) => sum + p.runs, 0);
    const totalSuccess = points.reduce((sum, p) => sum + p.successRuns, 0);
    const totalFailed = points.reduce((sum, p) => sum + p.failedRuns, 0);

    let peakPoint = points[0] ?? null;
    for (const pt of points) {
      if (peakPoint && pt.addedTracks > peakPoint.addedTracks) {
        peakPoint = pt;
      }
    }

    return {
      points,
      totalAdded,
      totalRuns,
      totalSuccess,
      totalFailed,
      peakPoint,
    };
  }, [data]);

  const trendChartOption = useMemo<TelemetryChartOption>(() => {
    const points = trendSummary.points;
    const dates = points.map((p) => formatShortDate(p.date));
    const addedData = points.map((p) => p.addedTracks);
    const runsData = points.map((p) => p.runs);

    const gridLineColor = isDark ? 'rgba(63, 63, 70, 0.55)' : '#eef2f6';
    const axisLabelColor = isDark ? '#71717a' : '#94a3b8';
    const pointFill = isDark ? '#18181b' : '#ffffff';
    const tooltipBg = isDark ? 'rgba(24, 24, 27, 0.96)' : 'rgba(255, 255, 255, 0.98)';
    const tooltipBorder = isDark ? '#27272a' : '#e2e8f0';
    const tooltipText = isDark ? '#f4f4f5' : '#0f172a';
    const axisPointerColor = isDark ? 'rgba(148, 163, 184, 0.25)' : 'rgba(148, 163, 184, 0.35)';

    const showAdded = trendMetric === 'all' || trendMetric === 'added';
    const showRuns = trendMetric === 'all' || trendMetric === 'runs';
    const dualAxis = trendMetric === 'all';

    const showEverySymbol = points.length <= 16;

    const series: TelemetryChartOption['series'] = [];
    if (showAdded) {
      series.push({
        name: t('insights.addedTracks'),
        type: 'line',
        yAxisIndex: 0,
        data: addedData,
        smooth: 0.25,
        showSymbol: showEverySymbol,
        symbol: 'circle',
        symbolSize: 6,
        itemStyle: {
          color: pointFill,
          borderColor: '#2563eb',
          borderWidth: 2,
        },
        emphasis: {
          scale: 1.3,
          itemStyle: {
            color: '#2563eb',
            borderColor: pointFill,
            borderWidth: 2,
          },
        },
        lineStyle: {
          color: '#2563eb',
          width: 2,
        },
        areaStyle: {
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: isDark ? 'rgba(59, 130, 246, 0.24)' : 'rgba(37, 99, 235, 0.16)' },
              { offset: 1, color: isDark ? 'rgba(59, 130, 246, 0.01)' : 'rgba(37, 99, 235, 0.01)' },
            ],
          },
        },
      });
    }

    if (showRuns) {
      series.push({
        name: t('insights.syncRuns'),
        type: 'line',
        yAxisIndex: dualAxis ? 1 : 0,
        data: runsData,
        smooth: 0.25,
        showSymbol: showEverySymbol,
        symbol: 'circle',
        symbolSize: dualAxis ? 5 : 6,
        itemStyle: {
          color: pointFill,
          borderColor: '#10b981',
          borderWidth: 2,
        },
        emphasis: {
          scale: 1.3,
          itemStyle: {
            color: '#10b981',
            borderColor: pointFill,
            borderWidth: 2,
          },
        },
        lineStyle: {
          color: '#10b981',
          width: 1.8,
          type: dualAxis ? 'dashed' : 'solid',
        },
        areaStyle: dualAxis
          ? undefined
          : {
              color: {
                type: 'linear',
                x: 0,
                y: 0,
                x2: 0,
                y2: 1,
                colorStops: [
                  {
                    offset: 0,
                    color: isDark ? 'rgba(16, 185, 129, 0.22)' : 'rgba(16, 185, 129, 0.14)',
                  },
                  {
                    offset: 1,
                    color: isDark ? 'rgba(16, 185, 129, 0.01)' : 'rgba(16, 185, 129, 0.01)',
                  },
                ],
              },
            },
      });
    }

    const addedLabel = t('insights.addedTracks');
    const runsLabel = t('insights.syncRuns');
    const failLabel = t('insights.fail');
    const avgLabel = t('insights.avg2');

    return {
      animationDuration: 360,
      grid: {
        top: 14,
        left: 8,
        right: dualAxis ? 8 : 12,
        bottom: 4,
        containLabel: true,
      },
      tooltip: {
        trigger: 'axis',
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        borderWidth: 1,
        padding: [10, 12],
        textStyle: {
          color: tooltipText,
          fontSize: 12,
        },
        axisPointer: {
          type: 'line',
          lineStyle: {
            color: axisPointerColor,
            width: 1,
            type: 'dashed',
          },
        },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [params];
          const first = list[0] as { dataIndex?: number } | undefined;
          const idx = first?.dataIndex ?? -1;
          const pt = points[idx];
          if (!pt) return '';
          const mutedColor = isDark ? '#a1a1aa' : '#64748b';
          const lines = [
            `<div style="font-family:ui-monospace,SFMono-Regular,monospace;font-weight:600;margin-bottom:6px;">${pt.date}</div>`,
          ];
          if (showAdded) {
            lines.push(
              `<div style="display:flex;align-items:center;justify-content:space-between;gap:16px;font-size:12px;">` +
                `<span style="display:inline-flex;align-items:center;gap:6px;color:${mutedColor};">` +
                `<span style="display:inline-block;width:7px;height:7px;border-radius:9999px;background:#2563eb;"></span>${addedLabel}</span>` +
                `<span style="font-family:ui-monospace,SFMono-Regular,monospace;font-weight:600;">+${pt.addedTracks.toLocaleString()}</span></div>`,
            );
          }
          if (showRuns) {
            const failNote =
              pt.failedRuns > 0
                ? ` <span style="color:#f43f5e;">(${failLabel} ${pt.failedRuns})</span>`
                : '';
            lines.push(
              `<div style="display:flex;align-items:center;justify-content:space-between;gap:16px;font-size:12px;margin-top:3px;">` +
                `<span style="display:inline-flex;align-items:center;gap:6px;color:${mutedColor};">` +
                `<span style="display:inline-block;width:7px;height:7px;border-radius:9999px;background:#10b981;"></span>${runsLabel}</span>` +
                `<span style="font-family:ui-monospace,SFMono-Regular,monospace;font-weight:600;">${pt.runs}${failNote}</span></div>`,
            );
          }
          if (pt.avgDurationMs > 0) {
            lines.push(
              `<div style="display:flex;align-items:center;justify-content:space-between;gap:16px;font-size:11.5px;margin-top:4px;padding-top:4px;border-top:1px solid ${tooltipBorder};color:${mutedColor};">` +
                `<span>${avgLabel}</span>` +
                `<span style="font-family:ui-monospace,SFMono-Regular,monospace;">${formatDurationHuman(pt.avgDurationMs)}</span></div>`,
            );
          }
          return lines.join('');
        },
      },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: dates,
        axisLine: {
          lineStyle: { color: gridLineColor },
        },
        axisTick: { show: false },
        axisLabel: {
          color: axisLabelColor,
          fontSize: 11,
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
          margin: 10,
        },
      },
      yAxis: dualAxis
        ? [
            {
              type: 'value',
              minInterval: 1,
              splitNumber: 4,
              axisLine: { show: false },
              axisTick: { show: false },
              splitLine: {
                lineStyle: { color: gridLineColor, type: 'dashed' },
              },
              axisLabel: {
                color: axisLabelColor,
                fontSize: 11,
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              },
            },
            {
              type: 'value',
              minInterval: 1,
              splitNumber: 4,
              axisLine: { show: false },
              axisTick: { show: false },
              splitLine: { show: false },
              axisLabel: {
                color: axisLabelColor,
                fontSize: 11,
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              },
            },
          ]
        : [
            {
              type: 'value',
              minInterval: 1,
              splitNumber: 4,
              axisLine: { show: false },
              axisTick: { show: false },
              splitLine: {
                lineStyle: { color: gridLineColor, type: 'dashed' },
              },
              axisLabel: {
                color: axisLabelColor,
                fontSize: 11,
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              },
            },
          ],
      series,
    };
  }, [trendSummary.points, trendMetric, isDark, t]);

  // Copyright Gaps horizontal stacked bar ECharts option
  const gapsChartOption = useMemo<TelemetryChartOption>(() => {
    const gaps = [...(data?.copyrightGaps ?? [])].reverse();
    const labels = gaps.map((g) => getPlatformLabel(g.platform, isEn));
    const gridLineColor = isDark ? 'rgba(63, 63, 70, 0.55)' : '#eef2f6';
    const axisLabelColor = isDark ? '#a1a1aa' : '#475569';
    const mutedLabelColor = isDark ? '#71717a' : '#94a3b8';
    const tooltipBg = isDark ? 'rgba(24, 24, 27, 0.96)' : 'rgba(255, 255, 255, 0.98)';
    const tooltipBorder = isDark ? '#27272a' : '#e2e8f0';
    const tooltipText = isDark ? '#f4f4f5' : '#0f172a';

    const notFoundLabel = t('common.notFound');
    const deadLabel = t('insights.dead2');
    const degradedLabel = t('common.degraded');

    return {
      animationDuration: 360,
      grid: {
        top: 6,
        left: 8,
        right: 40,
        bottom: 4,
        containLabel: true,
      },
      tooltip: {
        trigger: 'axis',
        axisPointer: {
          type: 'shadow',
          shadowStyle: {
            color: isDark ? 'rgba(255,255,255,0.03)' : 'rgba(15,23,42,0.03)',
          },
        },
        backgroundColor: tooltipBg,
        borderColor: tooltipBorder,
        borderWidth: 1,
        padding: [10, 12],
        textStyle: {
          color: tooltipText,
          fontSize: 12,
        },
        formatter: (params: unknown) => {
          const list = Array.isArray(params) ? params : [params];
          const first = list[0] as { dataIndex?: number } | undefined;
          const idx = first?.dataIndex ?? -1;
          const gap = gaps[idx];
          if (!gap) return '';
          const muted = isDark ? '#a1a1aa' : '#64748b';
          const platformName = getPlatformLabel(gap.platform, isEn);
          return [
            `<div style="font-weight:600;margin-bottom:6px;">${platformName}</div>`,
            `<div style="display:flex;align-items:center;justify-content:space-between;gap:18px;font-size:12px;">` +
              `<span style="display:inline-flex;align-items:center;gap:6px;color:${muted};"><span style="width:7px;height:7px;border-radius:9999px;background:#f43f5e;display:inline-block;"></span>${notFoundLabel}</span>` +
              `<span style="font-family:ui-monospace,SFMono-Regular,monospace;font-weight:600;">${gap.notFoundCount}</span></div>`,
            `<div style="display:flex;align-items:center;justify-content:space-between;gap:18px;font-size:12px;margin-top:3px;">` +
              `<span style="display:inline-flex;align-items:center;gap:6px;color:${muted};"><span style="width:7px;height:7px;border-radius:9999px;background:#f59e0b;display:inline-block;"></span>${deadLabel}</span>` +
              `<span style="font-family:ui-monospace,SFMono-Regular,monospace;font-weight:600;">${gap.openDeadCount}</span></div>`,
            `<div style="display:flex;align-items:center;justify-content:space-between;gap:18px;font-size:12px;margin-top:3px;">` +
              `<span style="display:inline-flex;align-items:center;gap:6px;color:${muted};"><span style="width:7px;height:7px;border-radius:9999px;background:#2563eb;display:inline-block;"></span>${degradedLabel}</span>` +
              `<span style="font-family:ui-monospace,SFMono-Regular,monospace;font-weight:600;">${gap.degradedCount}</span></div>`,
          ].join('');
        },
      },
      xAxis: {
        type: 'value',
        minInterval: 1,
        axisLine: { show: false },
        axisTick: { show: false },
        splitLine: {
          lineStyle: { color: gridLineColor, type: 'dashed' },
        },
        axisLabel: {
          color: mutedLabelColor,
          fontSize: 11,
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        },
      },
      yAxis: {
        type: 'category',
        data: labels,
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: {
          color: axisLabelColor,
          fontSize: 12,
          fontWeight: 500,
          margin: 12,
        },
      },
      series: [
        {
          name: notFoundLabel,
          type: 'bar',
          stack: 'gaps',
          barWidth: 10,
          data: gaps.map((g) => {
            const isLast = g.openDeadCount === 0 && g.degradedCount === 0;
            return {
              value: g.notFoundCount,
              itemStyle: {
                color: '#f43f5e',
                borderRadius: isLast ? [5, 5, 5, 5] : [5, 0, 0, 5],
              },
            };
          }),
        },
        {
          name: deadLabel,
          type: 'bar',
          stack: 'gaps',
          barWidth: 10,
          data: gaps.map((g) => {
            const isFirst = g.notFoundCount === 0;
            const isLast = g.degradedCount === 0;
            return {
              value: g.openDeadCount,
              itemStyle: {
                color: '#f59e0b',
                borderRadius: [
                  isFirst ? 5 : 0,
                  isLast ? 5 : 0,
                  isLast ? 5 : 0,
                  isFirst ? 5 : 0,
                ],
              },
            };
          }),
        },
        {
          name: degradedLabel,
          type: 'bar',
          stack: 'gaps',
          barWidth: 10,
          data: gaps.map((g) => {
            const isFirst = g.notFoundCount === 0 && g.openDeadCount === 0;
            return {
              value: g.degradedCount,
              itemStyle: {
                color: '#2563eb',
                borderRadius: isFirst ? [5, 5, 5, 5] : [0, 5, 5, 0],
              },
              label: {
                show: true,
                position: 'right',
                distance: 8,
                formatter: () => `${g.totalGap}`,
                color: mutedLabelColor,
                fontSize: 11,
                fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
              },
            };
          }),
        },
      ],
    };
  }, [data?.copyrightGaps, isDark, isEn, t]);

  const matchRateColorClass = useMemo(() => {
    if (!data || data.summary.totalMappings === 0) {
      return 'text-slate-900 dark:text-zinc-100';
    }
    if (data.summary.overallMatchRate >= 85) {
      return 'text-emerald-600 dark:text-emerald-400';
    }
    if (data.summary.overallMatchRate >= 65) {
      return 'text-blue-600 dark:text-blue-400';
    }
    return 'text-amber-600 dark:text-amber-400';
  }, [data]);

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('insights.libraryInsights')}
        description={t('insights.crossPlatformCatalogCoverage')}
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <SegmentedControl
              value={insightsTab}
              onChange={handleInsightsTabChange}
              options={[
                {
                  value: 'library',
                  label: (
                    <span className="inline-flex items-center gap-1.5">
                      <BarChart3 className="size-3.5" />
                      {t('insights.tabLibrary')}
                    </span>
                  ),
                },
                {
                  value: 'scrobble',
                  label: (
                    <span className="inline-flex items-center gap-1.5">
                      <Headphones className="size-3.5" />
                      {t('insights.tabScrobble')}
                    </span>
                  ),
                },
              ]}
            />
            {insightsTab === 'library' && (
              <>
                <SegmentedControl options={rangeOptions} value={range} onChange={setRange} />
                <Button
                  variant="secondary"
                  size="sm"
                  loading={refreshing}
                  onClick={() => void loadInsights(range, true)}
                >
                  {!refreshing && <RefreshCw className="size-3.5" aria-hidden="true" />}
                  {t('insights.refresh')}
                </Button>
              </>
            )}
          </div>
        }
      />

      {insightsTab === 'scrobble' ? (
        <ScrobbleInsightsPanel accounts={accounts} onNotify={onNotify} />
      ) : (
      <>
      {error && (
        <AlertBanner
          tone="error"
          title={t('insights.failedToLoadLibrary')}
          description={error}
          action={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void loadInsights(range, true)}
            >
              {t('common.retry')}
            </Button>
          }
        />
      )}

      {loading && !data ? (
        <InsightsSkeleton />
      ) : isEmptyLibrary ? (
        <EmptyState
          icon={<BarChart3 className="size-5" />}
          title={t('insights.noLibraryAnalyticsAvailable')}
          description={t('insights.connectYourMusicAccounts')}
          action={
            <Button
              variant="secondary"
              size="sm"
              loading={refreshing}
              onClick={() => void loadInsights(range, true)}
            >
              {!refreshing && <RefreshCw className="size-3.5" aria-hidden="true" />}
              {t('insights.refresh')}
            </Button>
          }
        />
      ) : data ? (
        <>
          {/* Top 4 KPI Summary Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
            <StatCard
              label={t('insights.cachedLibraryTracks')}
              value={data.summary.totalCachedTracks.toLocaleString()}
              meta={t('insights.activeAccountsRules', { summaryActiveAccounts: data.summary.activeAccounts, summaryTotalAccounts: data.summary.totalAccounts, summaryEnabledRules: data.summary.enabledRules, summaryTotalRules: data.summary.totalRules })}
              icon={<Disc3 className="size-4 text-blue-600 dark:text-blue-400" />}
            />

            <StatCard
              label={t('insights.overallMatchRate')}
              value={
                <span className={matchRateColorClass}>
                  {data.summary.overallMatchRate.toFixed(1)}%
                </span>
              }
              meta={t('insights.exactDegradedReview', { summarySyncedMappings: data.summary.syncedMappings, summaryDegradedMappings: data.summary.degradedMappings, summaryReviewMappings: data.summary.reviewMappings })}
              icon={<CheckCircle2 className="size-4 text-emerald-600 dark:text-emerald-400" />}
            />

            <StatCard
              label={t('insights.tracksAddedInRange')}
              value={`+${data.summary.totalAddedInRange.toLocaleString()}`}
              meta={t('insights.runsIn', { summaryTotalRunsInRange: data.summary.totalRunsInRange, rangeSubtitle })}
              icon={<TrendingUp className="size-4 text-sky-600 dark:text-sky-400" />}
            />

            <StatCard
              label={t('insights.avgSyncDuration')}
              value={formatDurationHuman(data.summary.avgRunDurationMs)}
              meta={
                <span
                  className={cn(
                    data.summary.openDeadTracks > 0
                      ? 'text-rose-600 dark:text-rose-400'
                      : 'text-emerald-600 dark:text-emerald-400',
                  )}
                >
                  {t('insights.openDeadTracks', { summaryOpenDeadTracks: data.summary.openDeadTracks })}
                </span>
              }
              icon={<Clock className="size-4 text-amber-600 dark:text-amber-400" />}
            />
          </div>

          {/* Full-width Card: Cross-Platform Sync Coverage */}
          <Card className="overflow-hidden">
            <CardHeader
              icon={<Layers className="size-4" />}
              title={t('insights.crossPlatformSyncCoverage')}
              description={t('insights.cachedCatalogSizeAnd')}
              action={
                <div className="hidden md:flex items-center gap-3 text-[11.5px] text-slate-500 dark:text-zinc-400">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-2 rounded-full bg-emerald-500" />
                    {t('common.synced')}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-2 rounded-full bg-amber-500" />
                    {t('common.degraded2')}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-2 rounded-full bg-sky-500" />
                    {t('insights.review')}
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-2 rounded-full bg-rose-500" />
                    {t('common.notFound')}
                  </span>
                </div>
              }
            />

            {data.platformCoverage.length === 0 ? (
              <CardBody>
                <p className="text-xs text-slate-500 dark:text-zinc-400 text-center py-6">
                  {t('insights.noPlatformCoverageData')}
                </p>
              </CardBody>
            ) : (
              <div>
                {/* Compact Desktop Table Column Headers */}
                <div className="hidden md:grid grid-cols-[190px_minmax(160px,1fr)_216px_72px] items-center gap-4 px-5 py-2 text-[11px] font-medium text-slate-400 dark:text-zinc-500 bg-slate-50/70 dark:bg-zinc-950/50 border-b border-slate-100 dark:border-zinc-800/80">
                  <span>{t('library.colPlatform')}</span>
                  <span>{t('insights.crossPlatformSyncCoverage')}</span>
                  <div className="grid grid-cols-4 gap-1 text-right">
                    <span className="truncate">{t('insights.synced')}</span>
                    <span className="truncate">{t('common.degraded')}</span>
                    <span className="truncate">{t('common.review')}</span>
                    <span className="truncate">{t('common.notFound')}</span>
                  </div>
                  <span className="text-right">%</span>
                </div>

                <div className="divide-y divide-slate-100 dark:divide-zinc-800/80">
                  {data.platformCoverage.map((row) => {
                    const effective =
                      row.synced + row.degraded + row.needsReview + row.notFound;
                    const syncedPct = effective > 0 ? (row.synced / effective) * 100 : 0;
                    const degradedPct = effective > 0 ? (row.degraded / effective) * 100 : 0;
                    const reviewPct = effective > 0 ? (row.needsReview / effective) * 100 : 0;
                    const notFoundPct = effective > 0 ? (row.notFound / effective) * 100 : 0;

                    return (
                      <div
                        key={row.platform}
                        className="px-5 py-2.5 hover:bg-slate-50/70 dark:hover:bg-zinc-800/30 transition-colors flex flex-col gap-2 md:grid md:grid-cols-[190px_minmax(160px,1fr)_216px_72px] md:items-center md:gap-4"
                      >
                        {/* Col 1: Platform + Cached/Dead Metadata */}
                        <div className="flex items-center justify-between md:justify-start gap-2.5 min-w-0">
                          <div className="flex items-center gap-2.5 min-w-0">
                            <PlatformLogo platform={row.platform} className="size-4 shrink-0" />
                            <div className="min-w-0">
                              <div className="text-[13px] font-medium text-slate-900 dark:text-zinc-100 truncate leading-tight">
                                {getPlatformLabel(row.platform, isEn)}
                              </div>
                              <div className="flex items-center gap-1.5 text-[11px] font-mono tabular-nums text-slate-400 dark:text-zinc-500 leading-tight mt-0.5">
                                <span>
                                  {t('insights.cached', {
                                    cachedTracksToLocaleString: row.cachedTracks.toLocaleString(),
                                  })}
                                </span>
                                {row.openDeadTracks > 0 && (
                                  <span className="text-rose-500 dark:text-rose-400">
                                    · {t('insights.dead', { rowOpenDeadTracks: row.openDeadTracks })}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          {/* Mobile match rate */}
                          <span
                            className={cn(
                              'md:hidden text-sm font-semibold font-mono tabular-nums shrink-0',
                              effective === 0
                                ? 'text-slate-400 dark:text-zinc-500'
                                : row.matchRate >= 85
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : row.matchRate >= 65
                                    ? 'text-blue-600 dark:text-blue-400'
                                    : 'text-amber-600 dark:text-amber-400',
                            )}
                          >
                            {effective > 0 ? `${row.matchRate.toFixed(1)}%` : '--'}
                          </span>
                        </div>

                        {/* Col 2: Compact Stacked Coverage Bar */}
                        <div className="min-w-0">
                          {effective > 0 ? (
                            <div
                              className="h-2 w-full rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden flex"
                              role="img"
                              aria-label={`${getPlatformLabel(row.platform, isEn)} ${row.matchRate.toFixed(1)}%`}
                            >
                              {syncedPct > 0 && (
                                <div
                                  className="h-full bg-emerald-500 transition-all duration-500"
                                  style={{ width: `${syncedPct}%` }}
                                  title={`${t('common.synced')}: ${row.synced} (${syncedPct.toFixed(1)}%)`}
                                />
                              )}
                              {degradedPct > 0 && (
                                <div
                                  className="h-full bg-amber-500 transition-all duration-500"
                                  style={{ width: `${degradedPct}%` }}
                                  title={`${t('common.degraded2')}: ${row.degraded} (${degradedPct.toFixed(1)}%)`}
                                />
                              )}
                              {reviewPct > 0 && (
                                <div
                                  className="h-full bg-sky-500 transition-all duration-500"
                                  style={{ width: `${reviewPct}%` }}
                                  title={`${t('insights.needsReview')}: ${row.needsReview} (${reviewPct.toFixed(1)}%)`}
                                />
                              )}
                              {notFoundPct > 0 && (
                                <div
                                  className="h-full bg-rose-500 transition-all duration-500"
                                  style={{ width: `${notFoundPct}%` }}
                                  title={`${t('common.notFound')}: ${row.notFound} (${notFoundPct.toFixed(1)}%)`}
                                />
                              )}
                            </div>
                          ) : (
                            <span className="text-xs text-slate-400 dark:text-zinc-500">
                              {t('insights.currentlyUsedAsA')}
                            </span>
                          )}
                        </div>

                        {/* Col 3: Compact 4-Column Tabular Counts */}
                        <div className="hidden md:grid grid-cols-4 gap-1 text-right text-xs font-mono tabular-nums">
                          {effective > 0 ? (
                            <>
                              <span
                                className={
                                  row.synced > 0
                                    ? 'text-slate-700 dark:text-zinc-200 font-medium'
                                    : 'text-slate-300 dark:text-zinc-700'
                                }
                              >
                                {row.synced}
                              </span>
                              <span
                                className={
                                  row.degraded > 0
                                    ? 'text-amber-600 dark:text-amber-400 font-medium'
                                    : 'text-slate-300 dark:text-zinc-700'
                                }
                              >
                                {row.degraded}
                              </span>
                              <span
                                className={
                                  row.needsReview > 0
                                    ? 'text-sky-600 dark:text-sky-400 font-medium'
                                    : 'text-slate-300 dark:text-zinc-700'
                                }
                              >
                                {row.needsReview}
                              </span>
                              <span
                                className={
                                  row.notFound > 0
                                    ? 'text-rose-600 dark:text-rose-400 font-medium'
                                    : 'text-slate-300 dark:text-zinc-700'
                                }
                              >
                                {row.notFound}
                              </span>
                            </>
                          ) : (
                            <span className="col-span-4 text-slate-300 dark:text-zinc-700">--</span>
                          )}
                        </div>

                        {/* Col 4: Match Rate (Desktop) */}
                        <div
                          className="hidden md:block text-right font-mono tabular-nums"
                          title={t('insights.mapped', { rowTotalMappings: row.totalMappings })}
                        >
                          <span
                            className={cn(
                              'text-[13.5px] font-semibold',
                              effective === 0
                                ? 'text-slate-400 dark:text-zinc-500'
                                : row.matchRate >= 85
                                  ? 'text-emerald-600 dark:text-emerald-400'
                                  : row.matchRate >= 65
                                    ? 'text-blue-600 dark:text-blue-400'
                                    : 'text-amber-600 dark:text-amber-400',
                            )}
                          >
                            {effective > 0 ? `${row.matchRate.toFixed(1)}%` : '--'}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </Card>

          {/* Middle Two-Column Grid: Top 10 Artists & Version Distribution */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6 items-stretch">
            {/* Top 10 Artists */}
            <Card className="flex flex-col overflow-hidden">
              <CardHeader
                icon={<Mic2 className="size-4" />}
                title={t('insights.top10Artists')}
                description={t('insights.rankedByDeduplicatedCached')}
              />
              <CardBody className="flex-1 flex flex-col justify-between">
                {data.topArtists.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-zinc-400 text-center py-10">
                    {t('insights.noArtistDataCached')}
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {data.topArtists.map((artist, idx) => {
                      const pct = Math.max(5, (artist.trackCount / maxArtistTracks) * 100);
                      const rankClass =
                        idx === 0
                          ? 'bg-blue-600 text-white dark:bg-blue-500'
                          : idx === 1
                            ? 'bg-blue-500/85 text-white dark:bg-blue-500/80'
                            : idx === 2
                              ? 'bg-sky-500 text-white'
                              : 'bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-300';

                      return (
                        <div key={`${artist.artist}-${idx}`} className="space-y-1">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span
                                className={cn(
                                  'size-5 rounded-md text-[11px] font-semibold font-mono grid place-items-center shrink-0',
                                  rankClass,
                                )}
                              >
                                {idx + 1}
                              </span>
                              <span
                                className="text-[13px] font-medium text-slate-900 dark:text-zinc-100 truncate"
                                title={artist.artist}
                              >
                                {artist.artist}
                              </span>
                            </div>

                            <div className="flex items-center gap-2 shrink-0">
                              <div className="flex items-center gap-1">
                                {artist.platforms.slice(0, 4).map((platform) => (
                                  <span
                                    key={platform}
                                    title={getPlatformLabel(platform, isEn)}
                                    className="inline-flex items-center justify-center size-5 rounded-full bg-slate-100 dark:bg-zinc-800 p-0.5"
                                  >
                                    <PlatformLogo platform={platform} className="size-3.5" />
                                  </span>
                                ))}
                                {artist.platforms.length > 4 && (
                                  <span className="text-[10.5px] font-mono text-slate-500 dark:text-zinc-400">
                                    +{artist.platforms.length - 4}
                                  </span>
                                )}
                              </div>
                              <span className="text-xs font-mono font-medium text-slate-700 dark:text-zinc-200 min-w-[3.2rem] text-right tabular-nums">
                                {t('insights.trk', { artistTrackCount: artist.trackCount })}
                              </span>
                            </div>
                          </div>

                          <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
                            <div
                              className="h-full rounded-full bg-gradient-to-r from-blue-600 to-sky-400 dark:from-blue-500 dark:to-sky-400 transition-all duration-500"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </CardBody>
            </Card>

            {/* Version Distribution (Studio vs Live) */}
            <Card className="flex flex-col overflow-hidden">
              <CardHeader
                icon={<PieChart className="size-4" />}
                title={t('insights.versionDistributionStudioVs')}
                description={t('insights.shareOfStudioLive')}
              />
              <CardBody className="flex-1 flex flex-col justify-between gap-5">
                {donutGeometry.total === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-zinc-400 text-center py-10">
                    {t('insights.noVersionClassificationData')}
                  </p>
                ) : (
                  <>
                    {/* Top Row: Donut + Primary Studio / Live Highlights */}
                    <div className="flex flex-col sm:flex-row items-center gap-6">
                      <div className="relative size-40 shrink-0">
                        <svg
                          viewBox="0 0 180 180"
                          className="size-full -rotate-90"
                          role="img"
                          aria-label={t('insights.trackVersionDistributionDonut')}
                        >
                          <circle
                            cx="90"
                            cy="90"
                            r={donutGeometry.radius}
                            fill="none"
                            strokeWidth="20"
                            className="stroke-slate-100 dark:stroke-zinc-800"
                          />
                          {donutGeometry.segments.map((seg) => {
                            const isHovered = hoveredVersion === seg.versionType;
                            const isDimmed = hoveredVersion !== null && !isHovered;
                            return (
                              <circle
                                key={seg.versionType}
                                cx="90"
                                cy="90"
                                r={donutGeometry.radius}
                                fill="none"
                                stroke={seg.visual.stroke}
                                strokeWidth={isHovered ? 24 : 20}
                                strokeDasharray={`${seg.dashLength} ${donutGeometry.circumference}`}
                                strokeDashoffset={seg.dashOffset}
                                strokeLinecap="butt"
                                className="transition-all duration-200 cursor-pointer"
                                style={{ opacity: isDimmed ? 0.35 : 1 }}
                                onMouseEnter={() => setHoveredVersion(seg.versionType)}
                                onMouseLeave={() => setHoveredVersion(null)}
                              />
                            );
                          })}
                        </svg>

                        {/* Donut Center Readout */}
                        <div className="absolute inset-0 flex flex-col items-center justify-center text-center pointer-events-none px-4">
                          {activeDonutItem ? (
                            <>
                              <span className="text-lg font-semibold font-mono text-slate-900 dark:text-zinc-100 tabular-nums">
                                {activeDonutItem.percentage.toFixed(1)}%
                              </span>
                              <span className="text-[11px] font-medium text-slate-600 dark:text-zinc-300 truncate max-w-full">
                                {t(VERSION_VISUALS[activeDonutItem.versionType].shortKey)}
                              </span>
                              <span className="text-[11px] font-mono text-slate-400 dark:text-zinc-500">
                                {activeDonutItem.count.toLocaleString()}
                              </span>
                            </>
                          ) : (
                            <>
                              <span className="text-xl font-semibold font-mono text-slate-900 dark:text-zinc-100 tabular-nums">
                                {donutGeometry.total.toLocaleString()}
                              </span>
                              <span className="text-[11px] text-slate-500 dark:text-zinc-400">
                                {t('insights.totalTracks')}
                              </span>
                            </>
                          )}
                        </div>
                      </div>

                      {/* Top 2 Dominant Version Callouts */}
                      <div className="flex-1 w-full grid grid-cols-2 gap-3">
                        {(['STUDIO', 'LIVE'] as TrackVersionType[]).map((vType) => {
                          const found = data.versionDistribution.find((d) => d.versionType === vType);
                          const visual = VERSION_VISUALS[vType];
                          const isHovered = hoveredVersion === vType;
                          return (
                            <button
                              key={vType}
                              type="button"
                              onMouseEnter={() => setHoveredVersion(vType)}
                              onMouseLeave={() => setHoveredVersion(null)}
                              className={cn(
                                'p-3.5 rounded-xl border text-left transition-colors cursor-pointer space-y-1.5',
                                isHovered
                                  ? 'border-slate-300 dark:border-zinc-600 bg-slate-100/80 dark:bg-zinc-800/80'
                                  : 'border-slate-200/80 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/50 hover:bg-slate-50 dark:hover:bg-zinc-800/40',
                              )}
                            >
                              <div className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-zinc-400">
                                <span className={cn('size-2 rounded-full shrink-0', visual.dotClass)} />
                                <span className="truncate font-medium">{t(visual.shortKey)}</span>
                              </div>
                              <div className="text-xl font-semibold font-mono tabular-nums text-slate-900 dark:text-zinc-100 leading-tight">
                                {(found?.percentage ?? 0).toFixed(1)}%
                              </div>
                              <div className="text-[11.5px] font-mono tabular-nums text-slate-400 dark:text-zinc-500">
                                {(found?.count ?? 0).toLocaleString()}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    </div>

                    {/* Bottom 2x3 Interactive Breakdown Grid with Proportion Bars */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-3 border-t border-slate-100 dark:border-zinc-800/80">
                      {data.versionDistribution.map((item) => {
                        const visual = VERSION_VISUALS[item.versionType];
                        const isHovered = hoveredVersion === item.versionType;
                        const barWidth = item.count > 0 ? Math.max(2, item.percentage) : 0;
                        return (
                          <button
                            key={item.versionType}
                            type="button"
                            onMouseEnter={() => setHoveredVersion(item.versionType)}
                            onMouseLeave={() => setHoveredVersion(null)}
                            onFocus={() => setHoveredVersion(item.versionType)}
                            onBlur={() => setHoveredVersion(null)}
                            className={cn(
                              'w-full px-3 py-2.5 rounded-xl border text-left transition-colors space-y-2 cursor-pointer',
                              isHovered
                                ? 'border-slate-300 dark:border-zinc-600 bg-slate-100/80 dark:bg-zinc-800/80'
                                : 'border-slate-200/70 dark:border-zinc-800/80 bg-white dark:bg-zinc-900/60 hover:bg-slate-50 dark:hover:bg-zinc-800/40',
                            )}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-1.5 min-w-0">
                                <span className={cn('size-2 rounded-full shrink-0', visual.dotClass)} />
                                <span className="text-xs font-medium text-slate-700 dark:text-zinc-200 truncate">
                                  {t(visual.key)}
                                </span>
                              </div>
                              <div className="flex items-baseline gap-1.5 shrink-0 font-mono tabular-nums">
                                <span className="text-xs font-semibold text-slate-900 dark:text-zinc-100">
                                  {item.count.toLocaleString()}
                                </span>
                                <span className="text-[11px] text-slate-400 dark:text-zinc-500">
                                  {item.percentage.toFixed(1)}%
                                </span>
                              </div>
                            </div>
                            <div className="h-1.5 w-full rounded-full bg-slate-100 dark:bg-zinc-800 overflow-hidden">
                              <div
                                className="h-full rounded-full transition-all duration-300"
                                style={{
                                  width: `${barWidth}%`,
                                  backgroundColor: visual.stroke,
                                }}
                              />
                            </div>
                          </button>
                        );
                      })}
                    </div>
                  </>
                )}
              </CardBody>
            </Card>
          </div>

          {/* Full-Width ECharts Telemetry Card: Sync Activity & Duration Trend */}
          <Card className="overflow-hidden">
            <div className="px-4 sm:px-5 py-3.5 border-b border-slate-100 dark:border-zinc-800/80 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="size-7 rounded-lg bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 grid place-items-center shrink-0">
                    <Activity className="size-4" />
                  </span>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                    {t('insights.syncActivityDurationTrend')}
                  </h2>
                </div>

                <div className="flex items-center gap-3.5 text-xs text-slate-500 dark:text-zinc-400">
                  {(trendMetric === 'all' || trendMetric === 'added') && (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2 rounded-full bg-blue-600" />
                      {t('insights.addedTracks')}
                    </span>
                  )}
                  {(trendMetric === 'all' || trendMetric === 'runs') && (
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2 rounded-full bg-emerald-500" />
                      {t('insights.syncRuns')}
                    </span>
                  )}
                </div>
              </div>

              <SegmentedControl
                value={trendMetric}
                onChange={(val) => setTrendMetric(val as 'all' | 'added' | 'runs')}
                options={[
                  { value: 'all', label: t('insights.metricAll') },
                  { value: 'added', label: t('insights.metricAdded') },
                  { value: 'runs', label: t('insights.metricRuns') },
                ]}
              />
            </div>

            <CardBody className="space-y-3 py-4">
              {trendSummary.points.length === 0 ? (
                <div className="py-10 text-center text-xs text-slate-500 dark:text-zinc-400">
                  {t('insights.noSyncRunsRecorded')}
                </div>
              ) : (
                <>
                  {/* Compact Inline Telemetry Metrics Strip */}
                  <div className="flex flex-wrap items-center gap-x-8 gap-y-2 pb-1">
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                        {t('insights.totalAddedLabel')}
                      </div>
                      <div className="text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-zinc-100 mt-0.5">
                        +{trendSummary.totalAdded.toLocaleString()}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                        {t('insights.totalRunsLabel')}
                      </div>
                      <div className="text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-zinc-100 mt-0.5">
                        {trendSummary.totalRuns.toLocaleString()}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                        {t('insights.avgDurationLabel')}
                      </div>
                      <div className="text-sm font-semibold font-mono tabular-nums text-slate-900 dark:text-zinc-100 mt-0.5">
                        {formatDurationHuman(data.summary.avgRunDurationMs)}
                      </div>
                    </div>
                    {trendSummary.peakPoint && trendSummary.peakPoint.addedTracks > 0 && (
                      <div>
                        <div className="text-[11px] text-slate-500 dark:text-zinc-400">
                          {t('insights.dailyPeakLabel')}
                        </div>
                        <div className="text-sm font-semibold font-mono tabular-nums text-blue-600 dark:text-blue-400 mt-0.5">
                          {formatShortDate(trendSummary.peakPoint.date)} (+
                          {trendSummary.peakPoint.addedTracks.toLocaleString()})
                        </div>
                      </div>
                    )}
                  </div>

                  {/* ECharts Area + Dashed Line Canvas */}
                  <EChartBox
                    option={trendChartOption}
                    height={210}
                    ariaLabel={t('insights.syncActivityTrendChart')}
                  />

                  {/* Compact Footer Telemetry Strip */}
                  <div className="pt-2.5 border-t border-slate-100 dark:border-zinc-800/80 flex flex-wrap items-center justify-between gap-2 text-[11.5px] font-mono text-slate-500 dark:text-zinc-400">
                    <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
                      <span>
                        {t('common.success')}{' '}
                        <span className="text-emerald-600 dark:text-emerald-400 font-medium">
                          {trendSummary.totalSuccess}
                        </span>{' '}
                        /{' '}
                        {t('common.failed')}{' '}
                        <span
                          className={
                            trendSummary.totalFailed > 0
                              ? 'text-rose-600 dark:text-rose-400 font-medium'
                              : undefined
                          }
                        >
                          {trendSummary.totalFailed}
                        </span>
                      </span>
                    </div>
                    <span className="text-slate-400 dark:text-zinc-500">
                      {t('insights.generatedAt')}:{' '}
                      {new Date(data.generatedAt).toLocaleString(
                        locale === 'en-US' ? 'en-US' : 'zh-CN',
                      )}
                    </span>
                  </div>
                </>
              )}
            </CardBody>
          </Card>

          {/* Compact ECharts Card: Copyright Gaps & Dead Tracks */}
          <Card className="overflow-hidden">
            <div className="px-4 sm:px-5 py-3.5 border-b border-slate-100 dark:border-zinc-800/80 flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="size-7 rounded-lg bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 grid place-items-center shrink-0">
                    <ShieldAlert className="size-4" />
                  </span>
                  <h2 className="text-sm font-semibold text-slate-900 dark:text-zinc-100">
                    {t('insights.copyrightGapsDeadTracks')}
                  </h2>
                </div>

                {data.copyrightGaps.length > 0 && (
                  <div className="flex flex-wrap items-center gap-3 text-xs text-slate-500 dark:text-zinc-400">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2 rounded-full bg-rose-500" />
                      {t('insights.notFound')}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2 rounded-full bg-amber-500" />
                      {t('insights.deadTracks')}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2 rounded-full bg-blue-600" />
                      {t('insights.degraded')}
                    </span>
                  </div>
                )}
              </div>

              {data.copyrightGaps.length > 0 && (
                <Pill tone={totalCopyrightGaps > 0 ? 'error' : 'neutral'} mono>
                  {t('insights.total', { gapTotalGap: totalCopyrightGaps })}
                </Pill>
              )}
            </div>

            <CardBody className="py-4">
              {data.copyrightGaps.length === 0 ? (
                <div className="flex flex-col items-center justify-center text-center py-6 gap-2">
                  <div className="size-10 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 grid place-items-center">
                    <CheckCircle2 className="size-5" />
                  </div>
                  <p className="text-sm font-medium text-slate-900 dark:text-zinc-100">
                    {t('insights.allPlatformsHealthyZero')}
                  </p>
                  <p className="text-xs text-slate-500 dark:text-zinc-400 max-w-xs leading-relaxed">
                    {t('insights.noMissingGrayedOut')}
                  </p>
                </div>
              ) : (
                <EChartBox
                  option={gapsChartOption}
                  height={Math.min(250, Math.max(150, data.copyrightGaps.length * 36 + 30))}
                  ariaLabel={t('insights.copyrightGapsDeadTracks')}
                />
              )}
            </CardBody>
          </Card>
        </>
      ) : null}
      </>
      )}
    </div>
  );
}
