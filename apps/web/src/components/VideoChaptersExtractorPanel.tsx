import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  CheckSquare,
  Download,
  ExternalLink,
  ListMusic,
  ListVideo,
  Play,
  Search,
  Square,
  Upload,
} from 'lucide-react';
import type {
  ParsedTransferTrack,
  PlatformAccountDto,
  PlaylistSummary,
  TransferMatchResultDto,
  VideoChaptersParseResultDto,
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
  SegmentedControl,
  Select,
  cn,
  type SelectOption,
} from './ui';

interface EditableChapterEntry {
  index: number;
  videoId?: string;
  selected: boolean;
  title: string;
  artist: string;
  album: string;
  partNumber?: number;
  startMs?: number;
  durationMs?: number;
  likelyNonMusic: boolean;
  externalUrl?: string;
}

function formatTimestampShort(ms?: number): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return '--:--';
  const totalSec = Math.floor(ms / 1000);
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

export function VideoChaptersExtractorPanel({
  accounts,
  initialUrl,
  onClearInitialUrl,
  onNotify,
}: {
  accounts: PlatformAccountDto[];
  initialUrl?: string;
  onClearInitialUrl?: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
}) {
  const { t, isEn } = useI18n();

  const musicAccounts = useMemo(
    () => accounts.filter((a) => !isVideoPlatform(a.platform)),
    [accounts],
  );

  const [urlInput, setUrlInput] = useState(initialUrl ?? '');
  const [parsing, setParsing] = useState(false);
  const [result, setResult] = useState<VideoChaptersParseResultDto | null>(null);
  const [entries, setEntries] = useState<EditableChapterEntry[]>([]);
  const [embedTarget, setEmbedTarget] = useState<VideoEmbedTarget | null>(null);

  const [targetAccountId, setTargetAccountId] = useState('');
  const [targetPlaylists, setTargetPlaylists] = useState<PlaylistSummary[]>([]);
  const [loadingTargetPlaylists, setLoadingTargetPlaylists] = useState(false);
  const [targetPlaylistId, setTargetPlaylistId] = useState('__CREATE_NEW__');
  const [newPlaylistName, setNewPlaylistName] = useState('');

  const [matching, setMatching] = useState(false);
  const [matchResult, setMatchResult] = useState<TransferMatchResultDto | null>(null);
  const [committing, setCommitting] = useState(false);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    if (!targetAccountId && musicAccounts.length > 0) {
      setTargetAccountId(musicAccounts[0]!.id);
    }
  }, [targetAccountId, musicAccounts]);

  useEffect(() => {
    if (!targetAccountId) {
      setTargetPlaylists([]);
      return;
    }
    let active = true;
    setLoadingTargetPlaylists(true);
    api
      .getPlaylists(targetAccountId)
      .then((list) => {
        if (!active) return;
        const editable = list.filter((p) => p.editable !== false);
        setTargetPlaylists(editable.length > 0 ? editable : list);
      })
      .catch(() => {
        if (active) setTargetPlaylists([]);
      })
      .finally(() => {
        if (active) setLoadingTargetPlaylists(false);
      });
    return () => {
      active = false;
    };
  }, [targetAccountId]);

  const runParse = useCallback(
    async (
      rawUrl: string,
      mode: 'auto' | 'multi_part' | 'chapters' | 'collection' = 'auto',
      collectionId?: string,
      collectionType?: 'season' | 'series',
    ) => {
      const trimmed = rawUrl.trim();
      if (!trimmed) return;
      setParsing(true);
      setMatchResult(null);
      setEmbedTarget(null);
      try {
        const res = await api.parseVideoChapters({
          url: trimmed,
          mode,
          collectionId,
          collectionType,
        });
        setResult(res);
        setEntries(
          res.entries.map((e) => ({
            index: e.index,
            videoId: e.videoId,
            selected: !e.likelyNonMusic,
            title: e.title,
            artist: e.artists.join(' / '),
            album: e.album || res.inferredAlbum || '',
            partNumber: e.partNumber,
            startMs: e.startMs,
            durationMs: e.durationMs,
            likelyNonMusic: e.likelyNonMusic,
            externalUrl: e.externalUrl,
          })),
        );
        setNewPlaylistName(res.inferredAlbum || res.videoTitle.slice(0, 60));
      } catch (err) {
        setResult(null);
        setEntries([]);
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        setParsing(false);
      }
    },
    [onNotify],
  );

  useEffect(() => {
    if (initialUrl && initialUrl.trim()) {
      setUrlInput(initialUrl);
      void runParse(initialUrl, 'auto');
      onClearInitialUrl?.();
    }
  }, [initialUrl, onClearInitialUrl, runParse]);

  const selectedEntries = useMemo(() => entries.filter((e) => e.selected && e.title.trim()), [entries]);
  const allSelected = entries.length > 0 && entries.every((e) => e.selected);

  const buildParsedTransferTracks = (): ParsedTransferTrack[] =>
    selectedEntries.map((e, idx) => ({
      index: idx,
      title: e.title.trim(),
      artists: e.artist
        .split(/[/、,&]/)
        .map((s) => s.trim())
        .filter(Boolean),
      album: e.album.trim() || undefined,
      durationMs: e.durationMs,
      sourcePlatform: result?.platform,
      externalUrl: e.externalUrl,
    }));

  const handleMatchSelected = async () => {
    if (!targetAccountId || selectedEntries.length === 0) return;
    setMatching(true);
    try {
      const res = await api.matchTransferTracks({
        targetAccountId,
        targetPlaylistId: targetPlaylistId === '__CREATE_NEW__' ? undefined : targetPlaylistId,
        tracks: buildParsedTransferTracks(),
        versionPolicy: 'PREFER_STUDIO',
      });
      setMatchResult(res);
      onNotify(
        t('videoLibrary.chaptersMatchedSummary', {
          matched: res.summary.matched + res.summary.needsReview,
          total: res.summary.total,
        }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setMatching(false);
    }
  };

  const handleCommitMatched = async () => {
    if (!matchResult || !targetAccountId) return;
    const trackIds = matchResult.items
      .filter((i) => i.selectedCandidate && i.status !== 'ALREADY_EXISTS')
      .map((i) => i.selectedCandidate!.track.trackId);
    if (trackIds.length === 0) {
      onNotify(t('videoLibrary.chaptersNothingToCommit'), false);
      return;
    }
    setCommitting(true);
    try {
      const res = await api.commitTransferTracks({
        targetAccountId,
        targetPlaylistId: targetPlaylistId === '__CREATE_NEW__' ? undefined : targetPlaylistId,
        createPlaylistName:
          targetPlaylistId === '__CREATE_NEW__'
            ? newPlaylistName.trim() || result?.videoTitle.slice(0, 60) || 'Extracted Album'
            : undefined,
        trackIds,
      });
      onNotify(
        t('videoLibrary.chaptersCommitSuccess', {
          added: res.addedCount,
          playlist: res.targetPlaylistName || res.targetPlaylistId,
        }),
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setCommitting(false);
    }
  };

  const handleExportM3u8 = async () => {
    if (selectedEntries.length === 0) return;
    setExporting(true);
    try {
      const res = await api.exportTransferPlaylist({
        format: 'm3u8',
        playlistName: result?.inferredAlbum || result?.videoTitle || 'tracks',
        tracks: buildParsedTransferTracks(),
      });
      const blob = new Blob([res.content], { type: res.mimeType || 'audio/x-mpegurl' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.fileName || 'chapters.m3u8';
      a.click();
      URL.revokeObjectURL(url);
      onNotify(t('videoLibrary.chaptersExportDone', { count: res.trackCount }));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setExporting(false);
    }
  };

  const targetAccountOptions: SelectOption[] = musicAccounts.map((acc) => ({
    value: acc.id,
    label: acc.displayName,
    icon: <PlatformLogo platform={acc.platform} className="size-3.5" />,
    badge: getPlatformLabel(acc.platform, isEn),
  }));

  const targetPlaylistOptions: SelectOption[] = [
    { value: '__CREATE_NEW__', label: t('videoLibrary.chaptersCreateNewPlaylist') },
    ...targetPlaylists.map((pl) => ({
      value: pl.id,
      label: pl.name,
      badge: typeof pl.trackCount === 'number' ? String(pl.trackCount) : undefined,
    })),
  ];

  return (
    <div className="space-y-5 animate-ts-page">
      <Card>
        <CardHeader
          icon={<ListVideo className="size-4" />}
          title={t('videoLibrary.chaptersTitle')}
          description={t('videoLibrary.chaptersDesc')}
        />
        <CardBody className="space-y-4">
          <div className="flex flex-col sm:flex-row gap-2.5">
            <div className="flex-1 min-w-0">
              <Input
                size="sm"
                value={urlInput}
                onChange={(e) => setUrlInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void runParse(urlInput, 'auto');
                  }
                }}
                placeholder={t('videoLibrary.chaptersUrlPlaceholder')}
              />
            </div>
            <Button
              variant="primary"
              size="sm"
              loading={parsing}
              disabled={!urlInput.trim()}
              onClick={() => void runParse(urlInput, 'auto')}
            >
              {!parsing && <Search className="size-3.5" aria-hidden="true" />}
              {t('videoLibrary.chaptersParseBtn')}
            </Button>
          </div>

          {!result && !parsing && (
            <EmptyState
              compact
              icon={<ListMusic className="size-5" />}
              title={t('videoLibrary.chaptersEmptyTitle')}
              description={t('videoLibrary.chaptersEmptyDesc')}
            />
          )}

          {result && (
            <div className="space-y-4 animate-ts-panel">
              {/* Video Summary Header */}
              <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/70 dark:bg-zinc-950/40 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  {result.coverUrl && (
                    <img
                      src={result.coverUrl}
                      alt={result.videoTitle}
                      referrerPolicy="no-referrer"
                      className="w-20 aspect-video rounded-lg object-cover shrink-0 border border-slate-200 dark:border-zinc-700"
                    />
                  )}
                  <div className="min-w-0 space-y-1">
                    <div className="flex items-center gap-1.5 flex-wrap">
                      <PlatformLogo platform={result.platform} className="size-4 shrink-0" />
                      <span className="text-sm font-semibold text-slate-900 dark:text-zinc-100 line-clamp-1">
                        {result.videoTitle}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-zinc-400 flex-wrap">
                      {result.channelName && <span>{result.channelName}</span>}
                      {result.totalDurationMs && (
                        <span className="font-mono tabular-nums">
                          · {formatDuration(result.totalDurationMs)}
                        </span>
                      )}
                      <Pill tone="info" mono>
                        {t('videoLibrary.chaptersCountBadge', { count: entries.length })}
                      </Pill>
                      {result.inferredArtist && (
                        <Pill tone="neutral">{result.inferredArtist}</Pill>
                      )}
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0 flex-wrap">
                  {result.availableModes.length > 1 && result.mode !== 'collection' && (
                    <SegmentedControl<'multi_part' | 'chapters'>
                      value={result.mode}
                      onChange={(nextMode) => void runParse(result.videoUrl, nextMode)}
                      options={[
                        { value: 'multi_part', label: t('videoLibrary.chaptersModeMultiPart') },
                        { value: 'chapters', label: t('videoLibrary.chaptersModeTimestamps') },
                      ]}
                    />
                  )}
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() =>
                      setEmbedTarget({
                        platform: result.platform,
                        videoId: result.videoId,
                        title: result.videoTitle,
                        creatorName: result.channelName,
                        externalUrl: result.videoUrl,
                      })
                    }
                  >
                    <Play className="size-3" aria-hidden="true" />
                    {t('videoLibrary.embedPlay')}
                  </Button>
                </div>
              </div>

              {/* Bilibili UP Space Collections Switcher (/lists) */}
              {result.collections && result.collections.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-xs font-medium text-slate-600 dark:text-zinc-400">
                    {t('videoLibrary.chaptersCollectionsLabel', {
                      count: result.collections.length,
                    })}
                  </div>
                  <div className="flex items-center gap-2 flex-wrap">
                    {result.collections.map((col) => {
                      const active =
                        result.activeCollectionId === col.id &&
                        (!result.activeCollectionType || result.activeCollectionType === col.type);
                      return (
                        <button
                          key={`${col.type}:${col.id}`}
                          type="button"
                          disabled={parsing}
                          onClick={() => {
                            if (active) return;
                            void runParse(
                              urlInput.trim() || result.videoUrl,
                              'collection',
                              col.id,
                              col.type,
                            );
                          }}
                          className={cn(
                            'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs border cursor-pointer disabled:opacity-50',
                            active
                              ? 'bg-blue-50 dark:bg-blue-950/60 border-blue-400 dark:border-blue-600 text-blue-700 dark:text-blue-300 font-medium'
                              : 'bg-white dark:bg-zinc-900 border-slate-200 dark:border-zinc-800 text-slate-700 dark:text-zinc-300 hover:border-slate-300 dark:hover:border-zinc-700',
                          )}
                        >
                          <span className="truncate max-w-[240px]">{col.name}</span>
                          <span className="font-mono text-[10.5px] opacity-70 tabular-nums">
                            {col.count}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {result.warnings.length > 0 && (
                <div className="text-xs text-amber-700 dark:text-amber-300 bg-amber-50/70 dark:bg-amber-950/30 border border-amber-200/80 dark:border-amber-900/60 rounded-lg px-3 py-2">
                  {result.warnings.join(' · ')}
                </div>
              )}

              {embedTarget && (
                <VideoEmbedPlayer
                  target={embedTarget}
                  compact
                  onClose={() => setEmbedTarget(null)}
                />
              )}

              {/* Editable Tracklist Table */}
              <div className="rounded-xl border border-slate-200 dark:border-zinc-800 overflow-hidden bg-white dark:bg-zinc-900">
                <div className="px-3.5 py-2 bg-slate-50/80 dark:bg-zinc-950/60 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between gap-2 text-xs">
                  <button
                    type="button"
                    onClick={() =>
                      setEntries((prev) => prev.map((e) => ({ ...e, selected: !allSelected })))
                    }
                    className="inline-flex items-center gap-1.5 font-medium text-slate-700 dark:text-zinc-200 cursor-pointer"
                  >
                    {allSelected ? (
                      <CheckSquare className="size-4 text-blue-600 dark:text-blue-400" />
                    ) : (
                      <Square className="size-4 text-slate-400" />
                    )}
                    <span>
                      {t('videoLibrary.chaptersSelectedCount', {
                        selected: selectedEntries.length,
                        total: entries.length,
                      })}
                    </span>
                  </button>

                  <Button
                    variant="ghost"
                    size="xs"
                    loading={exporting}
                    disabled={selectedEntries.length === 0}
                    onClick={() => void handleExportM3u8()}
                  >
                    {!exporting && <Download className="size-3.5" aria-hidden="true" />}
                    {t('videoLibrary.chaptersExportM3u8')}
                  </Button>
                </div>

                <div className="divide-y divide-slate-100 dark:divide-zinc-800 max-h-96 overflow-y-auto">
                  {entries.map((entry, idx) => (
                    <div
                      key={`${entry.index}-${idx}`}
                      className={cn(
                        'px-3.5 py-2 flex flex-col sm:flex-row sm:items-center gap-2',
                        !entry.selected && 'opacity-55',
                      )}
                    >
                      <div className="flex items-center gap-2 shrink-0">
                        <button
                          type="button"
                          onClick={() =>
                            setEntries((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, selected: !item.selected } : item,
                              ),
                            )
                          }
                          className="text-slate-400 hover:text-blue-600 cursor-pointer"
                        >
                          {entry.selected ? (
                            <CheckSquare className="size-4 text-blue-600 dark:text-blue-400" />
                          ) : (
                            <Square className="size-4" />
                          )}
                        </button>
                        <span className="w-12 text-[11px] font-mono tabular-nums text-slate-400 dark:text-zinc-500">
                          {entry.partNumber
                            ? `P${entry.partNumber}`
                            : entry.startMs !== undefined
                              ? formatTimestampShort(entry.startMs)
                              : `#${idx + 1}`}
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 flex-1 min-w-0">
                        <Input
                          size="sm"
                          value={entry.title}
                          onChange={(e) => {
                            const nextTitle = e.target.value;
                            setEntries((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, title: nextTitle } : item,
                              ),
                            );
                          }}
                          placeholder={t('videoLibrary.chaptersTrackTitlePh')}
                        />
                        <Input
                          size="sm"
                          value={entry.artist}
                          onChange={(e) => {
                            const nextArtist = e.target.value;
                            setEntries((prev) =>
                              prev.map((item, i) =>
                                i === idx ? { ...item, artist: nextArtist } : item,
                              ),
                            );
                          }}
                          placeholder={t('videoLibrary.chaptersArtistPh')}
                        />
                      </div>

                      <div className="flex items-center gap-1.5 shrink-0 justify-end">
                        {entry.likelyNonMusic && (
                          <Pill tone="warning">{t('videoLibrary.chaptersNonMusicBadge')}</Pill>
                        )}
                        {entry.durationMs && (
                          <span className="text-[11px] font-mono tabular-nums text-slate-400 dark:text-zinc-500 w-10 text-right">
                            {formatDuration(entry.durationMs)}
                          </span>
                        )}
                        <Button
                          variant="ghost"
                          size="xs"
                          iconOnly
                          title={t('videoLibrary.embedPlay')}
                          onClick={() =>
                            setEmbedTarget({
                              platform: result.platform,
                              videoId: entry.videoId || result.videoId,
                              title: entry.title || result.videoTitle,
                              creatorName: result.channelName,
                              externalUrl: entry.externalUrl,
                              partNumber: entry.partNumber,
                              startSec:
                                entry.startMs !== undefined
                                  ? Math.floor(entry.startMs / 1000)
                                  : undefined,
                              badgeText: entry.partNumber
                                ? `P${entry.partNumber}`
                                : entry.startMs !== undefined
                                  ? formatTimestampShort(entry.startMs)
                                  : `#${idx + 1}`,
                            })
                          }
                        >
                          <Play className="size-3.5" />
                        </Button>
                        {entry.externalUrl && (
                          <a
                            href={entry.externalUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="p-1 text-slate-400 hover:text-blue-600 dark:hover:text-blue-400"
                            title={t('videoLibrary.openVideo')}
                          >
                            <ExternalLink className="size-3.5" />
                          </a>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Match & Import to Music App Bar */}
              {musicAccounts.length > 0 && (
                <div className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-slate-50/60 dark:bg-zinc-950/40 p-3.5 space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    <FormField label={t('videoLibrary.feedTargetAccount')}>
                      <Select
                        size="sm"
                        value={targetAccountId}
                        options={targetAccountOptions}
                        onValueChange={(val) => {
                          setTargetAccountId(val);
                          setMatchResult(null);
                        }}
                      />
                    </FormField>

                    <FormField label={t('videoLibrary.feedTargetPlaylist')}>
                      <Select
                        size="sm"
                        value={targetPlaylistId}
                        options={targetPlaylistOptions}
                        disabled={loadingTargetPlaylists}
                        onValueChange={setTargetPlaylistId}
                      />
                    </FormField>

                    {targetPlaylistId === '__CREATE_NEW__' ? (
                      <FormField label={t('videoLibrary.chaptersNewPlaylistName')}>
                        <Input
                          size="sm"
                          value={newPlaylistName}
                          onChange={(e) => setNewPlaylistName(e.target.value)}
                          placeholder={result.inferredAlbum || result.videoTitle}
                        />
                      </FormField>
                    ) : (
                      <div className="flex items-end">
                        <Button
                          variant="secondary"
                          size="sm"
                          className="w-full"
                          loading={matching}
                          disabled={selectedEntries.length === 0}
                          onClick={() => void handleMatchSelected()}
                        >
                          {!matching && <Search className="size-3.5" aria-hidden="true" />}
                          {t('videoLibrary.chaptersMatchBtn')}
                        </Button>
                      </div>
                    )}
                  </div>

                  <div className="flex items-center justify-between gap-2 flex-wrap">
                    <div className="flex items-center gap-2 flex-wrap text-xs text-slate-600 dark:text-zinc-300">
                      {matchResult && (
                        <>
                          <Pill tone="success">
                            <CheckCircle2 className="size-3" aria-hidden="true" />
                            {t('videoLibrary.chaptersMatchHit', {
                              count: matchResult.summary.matched + matchResult.summary.needsReview,
                            })}
                          </Pill>
                          {matchResult.summary.notFound > 0 && (
                            <Pill tone="warning">
                              {t('videoLibrary.chaptersMatchMiss', {
                                count: matchResult.summary.notFound,
                              })}
                            </Pill>
                          )}
                        </>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      {targetPlaylistId === '__CREATE_NEW__' && (
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={matching}
                          disabled={selectedEntries.length === 0}
                          onClick={() => void handleMatchSelected()}
                        >
                          {!matching && <Search className="size-3.5" aria-hidden="true" />}
                          {t('videoLibrary.chaptersMatchBtn')}
                        </Button>
                      )}
                      {matchResult && (
                        <Button
                          variant="primary"
                          size="sm"
                          loading={committing}
                          onClick={() => void handleCommitMatched()}
                        >
                          {!committing && <Upload className="size-3.5" aria-hidden="true" />}
                          {t('videoLibrary.chaptersImportBtn')}
                        </Button>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
        </CardBody>
      </Card>
    </div>
  );
}
