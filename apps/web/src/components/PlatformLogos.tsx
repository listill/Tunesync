import type { Platform } from '@tunesync/shared';
import spotifySvg from '../assets/spotify.svg';
import appleMusicSvg from '../assets/applemusic.svg';
import qqMusicSvg from '../assets/qqmusic.svg';
import neteaseSvg from '../assets/netease.svg';
import youtubeMusicSvg from '../assets/youtubemusic.svg';
import tidalPng from '../assets/tidal.png';
import deezerPng from '../assets/deezer.png';
import qobuzPng from '../assets/qobuz.png';
import bilibiliSvg from '../assets/bilibili.svg';
import youtubeSvg from '../assets/youtube.svg';
import qishuiPng from '../assets/qishui.png';
import navidromePng from '../assets/navidrome.png';
import jellyfinSvg from '../assets/jellyfin.svg';
import plexSvg from '../assets/plex.svg';
import { useI18n } from '../lib/i18n';
import type { TranslationKey } from '../locales';
import { cn } from './ui';

export type PlatformLogoKey = Platform | 'qishui';

interface PlatformLogoProps {
  platform: PlatformLogoKey;
  className?: string;
}

const PLATFORM_ASSETS: Record<
  PlatformLogoKey,
  { src: string; altKey: TranslationKey; rounded?: boolean }
> = {
  spotify: { src: spotifySvg, altKey: 'badges.platform.spotify' },
  apple_music: { src: appleMusicSvg, altKey: 'badges.platform.apple_music' },
  qqmusic: { src: qqMusicSvg, altKey: 'badges.platform.qqmusic' },
  netease: { src: neteaseSvg, altKey: 'badges.platform.netease' },
  youtube_music: { src: youtubeMusicSvg, altKey: 'badges.platform.youtube_music' },
  tidal: { src: tidalPng, altKey: 'badges.platform.tidal', rounded: true },
  deezer: { src: deezerPng, altKey: 'badges.platform.deezer', rounded: true },
  qobuz: { src: qobuzPng, altKey: 'badges.platform.qobuz', rounded: true },
  bilibili: { src: bilibiliSvg, altKey: 'badges.platform.bilibili' },
  youtube: { src: youtubeSvg, altKey: 'badges.platform.youtube' },
  navidrome: { src: navidromePng, altKey: 'badges.platform.navidrome' },
  jellyfin: { src: jellyfinSvg, altKey: 'badges.platform.jellyfin' },
  plex: { src: plexSvg, altKey: 'badges.platform.plex' },
  qishui: { src: qishuiPng, altKey: 'badges.platform.qishui', rounded: true },
};

export function PlatformLogo({ platform, className }: PlatformLogoProps) {
  const { t } = useI18n();
  const { src, altKey, rounded } = PLATFORM_ASSETS[platform];
  const hasExplicitSize = Boolean(className && /\b(?:size|w|h)-/.test(className));
  return (
    <img
      src={src}
      alt={t(altKey)}
      draggable={false}
      className={cn(
        !hasExplicitSize && 'size-5',
        'shrink-0 object-contain select-none',
        rounded && 'rounded-[22%] object-cover',
        className,
      )}
    />
  );
}
