import { AlertTriangle, Disc3, Music2, Star, Tag, User } from 'lucide-react';
import type {
  LibraryAlbumSummaryDto,
  LibraryArtistSummaryDto,
  Platform,
  TrackDecade,
} from '@tunesync/shared';
import { PlatformLogo } from './PlatformLogos';
import { Card, EmptyState, cn } from './ui';
import { useI18n } from '../lib/i18n';

function GroupCover({
  src,
  alt,
  roundedFull = false,
}: {
  src?: string | null;
  alt: string;
  roundedFull?: boolean;
}) {
  return (
    <div
      className={cn(
        'relative overflow-hidden bg-slate-100 dark:bg-zinc-800/90 flex items-center justify-center shrink-0 border border-slate-200/70 dark:border-zinc-700/70',
        roundedFull ? 'rounded-full size-12' : 'rounded-lg size-14',
      )}
    >
      {src ? (
        <img
          src={src}
          alt={alt}
          loading="lazy"
          decoding="async"
          referrerPolicy="no-referrer"
          className="size-full object-cover transition-transform duration-300 ease-out group-hover:scale-[1.05]"
        />
      ) : roundedFull ? (
        <User className="size-5 text-slate-400 dark:text-zinc-500" aria-hidden="true" />
      ) : (
        <Disc3 className="size-6 text-slate-400 dark:text-zinc-500" aria-hidden="true" />
      )}
    </div>
  );
}

function PlatformIconRow({
  platforms,
  getPlatformName,
}: {
  platforms: Platform[];
  getPlatformName: (p: Platform) => string;
}) {
  const visible = platforms.slice(0, 5);
  const overflow = platforms.length - visible.length;
  return (
    <div className="inline-flex items-center -space-x-1.5 shrink-0">
      {visible.map((p) => (
        <span
          key={p}
          title={getPlatformName(p)}
          className="inline-flex items-center justify-center size-5 rounded-full bg-white dark:bg-zinc-900 ring-2 ring-white dark:ring-zinc-900 border border-slate-200/90 dark:border-zinc-700/90"
        >
          <PlatformLogo platform={p} className="size-3.5" />
        </span>
      ))}
      {overflow > 0 && (
        <span className="inline-flex items-center justify-center h-5 min-w-5 px-1 rounded-full bg-slate-100 dark:bg-zinc-800 ring-2 ring-white dark:ring-zinc-900 border border-slate-200 dark:border-zinc-700 text-[10px] font-mono text-slate-600 dark:text-zinc-300">
          +{overflow}
        </span>
      )}
    </div>
  );
}

export function LibraryArtistsGrid({
  items,
  getPlatformName,
  onSelectArtist,
}: {
  items: LibraryArtistSummaryDto[];
  getPlatformName: (p: Platform) => string;
  onSelectArtist: (artist: string) => void;
}) {
  const { t } = useI18n();

  if (items.length === 0) {
    return (
      <Card padded>
        <EmptyState
          icon={<User className="size-5" />}
          title={t('library.emptyArtistsTitle')}
          description={t('library.emptyArtistsDesc')}
        />
      </Card>
    );
  }

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3.5 animate-ts-page">
      {items.map((item) => (
        <button
          key={item.artist}
          type="button"
          onClick={() => onSelectArtist(item.artist)}
          className="text-left group rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:border-blue-400/80 dark:hover:border-blue-500/70 hover:-translate-y-0.5 hover:shadow-md active:translate-y-0 p-3.5 flex flex-col gap-2.5 transition-[border-color,box-shadow,transform] duration-200 ease-out cursor-pointer"
        >
          <div className="flex items-center gap-3 min-w-0">
            <GroupCover src={item.coverUrl} alt={item.artist} roundedFull />
            <div className="min-w-0 flex-1">
              <div className="text-[14px] font-semibold text-slate-900 dark:text-zinc-100 truncate group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors">
                {item.artist}
              </div>
              <div className="flex items-center gap-2 text-xs text-slate-500 dark:text-zinc-400 tabular-nums mt-0.5">
                <span className="inline-flex items-center gap-1">
                  <Music2 className="size-3 shrink-0" aria-hidden="true" />
                  {t('library.trackCountShort', { count: item.trackCount })}
                </span>
                {item.albumCount > 0 && (
                  <>
                    <span className="text-slate-300 dark:text-zinc-700">·</span>
                    <span>{t('library.albumCount', { count: item.albumCount })}</span>
                  </>
                )}
              </div>
            </div>
          </div>

          {item.sampleTracks.length > 0 && (
            <p className="text-[11.5px] text-slate-500 dark:text-zinc-400 line-clamp-1">
              {item.sampleTracks.join(' · ')}
            </p>
          )}

          {item.tags.length > 0 && (
            <div className="flex items-center gap-1 flex-wrap">
              {item.tags.slice(0, 3).map((tag) => (
                <span
                  key={tag}
                  className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-md text-[10.5px] bg-slate-100 dark:bg-zinc-800 text-slate-600 dark:text-zinc-300"
                >
                  <Tag className="size-2.5 opacity-65" aria-hidden="true" />
                  {tag}
                </span>
              ))}
            </div>
          )}

          <div className="mt-auto pt-2 border-t border-slate-100 dark:border-zinc-800 flex items-center justify-between gap-2">
            <PlatformIconRow platforms={item.platforms} getPlatformName={getPlatformName} />
            <div className="flex items-center gap-1.5 text-[11px] tabular-nums">
              {item.starredCount > 0 && (
                <span className="inline-flex items-center gap-0.5 text-amber-600 dark:text-amber-400 font-medium">
                  <Star className="size-3 fill-current" aria-hidden="true" />
                  {item.starredCount}
                </span>
              )}
              {item.missingTargetCount > 0 && (
                <span className="px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 text-[10px] font-medium">
                  {t('library.missingTargetBadge')} {item.missingTargetCount}
                </span>
              )}
              {item.deadCount > 0 && (
                <span className="inline-flex items-center gap-0.5 text-rose-600 dark:text-rose-400">
                  <AlertTriangle className="size-3" aria-hidden="true" />
                  {item.deadCount}
                </span>
              )}
            </div>
          </div>
        </button>
      ))}
    </div>
  );
}

export function LibraryAlbumsGrid({
  items,
  getPlatformName,
  getDecadeLabel,
  onSelectAlbum,
}: {
  items: LibraryAlbumSummaryDto[];
  getPlatformName: (p: Platform) => string;
  getDecadeLabel: (decade: TrackDecade) => string;
  onSelectAlbum: (album: string) => void;
}) {
  const { t } = useI18n();

  if (items.length === 0) {
    return (
      <Card padded>
        <EmptyState
          icon={<Disc3 className="size-5" />}
          title={t('library.emptyAlbumsTitle')}
          description={t('library.emptyAlbumsDesc')}
        />
      </Card>
    );
  }

  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3.5 animate-ts-page">
      {items.map((item) => (
        <button
          key={item.album}
          type="button"
          onClick={() => onSelectAlbum(item.album)}
          className="text-left group rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 hover:border-blue-400/80 dark:hover:border-blue-500/70 hover:-translate-y-0.5 hover:shadow-md active:translate-y-0 p-3.5 flex flex-col gap-2.5 transition-[border-color,box-shadow,transform] duration-200 ease-out cursor-pointer"
        >
          <div className="flex items-start gap-3 min-w-0">
            <GroupCover src={item.coverUrl} alt={item.album} />
            <div className="min-w-0 flex-1 space-y-0.5">
              <div
                title={item.album}
                className="text-[13.5px] font-semibold text-slate-900 dark:text-zinc-100 line-clamp-1 group-hover:text-blue-600 dark:group-hover:text-blue-400 transition-colors"
              >
                {item.album}
              </div>
              <div className="text-xs text-slate-500 dark:text-zinc-400 truncate">
                {item.artists.length > 0 ? item.artists.join(' / ') : t('common.unknownArtist')}
              </div>
              <div className="flex items-center gap-1.5 text-[11px] text-slate-400 dark:text-zinc-500 tabular-nums pt-0.5">
                <span>{t('library.trackCountShort', { count: item.trackCount })}</span>
                {item.decade !== 'unknown' && (
                  <>
                    <span>·</span>
                    <span>
                      {item.releaseDate?.slice(0, 4) || getDecadeLabel(item.decade)}
                    </span>
                  </>
                )}
              </div>
            </div>
          </div>

          {item.sampleTracks.length > 0 && (
            <p className="text-[11.5px] text-slate-500 dark:text-zinc-400 line-clamp-1">
              {item.sampleTracks.join(' · ')}
            </p>
          )}

          <div className="mt-auto pt-2 border-t border-slate-100 dark:border-zinc-800 flex items-center justify-between gap-2">
            <PlatformIconRow platforms={item.platforms} getPlatformName={getPlatformName} />
            <div className="flex items-center gap-1.5 text-[11px] tabular-nums">
              {item.starredCount > 0 && (
                <span className="inline-flex items-center gap-0.5 text-amber-600 dark:text-amber-400 font-medium">
                  <Star className="size-3 fill-current" aria-hidden="true" />
                  {item.starredCount}
                </span>
              )}
              {item.deadCount > 0 && (
                <span className="inline-flex items-center gap-0.5 text-rose-600 dark:text-rose-400">
                  <AlertTriangle className="size-3" aria-hidden="true" />
                  {item.deadCount}
                </span>
              )}
            </div>
          </div>
        </button>
      ))}
    </div>
  );
}
