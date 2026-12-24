import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Disc3,
  Loader2,
  Pause,
  Play,
  RefreshCw,
  RotateCcw,
  ScanSearch,
  Search,
  SlidersHorizontal,
  Trash2,
  X,
} from 'lucide-react';
import type {
  LibraryAuditCategory,
  LibraryAuditGroupDto,
  LibraryAuditRemoveItem,
  LibraryAuditResponseDto,
  LibraryAuditScope,
  LibraryAuditTrackDto,
  LibraryFiltersDto,
  LibraryTrackDto,
  Platform,
  PlatformAccountDto,
  PlaylistSummary,
  SyncRuleDto,
  TrackVersionType,
} from '@tunesync/shared';
import { api } from '../api';
import { localizeAuditMessage, useI18n, type TranslationKey } from '../lib/i18n';
import { formatDuration, getPlatformLabel } from './Badges';
import { HealthyLibraryEmblem, LibraryShelfEmblem } from './EmptyIllustrations';
import { PlatformLogo } from './PlatformLogos';
import { TrackOpenLinks } from './TrackOpenLinks';
import {
  Button,
  EmptyState,
  Input,
  Modal,
  SegmentedControl,
  Select,
  Switch,
  cn,
  type SelectOption,
} from './ui';

interface Props {
  accounts: PlatformAccountDto[];
  rules: SyncRuleDto[];
  filtersMeta: LibraryFiltersDto | null;
  activePreviewKey: string | null;
  previewLoadingKey: string | null;
  isPlaying: boolean;
  onPlayPreview: (track: LibraryTrackDto) => void;
  onStopPreview?: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
  onLibraryChanged?: () => Promise<void> | void;
}

type CategoryFilter = 'ALL' | LibraryAuditCategory;

interface DeckSlot {
  key: string;
  cacheKey: string;
  platform: Platform;
  trackId: string;
  title: string;
  artists: string[];
  album?: string;
  durationMs?: number;
  coverUrl?: string;
  externalUrl?: string;
  versionType?: TrackVersionType;
  canRemove: boolean;
  isPairedSource: boolean;
  recommendedAction?: 'KEEP' | 'REMOVE' | 'REVIEW';
  flags: string[];
  libraryDto: LibraryTrackDto;
}

function auditTrackToLibraryDto(t: LibraryAuditTrackDto): LibraryTrackDto {
  return {
    cacheKey: `${t.platform}:${t.trackId}`,
    platform: t.platform,
    trackId: t.trackId,
    title: t.title,
    artists: t.artists,
    album: t.album,
    durationMs: t.durationMs,
    isrc: t.isrc,
    previewUrl: t.previewUrl,
    coverUrl: t.coverUrl,
    externalUrl: t.externalUrl,
    versionType: t.versionType,
    classifierSource: 'RULE',
    versionConfidence: 0.9,
    updatedAt: Date.now(),
    isDead: false,
    deadReason: null,
    rules: t.ruleId
      ? [{ id: t.ruleId, name: t.ruleName ?? '', playlistName: t.playlistName ?? null }]
      : [],
    mappedPlatforms: [t.platform],
    mappings: [],
    otherVersions: [],
    tags: [],
    starred: false,
    archived: false,
    language: 'other',
    decade: 'unknown',
  };
}

function pairedSourceToDeckSlot(
  src: NonNullable<LibraryAuditTrackDto['pairedSource']>,
  fallbackKey: string,
): DeckSlot {
  const cacheKey = `${src.platform}:${src.trackId}`;
  return {
    key: `paired:${fallbackKey}`,
    cacheKey,
    platform: src.platform,
    trackId: src.trackId,
    title: src.title,
    artists: src.artists,
    durationMs: src.durationMs,
    versionType: src.versionType,
    canRemove: false,
    isPairedSource: true,
    recommendedAction: 'KEEP',
    flags: [],
    libraryDto: {
      cacheKey,
      platform: src.platform,
      trackId: src.trackId,
      title: src.title,
      artists: src.artists,
      durationMs: src.durationMs,
      versionType: src.versionType,
      classifierSource: 'RULE',
      versionConfidence: 0.9,
      updatedAt: Date.now(),
      isDead: false,
      deadReason: null,
      rules: [],
      mappedPlatforms: [src.platform],
      mappings: [],
      otherVersions: [],
      tags: [],
      starred: false,
      archived: false,
      language: 'other',
      decade: 'unknown',
    },
  };
}

function trackToDeckSlot(tr: LibraryAuditTrackDto): DeckSlot {
  return {
    key: tr.key,
    cacheKey: `${tr.platform}:${tr.trackId}`,
    platform: tr.platform,
    trackId: tr.trackId,
    title: tr.title,
    artists: tr.artists,
    album: tr.album,
    durationMs: tr.durationMs,
    coverUrl: tr.coverUrl,
    externalUrl: tr.externalUrl,
    versionType: tr.versionType,
    canRemove: Boolean(tr.canRemove && tr.accountId && tr.playlistId),
    isPairedSource: false,
    recommendedAction: tr.recommendedAction,
    flags: tr.flags,
    libraryDto: auditTrackToLibraryDto(tr),
  };
}

function resolveGroupDecks(
  group: LibraryAuditGroupDto,
  deckBIndex: number,
): {
  deckA: DeckSlot | null;
  deckB: DeckSlot | null;
  deckBCandidates: DeckSlot[];
  isMappingPair: boolean;
} {
  // Only mount pairedSource on Deck A for actual cross-platform mapping mismatches
  // (or single-track groups that only have a pairedSource for comparison).
  // Exact duplicates and similar variants in the same playlist must compare the actual playlist tracks directly.
  const firstWithPaired = group.tracks.find((tr) => tr.pairedSource);
  const shouldUsePairedSource =
    Boolean(firstWithPaired?.pairedSource) &&
    (group.category === 'MAPPING_MISMATCH' || group.tracks.length === 1);

  if (shouldUsePairedSource && firstWithPaired?.pairedSource) {
    const candidates = group.tracks.map(trackToDeckSlot);
    const safeIdx = Math.min(deckBIndex, Math.max(0, candidates.length - 1));
    const activeTarget = group.tracks[safeIdx] ?? firstWithPaired;
    const deckA = activeTarget.pairedSource
      ? pairedSourceToDeckSlot(activeTarget.pairedSource, activeTarget.key)
      : pairedSourceToDeckSlot(firstWithPaired.pairedSource, firstWithPaired.key);
    return {
      deckA,
      deckB: candidates[safeIdx] ?? null,
      deckBCandidates: candidates,
      isMappingPair: true,
    };
  }

  const keepTracks = group.tracks.filter((tr) => tr.recommendedAction === 'KEEP');
  const otherTracks = group.tracks.filter((tr) => tr.recommendedAction !== 'KEEP');

  if (keepTracks.length > 0 && otherTracks.length > 0) {
    const candidates = otherTracks.map(trackToDeckSlot);
    const safeIdx = Math.min(deckBIndex, Math.max(0, candidates.length - 1));
    return {
      deckA: trackToDeckSlot(keepTracks[0]!),
      deckB: candidates[safeIdx] ?? null,
      deckBCandidates: candidates,
      isMappingPair: false,
    };
  }

  if (group.tracks.length >= 2) {
    const rest = group.tracks.slice(1).map(trackToDeckSlot);
    const safeIdx = Math.min(deckBIndex, Math.max(0, rest.length - 1));
    return {
      deckA: trackToDeckSlot(group.tracks[0]!),
      deckB: rest[safeIdx] ?? null,
      deckBCandidates: rest,
      isMappingPair: false,
    };
  }

  // Single-track suspect group: mount on Deck B for easy ejection
  const single = group.tracks[0] ? trackToDeckSlot(group.tracks[0]) : null;
  return {
    deckA: null,
    deckB: single,
    deckBCandidates: single ? [single] : [],
    isMappingPair: false,
  };
}

/** Dark anodized DJ turntable platter + brushed silver S-tonearm with physical disc-swap & drag-to-eject */
function TurntablePlatter({
  side,
  slot,
  isActiveDeck,
  isSpinning,
  isLoading,
  isEjected,
  isSwapping,
  isDraggingOut,
  canDragOut,
  onClickPlatter,
  onPlatterPointerDown,
  playTooltip,
}: {
  side: 'A' | 'B';
  slot: DeckSlot | null;
  isActiveDeck: boolean;
  isSpinning: boolean;
  isLoading: boolean;
  isEjected: boolean;
  isSwapping: boolean;
  isDraggingOut: boolean;
  canDragOut: boolean;
  onClickPlatter: () => void;
  onPlatterPointerDown?: (e: ReactPointerEvent<HTMLButtonElement>) => void;
  playTooltip: string;
}) {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [slot?.coverUrl]);

  // Calibrated to platter geometry (center r=47px label, r=99px vinyl outer rim):
  // -3deg places stylus at r≈74px (dead-center of black grooves), -21deg parks outside rim, -28deg swings wide during swap or lift
  const armAngle = isSwapping || isDraggingOut ? -28 : isSpinning ? -3 : isEjected ? -26 : -21;
  const accentGlow =
    side === 'A'
      ? 'shadow-[0_0_0_1px_rgba(52,211,153,0.3),0_14px_34px_rgba(0,0,0,0.58)]'
      : 'shadow-[0_0_0_1px_rgba(232,107,60,0.35),0_14px_34px_rgba(0,0,0,0.58)]';

  return (
    <div className="relative mx-auto w-[224px] sm:w-[244px] h-[212px] sm:h-[232px] flex items-center justify-center select-none">
      {/* Stationary Recessed DJ Platter Bed */}
      <button
        type="button"
        disabled={!slot}
        draggable={false}
        onClick={onClickPlatter}
        onPointerDown={onPlatterPointerDown}
        onDragStart={(e) => e.preventDefault()}
        title={slot ? playTooltip : undefined}
        className={cn(
          'group/platter relative size-[196px] sm:size-[216px] rounded-full p-[9px] transition-all duration-300 ease-out focus:outline-none',
          !slot
            ? 'cursor-default opacity-45'
            : canDragOut
              ? 'cursor-grab active:cursor-grabbing touch-none'
              : 'cursor-pointer',
          isEjected
            ? 'translate-y-1.5 opacity-55 grayscale-[45%] shadow-[0_8px_22px_rgba(0,0,0,0.45)]'
            : isSpinning
              ? accentGlow
              : isActiveDeck
                ? 'shadow-[0_0_0_1px_rgba(255,255,255,0.12),0_14px_32px_rgba(0,0,0,0.52)]'
                : 'shadow-[0_10px_26px_rgba(0,0,0,0.45)] hover:shadow-[0_0_0_1px_rgba(255,255,255,0.14),0_14px_32px_rgba(0,0,0,0.55)]',
          'bg-gradient-to-b from-[#34343a] via-[#222227] to-[#17171a] border border-white/[0.1]',
        )}
      >
        {/* Technics-style Machined Strobe Pitch Ring */}
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-[2px] rounded-full opacity-55"
          style={{
            background:
              'repeating-conic-gradient(from 0deg, rgba(255,255,255,0.28) 0deg 1.5deg, transparent 1.5deg 6deg)',
            WebkitMaskImage: 'radial-gradient(circle, transparent 92%, black 93%, black 100%)',
            maskImage: 'radial-gradient(circle, transparent 92%, black 93%, black 100%)',
          }}
        />

        {/* Exposed Bare Platter Rubber Slipmat & Center Chrome Spindle when Vinyl is Lifted Off */}
        {isDraggingOut && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute inset-[10px] rounded-full bg-gradient-to-b from-[#17171b] to-[#0f0f12] border border-dashed border-white/[0.14] grid place-items-center shadow-[inset_0_4px_16px_rgba(0,0,0,0.85)]"
          >
            <span className="size-3 rounded-full bg-gradient-to-br from-zinc-200 via-zinc-400 to-zinc-600 ring-2 ring-black/70 shadow-[0_1px_4px_rgba(0,0,0,0.75)]" />
          </span>
        )}

        {/* Swappable Vinyl Disc Wrapper (re-mounts cleanly on slot.key to play drop-onto-platter animation) */}
        <div
          key={slot?.key ?? `empty-${side}`}
          className={cn(
            'size-full rounded-full transition-all duration-150',
            slot && (side === 'A' ? 'animate-ts-deck-load-a' : 'animate-ts-deck-load-b'),
            isDraggingOut && 'opacity-0 scale-95',
          )}
        >
          {/* Spinning Grooved Matte-Black Vinyl Disc (uses global @keyframes ts-vinyl-spin) */}
          <div
            className="relative size-full rounded-full overflow-hidden shadow-[inset_0_2px_12px_rgba(0,0,0,0.85)]"
            style={{
              background:
                'repeating-radial-gradient(circle at 50% 50%, #111113 0px, #111113 2.1px, #1e1e21 2.9px, #0b0b0c 4.1px)',
              animation: 'ts-vinyl-spin 6.8s linear infinite',
              animationPlayState: isSpinning ? 'running' : 'paused',
              willChange: 'transform',
            }}
          >
            {/* Specular light sheen across grooves so rotation is immediately visible */}
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 rounded-full"
              style={{
                background:
                  'conic-gradient(from 25deg, rgba(255,255,255,0.16) 0deg, transparent 48deg, transparent 168deg, rgba(255,255,255,0.12) 208deg, transparent 262deg, rgba(255,255,255,0.16) 360deg)',
              }}
            />

            {/* Center Circular Album Label (intact artwork, zero artificial hole) */}
            <div className="pointer-events-none select-none absolute inset-0 m-auto size-[84px] sm:size-[94px] rounded-full overflow-hidden ring-[3px] ring-[#0c0c0e] bg-[#242429] shadow-[0_3px_14px_rgba(0,0,0,0.65)] grid place-items-center">
              {slot?.coverUrl && !imgFailed ? (
                <img
                  src={slot.coverUrl}
                  alt={slot.title}
                  draggable={false}
                  onDragStart={(e) => e.preventDefault()}
                  referrerPolicy="no-referrer"
                  onError={() => setImgFailed(true)}
                  className="pointer-events-none select-none [-webkit-user-drag:none] size-full object-cover" loading="lazy" decoding="async"
                />
              ) : slot ? (
                <div className="size-full flex flex-col items-center justify-center gap-1 bg-gradient-to-br from-zinc-100 to-zinc-300 text-zinc-800 px-2">
                  <PlatformLogo platform={slot.platform} className="size-6" />
                  <span className="text-[8.5px] font-mono uppercase tracking-wider text-zinc-500 truncate max-w-full">
                    33⅓ RPM
                  </span>
                </div>
              ) : (
                <Disc3 className="size-6 text-zinc-600" />
              )}
            </div>
          </div>
        </div>

        {/* Hover / Playing / Loading Subtle Center Transport Overlay */}
        {slot && !isDraggingOut && (
          <span
            className={cn(
              'pointer-events-none absolute inset-0 m-auto size-11 rounded-full bg-black/65 backdrop-blur-[2px] border border-white/15 text-white grid place-items-center transition-opacity duration-200',
              isLoading || isSpinning
                ? 'opacity-95'
                : 'opacity-0 group-hover/platter:opacity-95',
            )}
          >
            {isLoading ? (
              <Loader2 className="size-4 animate-spin" />
            ) : isSpinning ? (
              <Pause className="size-4 fill-current" />
            ) : (
              <Play className="size-4 fill-current ml-0.5" />
            )}
          </span>
        )}
      </button>

      {/* Articulated Brushed-Silver S-Tonearm SVG */}
      <svg
        aria-hidden="true"
        viewBox="0 0 92 178"
        className="pointer-events-none absolute -top-1 -right-2 sm:-right-3 w-[84px] sm:w-[90px] h-[164px] sm:h-[176px] z-[4] overflow-visible drop-shadow-[0_6px_12px_rgba(0,0,0,0.55)]"
      >
        <defs>
          <linearGradient id={`arm-metal-${side}`} x1="0%" y1="0%" x2="100%" y2="0%">
            <stop offset="0%" stopColor="#a1a1aa" />
            <stop offset="45%" stopColor="#f4f4f5" />
            <stop offset="100%" stopColor="#71717a" />
          </linearGradient>
          <radialGradient id={`pivot-base-${side}`} cx="38%" cy="32%" r="68%">
            <stop offset="0%" stopColor="#52525b" />
            <stop offset="55%" stopColor="#27272a" />
            <stop offset="100%" stopColor="#141417" />
          </radialGradient>
        </defs>

        {/* Fixed Anodized Gimbal Base */}
        <circle
          cx="58"
          cy="30"
          r="20"
          fill={`url(#pivot-base-${side})`}
          stroke="rgba(255,255,255,0.14)"
          strokeWidth="1.2"
        />
        <circle
          cx="58"
          cy="30"
          r="13"
          fill="#18181b"
          stroke="rgba(255,255,255,0.12)"
          strokeWidth="1"
        />

        {/* Rotating Arm Assembly */}
        <g
          style={{
            transformOrigin: '58px 30px',
            transform: `rotate(${armAngle}deg)`,
            transition: 'transform 520ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
        >
          {/* Counterweight */}
          <rect
            x="52.5"
            y="7.5"
            width="11"
            height="13"
            rx="2.5"
            fill="#52525b"
            stroke="#a1a1aa"
            strokeWidth="0.7"
          />
          {/* Gimbal Center Pin */}
          <circle cx="58" cy="30" r="5.5" fill="#d4d4d8" stroke="#3f3f46" strokeWidth="1" />
          {/* Curved S-Arm Tube */}
          <path
            d="M 58 34 L 58 84 C 58 104 49 116 34 128 L 24 136"
            fill="none"
            stroke={`url(#arm-metal-${side})`}
            strokeWidth="4.2"
            strokeLinecap="round"
          />
          {/* Headshell Cartridge + Stylus LED */}
          <g transform="translate(17 132) rotate(38)">
            <rect
              x="-4"
              y="-3"
              width="12"
              height="20"
              rx="2.5"
              fill="#09090b"
              stroke="#71717a"
              strokeWidth="0.9"
            />
            <rect x="6" y="1" width="6" height="2" rx="1" fill="#d4d4d8" />
            <circle
              cx="2"
              cy="14"
              r="1.6"
              fill={isSpinning ? (side === 'A' ? '#34d399' : '#f9734c') : '#52525b'}
            />
          </g>
        </g>
      </svg>
    </div>
  );
}

const CLEANUP_TRAY_STORAGE_KEY = 'tunesync:libraryAudit:cleanupTray';
const ACTIVE_GROUP_STORAGE_KEY = 'tunesync:libraryAudit:activeGroup';

function readStoredCleanupKeys(): Set<string> {
  try {
    if (typeof window === 'undefined') return new Set();
    const raw = window.localStorage.getItem(CLEANUP_TRAY_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return new Set(parsed.filter((v): v is string => typeof v === 'string'));
    }
  } catch {
    // ignore storage errors
  }
  return new Set();
}

function readStoredActiveGroupId(): string | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage.getItem(ACTIVE_GROUP_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function LibraryAuditPanel({
  accounts,
  rules,
  filtersMeta,
  activePreviewKey,
  previewLoadingKey,
  isPlaying,
  onPlayPreview,
  onStopPreview,
  onNotify,
  onLibraryChanged,
}: Props) {
  const { t, isEn } = useI18n();
  const [scope, setScope] = useState<LibraryAuditScope>('library_cache');
  const [platformFilter, setPlatformFilter] = useState<string>('');
  const [ruleFilter, setRuleFilter] = useState<string>('');
  const [categoryFilter, setCategoryFilter] = useState<CategoryFilter>('ALL');
  const [searchInput, setSearchInput] = useState('');
  const [filtersOpen, setFiltersOpen] = useState(false);

  // Live playlist scan state
  const [liveAccountId, setLiveAccountId] = useState<string>('');
  const [livePlaylists, setLivePlaylists] = useState<PlaylistSummary[]>([]);
  const [loadingLivePlaylists, setLoadingLivePlaylists] = useState(false);
  const [livePlaylistId, setLivePlaylistId] = useState<string>('');

  // Audit result & persistent cleanup crate state (survives page refresh & tab switch)
  const [auditData, setAuditData] = useState<LibraryAuditResponseDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => readStoredCleanupKeys());
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [resetMappings, setResetMappings] = useState(true);
  const [removing, setRemoving] = useState(false);
  const [dismissingGroupId, setDismissingGroupId] = useState<string | null>(null);
  const [restoringDismissed, setRestoringDismissed] = useState(false);

  // Turntable Deck interactive state
  const [activeGroupId, setActiveGroupId] = useState<string | null>(() => readStoredActiveGroupId());
  const [deckBIndex, setDeckBIndex] = useState(0);
  const [activeDeckSide, setActiveDeckSide] = useState<'A' | 'B'>('A');
  const [isSwappingDiscs, setIsSwappingDiscs] = useState(false);
  const queueItemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const queueScrollRef = useRef<HTMLDivElement | null>(null);
  const autoAdvanceTimerRef = useRef<number | null>(null);
  const swapTimerRef = useRef<number | null>(null);
  const prevLoadedGroupIdRef = useRef<string | null>(null);

  // Persist cleanup tray keys to localStorage whenever changed
  useEffect(() => {
    try {
      window.localStorage.setItem(CLEANUP_TRAY_STORAGE_KEY, JSON.stringify([...selectedKeys]));
    } catch {
      // ignore storage quota errors
    }
  }, [selectedKeys]);

  // Persist active deck group across refreshes
  useEffect(() => {
    try {
      if (activeGroupId) {
        window.localStorage.setItem(ACTIVE_GROUP_STORAGE_KEY, activeGroupId);
      }
    } catch {
      // ignore storage errors
    }
  }, [activeGroupId]);

  useEffect(() => {
    return () => {
      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current);
      }
      if (swapTimerRef.current !== null) {
        window.clearTimeout(swapTimerRef.current);
      }
    };
  }, []);

  // Accounts sorted so accounts referenced by sync rules appear first
  const sortedAccounts = useMemo(() => {
    const inRule = new Set<string>();
    for (const r of rules) {
      inRule.add(r.targetAccountId);
      inRule.add(r.sourceAccountId);
    }
    return [...accounts].sort((a, b) => Number(inRule.has(b.id)) - Number(inRule.has(a.id)));
  }, [accounts, rules]);

  useEffect(() => {
    if (!liveAccountId && sortedAccounts.length > 0) {
      setLiveAccountId(sortedAccounts[0]!.id);
    }
  }, [liveAccountId, sortedAccounts]);

  const rulePlaylistIdsForLiveAcc = useMemo(() => {
    const ids = new Set<string>();
    if (!liveAccountId) return ids;
    for (const r of rules) {
      if (r.targetAccountId === liveAccountId) ids.add(r.targetPlaylistId);
      if (r.sourceAccountId === liveAccountId) ids.add(r.sourcePlaylistId);
      for (const s of r.extraSources ?? []) {
        if (s.accountId === liveAccountId) ids.add(s.playlistId);
      }
    }
    return ids;
  }, [rules, liveAccountId]);

  const rulePlaylistIdsRef = useRef<Set<string>>(rulePlaylistIdsForLiveAcc);
  rulePlaylistIdsRef.current = rulePlaylistIdsForLiveAcc;

  const sortedLivePlaylists = useMemo(() => {
    if (rulePlaylistIdsForLiveAcc.size === 0) return livePlaylists;
    return [...livePlaylists].sort(
      (a, b) =>
        Number(rulePlaylistIdsForLiveAcc.has(b.id)) - Number(rulePlaylistIdsForLiveAcc.has(a.id)),
    );
  }, [livePlaylists, rulePlaylistIdsForLiveAcc]);

  // Fetch playlists when user switches to live playlist scope or changes account
  useEffect(() => {
    if (scope !== 'live_playlist' || !liveAccountId) return;
    let cancelled = false;
    setLoadingLivePlaylists(true);
    api
      .getPlaylists(liveAccountId)
      .then((list) => {
        if (cancelled) return;
        setLivePlaylists(list);
        const ruleIds = rulePlaylistIdsRef.current;
        const preferred = list.find((p) => ruleIds.has(p.id))?.id ?? list[0]?.id ?? '';
        setLivePlaylistId((prev) => (prev && list.some((p) => p.id === prev) ? prev : preferred));
      })
      .catch((err) => {
        if (cancelled) return;
        setLivePlaylists([]);
        onNotify(err instanceof Error ? err.message : String(err), true);
      })
      .finally(() => {
        if (!cancelled) setLoadingLivePlaylists(false);
      });
    return () => {
      cancelled = true;
    };
  }, [scope, liveAccountId, onNotify]);

  const activeLivePlaylist = useMemo(
    () => sortedLivePlaylists.find((p) => p.id === livePlaylistId) ?? null,
    [sortedLivePlaylists, livePlaylistId],
  );

  const runScan = useCallback(
    async (opts?: { overrideScope?: LibraryAuditScope }) => {
      const targetScope = opts?.overrideScope ?? scope;
      if (targetScope === 'live_playlist' && (!liveAccountId || !livePlaylistId)) {
        return;
      }
      setLoading(true);
      try {
        const res = await api.getLibraryAudit(
          targetScope === 'live_playlist'
            ? {
                scope: 'live_playlist',
                accountId: liveAccountId,
                playlistId: livePlaylistId,
                playlistName: activeLivePlaylist?.name,
              }
            : {
                scope: 'library_cache',
                platform: (platformFilter || undefined) as Platform | undefined,
                ruleId: ruleFilter || undefined,
              },
        );
        setAuditData(res);
        // Prune stale keys only on an unfiltered full-library scan so queued discs always survive refresh & rescan
        if (targetScope === 'library_cache' && !platformFilter && !ruleFilter) {
          const validKeys = new Set<string>();
          for (const g of res.groups) {
            for (const tr of g.tracks) {
              if (tr.canRemove && tr.accountId && tr.playlistId) {
                validKeys.add(tr.key);
              }
            }
          }
          setSelectedKeys((prev) => {
            let changed = false;
            const next = new Set<string>();
            for (const k of prev) {
              if (validKeys.has(k)) next.add(k);
              else changed = true;
            }
            return changed ? next : prev;
          });
        }
      } catch (err) {
        onNotify(err instanceof Error ? err.message : String(err), true);
      } finally {
        setLoading(false);
      }
    },
    [
      scope,
      liveAccountId,
      livePlaylistId,
      activeLivePlaylist?.name,
      platformFilter,
      ruleFilter,
      onNotify,
    ],
  );

  // Auto-run fast library cache audit whenever cache filters change
  useEffect(() => {
    if (scope === 'library_cache') {
      void runScan({ overrideScope: 'library_cache' });
    }
  }, [scope, platformFilter, ruleFilter, runScan]);

  // Client-side search + category filtering over fetched audit result
  const visibleGroups = useMemo(() => {
    if (!auditData) return [];
    const q = searchInput.trim().toLowerCase();
    return auditData.groups.filter((g) => {
      if (categoryFilter !== 'ALL' && g.category !== categoryFilter) return false;
      if (!q) return true;
      if (
        g.title.toLowerCase().includes(q) ||
        g.summary.toLowerCase().includes(q) ||
        localizeAuditMessage(g.summary, isEn).toLowerCase().includes(q) ||
        (g.playlistName ?? '').toLowerCase().includes(q)
      ) {
        return true;
      }
      return g.tracks.some(
        (tr) =>
          tr.title.toLowerCase().includes(q) ||
          tr.artists.some((a) => a.toLowerCase().includes(q)) ||
          (tr.album ?? '').toLowerCase().includes(q) ||
          (tr.pairedSource?.title ?? '').toLowerCase().includes(q),
      );
    });
  }, [auditData, categoryFilter, searchInput, isEn]);

  // Keep activeGroupId pinned to a valid visible group
  const activeGroupIndex = useMemo(() => {
    if (visibleGroups.length === 0) return -1;
    if (activeGroupId) {
      const idx = visibleGroups.findIndex((g) => g.id === activeGroupId);
      if (idx >= 0) return idx;
    }
    return 0;
  }, [visibleGroups, activeGroupId]);

  const activeGroup = activeGroupIndex >= 0 ? visibleGroups[activeGroupIndex]! : null;

  useEffect(() => {
    setDeckBIndex(0);
    if (activeGroup?.id && prevLoadedGroupIdRef.current && prevLoadedGroupIdRef.current !== activeGroup.id) {
      onStopPreview?.();
      setIsSwappingDiscs(true);
      if (swapTimerRef.current !== null) {
        window.clearTimeout(swapTimerRef.current);
      }
      swapTimerRef.current = window.setTimeout(() => {
        setIsSwappingDiscs(false);
      }, 320);
    }
    prevLoadedGroupIdRef.current = activeGroup?.id ?? null;
  }, [activeGroup?.id, onStopPreview]);

  // Keep bottom queue card scrolled into view smoothly
  useEffect(() => {
    if (!activeGroup) return;
    const node = queueItemRefs.current.get(activeGroup.id);
    if (node) {
      node.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
    }
  }, [activeGroup?.id]);

  // Translate vertical mouse wheel into horizontal scrolling on the bottom vinyl queue strip
  useEffect(() => {
    const el = queueScrollRef.current;
    if (!el) return;
    const handleWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && e.deltaY !== 0) {
        e.preventDefault();
        el.scrollLeft += e.deltaY;
      }
    };
    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [visibleGroups.length, loading]);

  const activeDecks = useMemo(() => {
    if (!activeGroup) {
      return { deckA: null, deckB: null, deckBCandidates: [], isMappingPair: false };
    }
    return resolveGroupDecks(activeGroup, deckBIndex);
  }, [activeGroup, deckBIndex]);

  // Sync crossfader side if user clicks play directly on a deck
  const deckAPlaying = Boolean(
    activeDecks.deckA && activePreviewKey === activeDecks.deckA.cacheKey && isPlaying,
  );
  const deckBPlaying = Boolean(
    activeDecks.deckB && activePreviewKey === activeDecks.deckB.cacheKey && isPlaying,
  );
  const deckALoading = Boolean(
    activeDecks.deckA && previewLoadingKey === activeDecks.deckA.cacheKey,
  );
  const deckBLoading = Boolean(
    activeDecks.deckB && previewLoadingKey === activeDecks.deckB.cacheKey,
  );

  useEffect(() => {
    if (deckAPlaying) setActiveDeckSide('A');
    else if (deckBPlaying) setActiveDeckSide('B');
  }, [deckAPlaying, deckBPlaying]);

  // Lookup all removable tracks & their parent group ID across the full audit snapshot (so crate survives filter changes)
  const { removableTrackMap, trackGroupIdMap } = useMemo(() => {
    const tMap = new Map<string, LibraryAuditTrackDto>();
    const gMap = new Map<string, string>();
    for (const g of auditData?.groups ?? []) {
      for (const tr of g.tracks) {
        if (tr.canRemove && tr.accountId && tr.playlistId) {
          tMap.set(tr.key, tr);
          gMap.set(tr.key, g.id);
        }
      }
    }
    return { removableTrackMap: tMap, trackGroupIdMap: gMap };
  }, [auditData]);

  const suggestedRemovableKeys = useMemo(() => {
    const keys: string[] = [];
    for (const g of visibleGroups) {
      for (const tr of g.tracks) {
        if (tr.canRemove && tr.accountId && tr.playlistId && tr.recommendedAction === 'REMOVE') {
          keys.push(tr.key);
        }
      }
    }
    return keys;
  }, [visibleGroups]);

  const queuedCrateTracks = useMemo(() => {
    const list: Array<{ track: LibraryAuditTrackDto; groupId: string | undefined }> = [];
    for (const k of selectedKeys) {
      const tr = removableTrackMap.get(k);
      if (tr) {
        list.push({ track: tr, groupId: trackGroupIdMap.get(k) });
      }
    }
    return list;
  }, [selectedKeys, removableTrackMap, trackGroupIdMap]);

  const selectedRemovableCount = queuedCrateTracks.length;

  const navigateGroup = useCallback(
    (delta: number) => {
      if (visibleGroups.length <= 1) return;
      const nextIdx = (activeGroupIndex + delta + visibleGroups.length) % visibleGroups.length;
      setActiveGroupId(visibleGroups[nextIdx]!.id);
    },
    [visibleGroups, activeGroupIndex],
  );

  // Keyboard navigation: Left / Right switches pairs
  useEffect(() => {
    if (visibleGroups.length === 0 || confirmOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        navigateGroup(-1);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        navigateGroup(1);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [visibleGroups.length, confirmOpen, navigateGroup]);

  const toggleSelectKey = (key: string, opts?: { autoAdvance?: boolean }) => {
    let becameSelected = false;
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
        becameSelected = true;
      }
      return next;
    });

    if (opts?.autoAdvance && becameSelected && visibleGroups.length > 1) {
      if (autoAdvanceTimerRef.current !== null) {
        window.clearTimeout(autoAdvanceTimerRef.current);
      }
      autoAdvanceTimerRef.current = window.setTimeout(() => {
        if (activeGroupIndex >= 0 && activeGroupIndex + 1 < visibleGroups.length) {
          setActiveGroupId(visibleGroups[activeGroupIndex + 1]!.id);
        }
      }, 360);
    }
  };

  const handleSelectAllSuggested = () => {
    setSelectedKeys(new Set(suggestedRemovableKeys));
  };

  const handleClearSelection = () => {
    setSelectedKeys(new Set());
  };

  const handlePlaySide = (side: 'A' | 'B') => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    const slot = side === 'A' ? activeDecks.deckA : activeDecks.deckB;
    if (!slot) return;
    setActiveDeckSide(side);
    onPlayPreview(slot.libraryDto);
  };

  // Physical pointer drag-vinyl-off-platter-to-crate interaction
  const crateRef = useRef<HTMLElement | null>(null);
  const dragGhostOuterRef = useRef<HTMLDivElement | null>(null);
  const dragGhostInnerRef = useRef<HTMLDivElement | null>(null);
  const activeDragCleanupRef = useRef<(() => void) | null>(null);
  const suppressNextClickRef = useRef(false);
  const [dragVinyl, setDragVinyl] = useState<{
    side: 'A' | 'B';
    slot: DeckSlot;
    initialX: number;
    initialY: number;
    overCrate: boolean;
  } | null>(null);

  // Progressive rendering limits for horizontal pair queue & crate list
  const [groupsRenderLimit, setGroupsRenderLimit] = useState(36);
  const [crateRenderLimit, setCrateRenderLimit] = useState(60);
  const groupsLoadMoreRef = useRef<HTMLDivElement | null>(null);
  const crateScrollRef = useRef<HTMLDivElement | null>(null);
  const crateLoadMoreRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setGroupsRenderLimit(36);
  }, [categoryFilter, searchInput, scope, platformFilter, ruleFilter, livePlaylistId]);

  useEffect(() => {
    if (activeGroupIndex >= groupsRenderLimit) {
      setGroupsRenderLimit(activeGroupIndex + 12);
    }
  }, [activeGroupIndex, groupsRenderLimit]);

  const hasMoreGroups = visibleGroups.length > groupsRenderLimit;
  useEffect(() => {
    if (!hasMoreGroups) return;
    const sentinel = groupsLoadMoreRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setGroupsRenderLimit((n) => n + 36);
        }
      },
      { root: queueScrollRef.current, rootMargin: '200px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreGroups, groupsRenderLimit]);

  const hasMoreCrateTracks = queuedCrateTracks.length > crateRenderLimit;
  useEffect(() => {
    if (!hasMoreCrateTracks) return;
    const sentinel = crateLoadMoreRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setCrateRenderLimit((n) => n + 60);
        }
      },
      { root: crateScrollRef.current, rootMargin: '160px' },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMoreCrateTracks, crateRenderLimit]);

  // Ensure active pointer listeners & userSelect are cleaned up on unmount
  useEffect(() => {
    return () => {
      activeDragCleanupRef.current?.();
      activeDragCleanupRef.current = null;
    };
  }, []);

  const toggleSelectKeyRef = useRef(toggleSelectKey);
  toggleSelectKeyRef.current = toggleSelectKey;
  const onStopPreviewRef = useRef(onStopPreview);
  onStopPreviewRef.current = onStopPreview;

  const startVinylDrag = useCallback(
    (side: 'A' | 'B', slot: DeckSlot | null, isAlreadyEjected: boolean) =>
      (e: ReactPointerEvent<HTMLButtonElement>) => {
        if (!slot || !slot.canRemove || isAlreadyEjected) return;
        if (e.button !== 0) return;

        // Clean up any prior dangling drag listeners before starting a new drag
        activeDragCleanupRef.current?.();

        const startX = e.clientX;
        const startY = e.clientY;
        let lastX = startX;
        let dragging = false;
        let lastOverCrate = false;

        // Cache crate drop-zone rect once on pointerdown to avoid layout thrashing on pointermove
        const cachedCrateRect = crateRef.current?.getBoundingClientRect() ?? null;
        const checkOverCrate = (cx: number, cy: number): boolean => {
          const rect = cachedCrateRect ?? crateRef.current?.getBoundingClientRect();
          if (!rect) return false;
          const pad = 32;
          return (
            cx >= rect.left - pad &&
            cx <= rect.right + pad &&
            cy >= rect.top - pad &&
            cy <= rect.bottom + pad
          );
        };

        const handlePointerMove = (ev: PointerEvent) => {
          const dist = Math.hypot(ev.clientX - startX, ev.clientY - startY);
          if (!dragging) {
            if (dist < 8) return;
            dragging = true;
            suppressNextClickRef.current = true;
            document.body.style.userSelect = 'none';
            onStopPreviewRef.current?.();
            lastOverCrate = checkOverCrate(ev.clientX, ev.clientY);
            setDragVinyl({
              side,
              slot,
              initialX: ev.clientX,
              initialY: ev.clientY,
              overCrate: lastOverCrate,
            });
            lastX = ev.clientX;
            return;
          }

          const vx = ev.clientX - lastX;
          lastX = ev.clientX;
          const tilt = Math.max(-16, Math.min(16, vx * 0.45));
          const overCrate = checkOverCrate(ev.clientX, ev.clientY);

          if (dragGhostOuterRef.current) {
            dragGhostOuterRef.current.style.transform = `translate3d(${ev.clientX - 86}px, ${ev.clientY - 86}px, 0)`;
          }
          if (dragGhostInnerRef.current) {
            dragGhostInnerRef.current.style.transform = `scale(${overCrate ? 0.64 : 0.92}) rotate(${overCrate ? -8 : tilt}deg)`;
          }

          // Only update React state when crossing the crate drop-zone boundary
          if (overCrate !== lastOverCrate) {
            lastOverCrate = overCrate;
            setDragVinyl((prev) => (prev && prev.overCrate !== overCrate ? { ...prev, overCrate } : prev));
          }
        };

        const cleanup = () => {
          window.removeEventListener('pointermove', handlePointerMove);
          window.removeEventListener('pointerup', handlePointerUp);
          window.removeEventListener('pointercancel', handlePointerCancel);
          document.body.style.userSelect = '';
          if (activeDragCleanupRef.current === cleanup) {
            activeDragCleanupRef.current = null;
          }
        };
        activeDragCleanupRef.current = cleanup;

        const handlePointerUp = (ev: PointerEvent) => {
          cleanup();
          if (dragging) {
            const droppedInCrate = checkOverCrate(ev.clientX, ev.clientY);
            setDragVinyl(null);
            if (droppedInCrate) {
              toggleSelectKeyRef.current(slot.key, { autoAdvance: true });
            }
            window.setTimeout(() => {
              suppressNextClickRef.current = false;
            }, 60);
          }
        };

        const handlePointerCancel = () => {
          cleanup();
          if (dragging) {
            setDragVinyl(null);
            window.setTimeout(() => {
              suppressNextClickRef.current = false;
            }, 60);
          }
        };

        window.addEventListener('pointermove', handlePointerMove);
        window.addEventListener('pointerup', handlePointerUp);
        window.addEventListener('pointercancel', handlePointerCancel);
      },
    [],
  );

  const handleSwitchCrossfader = (side: 'A' | 'B') => {
    const targetSlot = side === 'A' ? activeDecks.deckA : activeDecks.deckB;
    if (!targetSlot) return;
    const wasPlayingOther = (side === 'A' && deckBPlaying) || (side === 'B' && deckAPlaying);
    setActiveDeckSide(side);
    if (wasPlayingOther) {
      onPlayPreview(targetSlot.libraryDto);
    }
  };

  const handleCenterPlay = () => {
    const preferredSlot =
      activeDeckSide === 'A'
        ? activeDecks.deckA ?? activeDecks.deckB
        : activeDecks.deckB ?? activeDecks.deckA;
    if (!preferredSlot) return;
    onPlayPreview(preferredSlot.libraryDto);
  };

  const handleConfirmRemove = async () => {
    const items: LibraryAuditRemoveItem[] = [];
    for (const key of selectedKeys) {
      const tr = removableTrackMap.get(key);
      if (!tr || !tr.accountId || !tr.playlistId) continue;
      items.push({
        accountId: tr.accountId,
        playlistId: tr.playlistId,
        platform: tr.platform,
        trackId: tr.trackId,
        ruleId: tr.ruleId,
        mappingId: tr.mappingId,
      });
    }
    if (items.length === 0) return;

    setRemoving(true);
    try {
      const res = await api.removeLibraryAuditItems({ items, resetMappings });
      const failedTrackIds = new Set(res.failedItems.map((f) => `${f.platform}:${f.trackId}`));
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        for (const key of selectedKeys) {
          const tr = removableTrackMap.get(key);
          if (!tr) continue;
          if (!failedTrackIds.has(`${tr.platform}:${tr.trackId}`)) {
            next.delete(key);
          }
        }
        return next;
      });
      setConfirmOpen(false);
      await runScan();
      await onLibraryChanged?.();
      if (res.failedItems.length > 0) {
        onNotify(
          t('library.audit.removePartialToast', {
            removed: res.removedCount,
            failed: res.failedItems.length,
            error: res.failedItems[0]?.error ?? '',
          }),
          true,
        );
      } else {
        onNotify(
          t('library.audit.removeSuccessToast', {
            removed: res.removedCount,
            reset: res.resetMappingsCount,
          }),
        );
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setRemoving(false);
    }
  };

  const handleDismissGroup = async (group: LibraryAuditGroupDto) => {
    setDismissingGroupId(group.id);
    try {
      const tr = group.tracks[0];
      const hasArtistMismatchFlag =
        group.category === 'MAPPING_MISMATCH' &&
        Boolean(tr?.flags.some((f) => localizeAuditMessage(f, true).startsWith('Artist mismatch')));
      const srcArtist = tr?.pairedSource?.artists[0]?.trim();
      const tgtArtist = tr?.artists[0]?.trim();
      const learnArtistAlias =
        hasArtistMismatchFlag && srcArtist && tgtArtist && srcArtist !== tgtArtist
          ? { sourceArtist: srcArtist, targetArtist: tgtArtist }
          : undefined;

      const res = await api.dismissLibraryAuditGroups({
        groupIds: [group.id],
        ...(learnArtistAlias ? { learnArtistAlias } : {}),
      });
      setSelectedKeys((prev) => {
        const next = new Set(prev);
        for (const tItem of group.tracks) next.delete(tItem.key);
        return next;
      });
      await runScan();
      if (res.learnedAlias && learnArtistAlias) {
        onNotify(
          t('library.audit.confirmedAndLearnedToast', {
            source: learnArtistAlias.sourceArtist,
            target: learnArtistAlias.targetArtist,
          }),
        );
      } else {
        onNotify(
          group.category === 'MAPPING_MISMATCH'
            ? t('library.audit.confirmedNoIssueToast')
            : t('library.audit.dismissedToast'),
        );
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setDismissingGroupId(null);
    }
  };

  const handleRestoreAllDismissed = async () => {
    setRestoringDismissed(true);
    try {
      await api.restoreLibraryAuditDismissed();
      await runScan();
      onNotify(t('library.audit.restoredDismissedToast'));
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setRestoringDismissed(false);
    }
  };

  const platformOptions: SelectOption[] = useMemo(() => {
    const opts: SelectOption[] = [{ value: '', label: t('common.allPlatforms') }];
    for (const p of filtersMeta?.platforms ?? []) {
      opts.push({
        value: p.platform,
        label: getPlatformLabel(p.platform, isEn),
        icon: <PlatformLogo platform={p.platform} className="size-3.5" />,
        badge: String(p.count),
      });
    }
    return opts;
  }, [filtersMeta, isEn, t]);

  const ruleOptions: SelectOption[] = useMemo(() => {
    const opts: SelectOption[] = [{ value: '', label: t('library.allRulesPlaylists') }];
    for (const r of filtersMeta?.rules ?? []) {
      opts.push({
        value: r.id,
        label: r.name,
        icon: <PlatformLogo platform={r.targetPlatform} className="size-3.5" />,
        badge: String(r.trackCount),
      });
    }
    return opts;
  }, [filtersMeta, t]);

  const liveAccountOptions: SelectOption[] = useMemo(
    () =>
      sortedAccounts.map((acc) => ({
        value: acc.id,
        label: acc.displayName,
        icon: <PlatformLogo platform={acc.platform} className="size-4" />,
      })),
    [sortedAccounts],
  );

  const livePlaylistOptions: SelectOption[] = useMemo(
    () =>
      sortedLivePlaylists.map((pl) => {
        const inRule = rulePlaylistIdsForLiveAcc.has(pl.id);
        const countStr = typeof pl.trackCount === 'number' ? String(pl.trackCount) : undefined;
        const badge = inRule
          ? countStr
            ? `${t('library.audit.inRuleBadge')} · ${countStr}`
            : t('library.audit.inRuleBadge')
          : countStr;
        return { value: pl.id, label: pl.name, badge };
      }),
    [sortedLivePlaylists, rulePlaylistIdsForLiveAcc, t],
  );

  const getCategoryLabel = (cat: LibraryAuditCategory) => {
    switch (cat) {
      case 'EXACT_DUPLICATE':
        return { label: t('library.audit.catExact'), cls: 'text-[#c94a22] dark:text-[#ee8358]' };
      case 'MAPPING_MISMATCH':
        return { label: t('library.audit.catMismatch'), cls: 'text-[#141413] dark:text-zinc-200' };
      case 'SUSPECT_COVER_SPAM':
        return { label: t('library.audit.catSuspect'), cls: 'text-[#141413] dark:text-zinc-200' };
      case 'SIMILAR_VARIANT':
        return { label: t('library.audit.catSimilar'), cls: 'text-stone-500 dark:text-zinc-400' };
    }
  };

  const getVersionText = (version?: TrackVersionType): string | null => {
    if (!version || version === 'UNKNOWN') return null;
    return t(`badges.version.${version}` as TranslationKey);
  };

  // Real computed comparison summary between Deck A & Deck B
  const deckCompareNote = useMemo(() => {
    if (!activeGroup) return '';
    const { deckA, deckB } = activeDecks;
    const rawFlags = (deckB?.flags ?? []).filter((raw) => {
      if (activeGroup.category === 'EXACT_DUPLICATE' && deckB?.recommendedAction === 'REMOVE') {
        if (localizeAuditMessage(raw, true).toLowerCase().includes('duplicate')) return false;
      }
      return true;
    });
    if (rawFlags.length > 0) {
      return rawFlags.map((f) => localizeAuditMessage(f, isEn)).join(' · ');
    }
    if (deckA && deckB) {
      const diffSec =
        deckA.durationMs && deckB.durationMs
          ? Math.round(Math.abs(deckA.durationMs - deckB.durationMs) / 1000)
          : 0;
      if (diffSec >= 2) {
        return t('library.audit.deckCompareDurationDiff', { sec: diffSec });
      }
      const albA = (deckA.album ?? '').trim().toLowerCase();
      const albB = (deckB.album ?? '').trim().toLowerCase();
      if (albA && albB && albA !== albB) {
        return t('library.audit.deckCompareSameDuration');
      }
    }
    return activeGroup.category === 'EXACT_DUPLICATE'
      ? t('library.audit.deckCompareExact')
      : localizeAuditMessage(activeGroup.summary, isEn);
  }, [activeGroup, activeDecks, isEn, t]);

  const activeFilterCount =
    (scope === 'library_cache' ? Number(Boolean(platformFilter)) + Number(Boolean(ruleFilter)) : 0) +
    Number(Boolean(searchInput.trim()));
  const showFilterDrawer = filtersOpen || scope === 'live_playlist';

  const anyDeckPlaying = deckAPlaying || deckBPlaying;
  const anyDeckLoading = deckALoading || deckBLoading;

  const deckAEjected = Boolean(activeDecks.deckA && selectedKeys.has(activeDecks.deckA.key));
  const deckBEjected = Boolean(activeDecks.deckB && selectedKeys.has(activeDecks.deckB.key));

  return (
    <div className="space-y-4">
      {/* Compact Single-Row Floating Control Bar */}
      <section className="rounded-2xl bg-white dark:bg-zinc-900 border border-stone-200/85 dark:border-zinc-800 shadow-[0_1px_4px_rgba(20,20,19,0.03)] overflow-hidden">
        <div className="px-3.5 sm:px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5">
          {/* Left: Scope Switch + Filter Drawer Toggle + Inline Category Counts */}
          <div className="flex flex-wrap items-center gap-2">
            <SegmentedControl
              value={scope}
              onChange={(next) => {
                setScope(next);
                setCategoryFilter('ALL');
                if (next === 'live_playlist') {
                  setAuditData(null);
                  setFiltersOpen(true);
                }
              }}
              options={[
                { value: 'library_cache', label: t('library.audit.scopeCacheShort') },
                { value: 'live_playlist', label: t('library.audit.scopeLiveShort') },
              ]}
            />

            {scope === 'library_cache' && (
              <button
                type="button"
                onClick={() => setFiltersOpen((v) => !v)}
                className={cn(
                  'inline-flex items-center gap-1.5 h-8 px-2.5 rounded-lg text-xs font-medium border transition-colors cursor-pointer',
                  filtersOpen || activeFilterCount > 0
                    ? 'border-[#141413] text-[#141413] bg-stone-50 dark:border-zinc-300 dark:text-zinc-100 dark:bg-zinc-800'
                    : 'border-stone-200/85 text-stone-600 bg-white hover:border-stone-400 dark:border-zinc-800 dark:text-zinc-400 dark:bg-zinc-900',
                )}
              >
                <SlidersHorizontal className="size-3.5" aria-hidden="true" />
                <span>{t('library.audit.filterToggle')}</span>
                {activeFilterCount > 0 && (
                  <span className="size-4 rounded-full bg-[#c94a22] text-white text-[10px] font-mono grid place-items-center">
                    {activeFilterCount}
                  </span>
                )}
              </button>
            )}

            {auditData && (
              <div className="flex flex-wrap items-center gap-1 pl-1">
                {(
                  [
                    { id: 'ALL', label: t('library.audit.catAll'), count: auditData.counts.totalGroups },
                    {
                      id: 'EXACT_DUPLICATE',
                      label: t('library.audit.catExact'),
                      count: auditData.counts.exactDuplicate,
                    },
                    {
                      id: 'MAPPING_MISMATCH',
                      label: t('library.audit.catMismatch'),
                      count: auditData.counts.mappingMismatch,
                    },
                    {
                      id: 'SUSPECT_COVER_SPAM',
                      label: t('library.audit.catSuspect'),
                      count: auditData.counts.suspectCoverSpam,
                    },
                    {
                      id: 'SIMILAR_VARIANT',
                      label: t('library.audit.catSimilar'),
                      count: auditData.counts.similarVariant,
                    },
                  ] as const
                )
                  .filter((tab) => tab.id === 'ALL' || tab.count > 0 || categoryFilter === tab.id)
                  .map((tab) => {
                    const active = categoryFilter === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        onClick={() => setCategoryFilter(tab.id)}
                        className={cn(
                          'inline-flex items-center gap-1 h-7 px-2.5 rounded-full text-xs transition-colors cursor-pointer',
                          active
                            ? 'bg-[#141413] text-white font-medium dark:bg-zinc-100 dark:text-zinc-900'
                            : 'text-stone-500 hover:text-[#141413] hover:bg-stone-100/80 dark:text-zinc-400 dark:hover:text-zinc-200 dark:hover:bg-zinc-800/70',
                        )}
                      >
                        <span>{tab.label}</span>
                        <span
                          className={cn(
                            'font-mono text-[11px] tabular-nums',
                            active ? 'text-stone-300 dark:text-zinc-600' : 'text-stone-400 dark:text-zinc-500',
                          )}
                        >
                          {tab.count}
                        </span>
                      </button>
                    );
                  })}
              </div>
            )}
          </div>

          {/* Right: Refresh + Quick Eject / Remove Tray CTA */}
          <div className="flex items-center gap-2 shrink-0 flex-wrap">
            {scope === 'library_cache' && (
              <button
                type="button"
                disabled={loading}
                onClick={() => void runScan({ overrideScope: 'library_cache' })}
                title={t('library.audit.rescan')}
                aria-label={t('library.audit.rescan')}
                className="size-8 rounded-lg border border-stone-200/85 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-stone-500 hover:text-[#141413] hover:border-stone-400 dark:text-zinc-400 dark:hover:text-zinc-200 grid place-items-center transition-colors cursor-pointer disabled:opacity-45"
              >
                <RefreshCw className={cn('size-3.5', loading && 'animate-spin')} aria-hidden="true" />
              </button>
            )}

            {selectedRemovableCount > 0 ? (
              <>
                <button
                  type="button"
                  onClick={handleClearSelection}
                  className="text-xs font-medium text-stone-400 hover:text-[#141413] dark:text-zinc-500 dark:hover:text-zinc-200 px-1.5 transition-colors cursor-pointer"
                >
                  {t('library.audit.clearSelection')}
                </button>
                <Button variant="danger" size="sm" onClick={() => setConfirmOpen(true)}>
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  {t('library.audit.cleanupTrayBtn', { count: selectedRemovableCount })}
                </Button>
              </>
            ) : (
              suggestedRemovableKeys.length > 0 && (
                <Button variant="primary" size="sm" onClick={handleSelectAllSuggested}>
                  <Trash2 className="size-3.5" aria-hidden="true" />
                  {t('library.audit.queueAllSuggestedBtn', { count: suggestedRemovableKeys.length })}
                </Button>
              )
            )}
          </div>
        </div>

        {/* Collapsible Secondary Filter / Live Playlist Row */}
        {showFilterDrawer && (
          <div className="px-3.5 sm:px-4 py-3 border-t border-stone-100 dark:border-zinc-800/80 bg-stone-50/50 dark:bg-zinc-950/35 space-y-2.5">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-12 gap-2.5 items-center">
              {scope === 'library_cache' ? (
                <>
                  <div className="lg:col-span-3">
                    <Select
                      size="sm"
                      value={platformFilter}
                      options={platformOptions}
                      placeholder={t('common.allPlatforms')}
                      onValueChange={setPlatformFilter}
                    />
                  </div>
                  <div className="lg:col-span-4">
                    <Select
                      size="sm"
                      value={ruleFilter}
                      options={ruleOptions}
                      placeholder={t('library.allRulesPlaylists')}
                      onValueChange={setRuleFilter}
                    />
                  </div>
                </>
              ) : (
                <>
                  <div className="lg:col-span-3">
                    <Select
                      size="sm"
                      value={liveAccountId}
                      options={liveAccountOptions}
                      placeholder={t('library.audit.selectAccount')}
                      onValueChange={(val) => {
                        setLiveAccountId(val);
                        setLivePlaylistId('');
                        setAuditData(null);
                      }}
                    />
                  </div>
                  <div className="lg:col-span-4">
                    <Select
                      size="sm"
                      value={livePlaylistId}
                      disabled={loadingLivePlaylists || livePlaylists.length === 0}
                      options={
                        livePlaylists.length > 0
                          ? livePlaylistOptions
                          : [
                              {
                                value: '',
                                label: loadingLivePlaylists
                                  ? t('library.audit.loadingPlaylists')
                                  : t('library.audit.noPlaylists'),
                              },
                            ]
                      }
                      placeholder={t('library.audit.selectPlaylist')}
                      onValueChange={setLivePlaylistId}
                    />
                  </div>
                </>
              )}

              <div
                className={cn(
                  'relative',
                  scope === 'live_playlist' ? 'sm:col-span-2 lg:col-span-3' : 'sm:col-span-2 lg:col-span-5',
                )}
              >
                <Search
                  className="size-3.5 text-stone-400 dark:text-zinc-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
                  aria-hidden="true"
                />
                <Input
                  size="sm"
                  value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  placeholder={t('library.audit.searchPlaceholder')}
                  className="pl-8 pr-8 rounded-full"
                />
                {searchInput && (
                  <button
                    type="button"
                    onClick={() => setSearchInput('')}
                    aria-label={t('library.clearSearch')}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-stone-400 hover:text-stone-700 dark:text-zinc-500 dark:hover:text-zinc-300 cursor-pointer"
                  >
                    <X className="size-3.5" />
                  </button>
                )}
              </div>

              {scope === 'live_playlist' && (
                <div className="lg:col-span-2 flex justify-end">
                  <Button
                    variant="primary"
                    size="sm"
                    className="w-full"
                    loading={loading}
                    disabled={!liveAccountId || !livePlaylistId}
                    onClick={() => void runScan({ overrideScope: 'live_playlist' })}
                  >
                    {!loading && <ScanSearch className="size-3.5" aria-hidden="true" />}
                    {t('library.audit.startLiveScan')}
                  </Button>
                </div>
              )}
            </div>

            {auditData && (auditData.dismissedCount ?? 0) > 0 && (
              <div className="flex items-center justify-end gap-2 text-[11.5px] text-stone-500 dark:text-zinc-400">
                <span>
                  {t('library.audit.dismissedCountLabel', {
                    count: auditData.dismissedCount ?? 0,
                  })}
                </span>
                <button
                  type="button"
                  disabled={restoringDismissed}
                  onClick={() => void handleRestoreAllDismissed()}
                  className="inline-flex items-center gap-1 text-[#c94a22] dark:text-[#ee8358] hover:underline font-medium cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw className="size-3" />
                  {t('library.audit.restoreDismissedBtn')}
                </button>
              </div>
            )}
          </div>
        )}
      </section>

      {/* Main Content Stage */}
      {loading ? (
        <section className="rounded-[28px] bg-white dark:bg-zinc-900 border border-stone-200/85 dark:border-zinc-800 p-16">
          <div className="flex flex-col items-center justify-center gap-2.5 text-stone-500 dark:text-zinc-400">
            <Loader2 className="size-6 animate-spin text-[#c94a22]" />
            <span className="text-xs">{t('library.audit.loading')}</span>
          </div>
        </section>
      ) : !auditData && scope === 'live_playlist' ? (
        <section className="rounded-[28px] bg-white dark:bg-zinc-900 border border-stone-200/85 dark:border-zinc-800 p-10">
          <EmptyState
            illustration={<LibraryShelfEmblem />}
            title={t('library.audit.emptyNeedPlaylistTitle')}
            description={t('library.audit.emptyNeedPlaylistDesc')}
            action={
              <Button
                variant="primary"
                size="sm"
                disabled={!liveAccountId || !livePlaylistId}
                onClick={() => void runScan({ overrideScope: 'live_playlist' })}
              >
                <ScanSearch className="size-3.5" aria-hidden="true" />
                {t('library.audit.startLiveScan')}
              </Button>
            }
          />
        </section>
      ) : visibleGroups.length === 0 || !activeGroup ? (
        <section className="rounded-[28px] bg-white dark:bg-zinc-900 border border-stone-200/85 dark:border-zinc-800 p-10">
          <EmptyState
            illustration={<HealthyLibraryEmblem />}
            title={t('library.audit.emptyCleanTitle')}
            description={t('library.audit.emptyCleanDesc')}
          />
        </section>
      ) : (
        <div className="grid grid-cols-1 xl:grid-cols-[minmax(0,1fr)_278px] gap-4 items-start">
          {/* LEFT MAIN STAGE: Dark DJ Turntable Deck + Bottom Sandwiched Vinyl Queue */}
          <div className="min-w-0 space-y-4">
          {/* HERO: Matte Anodized Dark Aluminum Dual DJ Turntable Hardware Deck */}
          <section className="relative rounded-[28px] bg-gradient-to-b from-[#202024] via-[#18181c] to-[#121215] border border-white/[0.08] ring-1 ring-black/50 shadow-[0_22px_54px_rgba(14,14,18,0.24),inset_0_1px_0_rgba(255,255,255,0.09)] px-5 sm:px-7 pt-5 pb-7 overflow-hidden text-zinc-100">
            {/* Subtle top brushed-metal specular rim */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-10 top-0 h-px bg-gradient-to-r from-transparent via-white/20 to-transparent"
            />
            {/* 4 Machined Titanium Corner Screw Recesses */}
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-3.5 left-3.5 size-[7px] rounded-full bg-[#2a2a30] border border-black/60 shadow-[inset_0_1px_2px_rgba(255,255,255,0.16)]"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute top-3.5 right-3.5 size-[7px] rounded-full bg-[#2a2a30] border border-black/60 shadow-[inset_0_1px_2px_rgba(255,255,255,0.16)]"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute bottom-3.5 left-3.5 size-[7px] rounded-full bg-[#2a2a30] border border-black/60 shadow-[inset_0_1px_2px_rgba(255,255,255,0.16)]"
            />
            <span
              aria-hidden="true"
              className="pointer-events-none absolute bottom-3.5 right-3.5 size-[7px] rounded-full bg-[#2a2a30] border border-black/60 shadow-[inset_0_1px_2px_rgba(255,255,255,0.16)]"
            />

            {/* Top Hardware Telemetry Strip */}
            <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-white/[0.07]">
              <div className="flex items-center gap-2.5 text-xs min-w-0">
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-2 rounded-full shrink-0 transition-all',
                    anyDeckPlaying
                      ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.8)]'
                      : 'bg-emerald-500/55 shadow-[0_0_5px_rgba(16,185,129,0.35)]',
                  )}
                />
                <span className="font-mono font-semibold tabular-nums text-zinc-100">
                  {String(activeGroupIndex + 1).padStart(2, '0')} /{' '}
                  {String(visibleGroups.length).padStart(2, '0')}
                </span>
                <span className="text-zinc-600">·</span>
                <span
                  className={cn(
                    'font-semibold shrink-0',
                    activeGroup.category === 'EXACT_DUPLICATE'
                      ? 'text-[#f9734c]'
                      : activeGroup.category === 'SIMILAR_VARIANT'
                        ? 'text-zinc-400'
                        : 'text-amber-400',
                  )}
                >
                  {getCategoryLabel(activeGroup.category).label}
                </span>
                <span className="text-zinc-600">·</span>
                <span className="inline-flex items-center gap-1.5 text-zinc-300 min-w-0">
                  <PlatformLogo platform={activeGroup.platform} className="size-3.5 shrink-0" />
                  <span className="truncate">
                    {activeGroup.playlistName || getPlatformLabel(activeGroup.platform, isEn)}
                  </span>
                </span>
              </div>

              <div className="flex items-center gap-3 shrink-0">
                <span className="hidden md:inline text-[11px] font-mono text-zinc-500">
                  {t('library.audit.deckAuditionHint')}
                </span>
                <span
                  aria-hidden="true"
                  className="hidden md:inline-block h-3.5 w-px bg-white/[0.08]"
                />
                <button
                  type="button"
                  disabled={dismissingGroupId === activeGroup.id}
                  onClick={() => void handleDismissGroup(activeGroup)}
                  className="inline-flex items-center gap-1.5 h-7 px-2.5 rounded-[6px] text-[11.5px] font-medium text-zinc-300 hover:text-white bg-gradient-to-b from-[#292930] to-[#1d1d22] hover:from-[#313139] hover:to-[#23232a] border border-white/[0.09] shadow-[0_2px_0_#0a0a0c,inset_0_1px_0_rgba(255,255,255,0.1)] active:translate-y-[1px] active:shadow-[0_1px_0_#0a0a0c] transition-all cursor-pointer disabled:opacity-50"
                >
                  {dismissingGroupId === activeGroup.id ? (
                    <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                  ) : (
                    <span
                      aria-hidden="true"
                      className="size-1.5 rounded-full bg-zinc-500"
                    />
                  )}
                  <span>
                    {activeGroup.category === 'MAPPING_MISMATCH'
                      ? t('library.audit.confirmNoIssueBtn')
                      : t('library.audit.dismissGroupBtn')}
                  </span>
                </button>
              </div>
            </div>

            {/* Dual Turntable 3-Column DJ Hardware Deck */}
            <div className="pt-6 grid grid-cols-1 lg:grid-cols-[minmax(0,1fr)_176px_minmax(0,1fr)] items-center gap-6 lg:gap-3">
              {/* DECK A (LEFT — Master Keep / Paired Source) */}
              <div className="flex flex-col items-center text-center space-y-4 min-w-0">
                <div className="flex items-center justify-center gap-2 text-xs font-semibold tracking-wide text-zinc-200">
                  <span
                    className={cn(
                      'size-1.5 rounded-full transition-all',
                      deckAPlaying
                        ? 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.9)] animate-pulse'
                        : activeDeckSide === 'A'
                          ? 'bg-emerald-400/80'
                          : 'bg-zinc-600',
                    )}
                  />
                  <span>
                    {activeDecks.isMappingPair
                      ? t('library.audit.deckALabelSource')
                      : t('library.audit.deckALabelKeep')}
                  </span>
                </div>

                <TurntablePlatter
                  side="A"
                  slot={activeDecks.deckA}
                  isActiveDeck={activeDeckSide === 'A'}
                  isSpinning={deckAPlaying}
                  isLoading={deckALoading}
                  isEjected={deckAEjected}
                  isSwapping={isSwappingDiscs}
                  isDraggingOut={dragVinyl?.side === 'A'}
                  canDragOut={Boolean(activeDecks.deckA?.canRemove && !deckAEjected)}
                  onClickPlatter={() => handlePlaySide('A')}
                  onPlatterPointerDown={startVinylDrag('A', activeDecks.deckA, deckAEjected)}
                  playTooltip={t('library.play')}
                />

                {activeDecks.deckA ? (
                  <div className="w-full max-w-[300px] space-y-3">
                    <div className="space-y-1">
                      <div className="flex items-center justify-center gap-1.5 min-w-0">
                        <h3
                          className={cn(
                            'text-[15.5px] font-bold truncate',
                            deckAEjected
                              ? 'text-zinc-500 line-through decoration-[#f9734c]/70'
                              : 'text-white',
                          )}
                        >
                          {activeDecks.deckA.title}
                        </h3>
                        {activeDecks.deckA.versionType &&
                          activeDecks.deckA.versionType !== 'UNKNOWN' &&
                          activeDecks.deckA.versionType !== 'STUDIO' && (
                            <span className="text-[10.5px] font-mono text-zinc-400 shrink-0">
                              {getVersionText(activeDecks.deckA.versionType)}
                            </span>
                          )}
                      </div>
                      <p className="text-xs text-zinc-400 truncate">
                        <span>{activeDecks.deckA.artists.join(' / ')}</span>
                        {activeDecks.deckA.album && (
                          <>
                            <span className="mx-1 text-zinc-600">·</span>
                            <span className="font-medium text-zinc-200">
                              {activeDecks.deckA.album}
                            </span>
                          </>
                        )}
                        {activeDecks.deckA.durationMs ? (
                          <span className="font-mono tabular-nums text-zinc-500">
                            {' '}
                            · {formatDuration(activeDecks.deckA.durationMs)}
                          </span>
                        ) : null}
                      </p>
                    </div>

                    <div className="flex items-center justify-center gap-2">
                      {activeDecks.deckA.canRemove ? (
                        <button
                          type="button"
                          onClick={() => toggleSelectKey(activeDecks.deckA!.key)}
                          className={cn(
                            'group/key inline-flex items-center gap-2.5 h-9 px-4 rounded-[8px] text-xs font-medium tracking-wide border transition-all duration-150 cursor-pointer select-none',
                            deckAEjected
                              ? 'bg-[#121215] text-zinc-400 border-white/[0.07] shadow-[inset_0_2px_6px_rgba(0,0,0,0.65)] translate-y-[1px] hover:text-zinc-200'
                              : 'bg-gradient-to-b from-[#2c2c33] to-[#1f1f25] hover:from-[#33333b] hover:to-[#24242b] text-zinc-100 border-white/[0.11] shadow-[0_3px_0_#0a0a0c,0_6px_14px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.12)] active:translate-y-[2px] active:shadow-[0_1px_0_#0a0a0c]',
                          )}
                          title={
                            deckAEjected
                              ? t('library.audit.ejectedBtn')
                              : t('library.audit.toggleRemoveAlt')
                          }
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              'w-1.5 h-3.5 rounded-[2px] transition-all',
                              deckAEjected
                                ? 'bg-[#f9734c]/70 shadow-[0_0_6px_rgba(249,115,76,0.5)]'
                                : 'bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.85)]',
                            )}
                          />
                          <span>
                            {deckAEjected
                              ? t('library.audit.ejectedBtn')
                              : t('library.audit.keepThisBtn')}
                          </span>
                        </button>
                      ) : (
                        <span className="inline-flex items-center gap-2 h-9 px-3.5 rounded-[8px] text-xs font-medium bg-[#141418] border border-white/[0.08] text-zinc-300 shadow-[inset_0_1px_4px_rgba(0,0,0,0.55)]">
                          <PlatformLogo platform={activeDecks.deckA.platform} className="size-3.5" />
                          <span>{getPlatformLabel(activeDecks.deckA.platform, isEn)}</span>
                        </span>
                      )}

                      {!activeDecks.deckA.isPairedSource && (
                        <div className="[&_a]:text-zinc-500 [&_a:hover]:text-zinc-200 [&_a:hover]:bg-white/[0.08]">
                          <TrackOpenLinks
                            compact
                            track={{
                              platform: activeDecks.deckA.platform,
                              trackId: activeDecks.deckA.trackId,
                              title: activeDecks.deckA.title,
                              artists: activeDecks.deckA.artists,
                              externalUrl: activeDecks.deckA.externalUrl,
                            }}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="h-[68px] flex items-center justify-center text-xs text-zinc-600">
                    —
                  </div>
                )}
              </div>

              {/* CENTER MIXER MODULE: OLED Readout + Luminous Play + DJ Crossfader */}
              <div className="flex flex-col items-center justify-center gap-5 py-2 px-2 lg:border-x lg:border-white/[0.06]">
                <span className="text-[11px] font-mono font-bold tracking-[0.24em] text-zinc-500">
                  {activeDecks.isMappingPair ? (
                    <ArrowRight className="size-4 text-zinc-500" />
                  ) : (
                    'VS'
                  )}
                </span>

                {/* LED Acoustic Bars + Machined Dark Hardware Play Button */}
                <div className="flex items-center justify-center gap-3">
                  {/* Left Deck A LED bars */}
                  <div className="flex items-center gap-[3px] h-7" aria-hidden="true">
                    {[10, 18, 12, 22, 14].map((h, i) => (
                      <span
                        key={i}
                        className={cn(
                          'w-[2.5px] rounded-full transition-all duration-300',
                          deckAPlaying
                            ? 'bg-emerald-400 shadow-[0_0_6px_rgba(52,211,153,0.75)] animate-pulse'
                            : 'bg-zinc-700',
                        )}
                        style={{
                          height: `${deckAPlaying ? Math.min(26, h + 4) : h}px`,
                          animationDelay: `${i * 90}ms`,
                        }}
                      />
                    ))}
                  </div>

                  {/* Tactile Anodized Play / Pause Key */}
                  <button
                    type="button"
                    onClick={handleCenterPlay}
                    title={t('library.play')}
                    aria-label={t('library.play')}
                    className={cn(
                      'size-[56px] rounded-full grid place-items-center transition-all duration-200 cursor-pointer active:scale-95',
                      'bg-gradient-to-b from-[#2e2e35] to-[#1a1a1f] border',
                      anyDeckPlaying
                        ? deckAPlaying
                          ? 'border-emerald-400/50 text-emerald-300 shadow-[0_0_20px_rgba(52,211,153,0.28),inset_0_1px_0_rgba(255,255,255,0.14)]'
                          : 'border-[#f9734c]/55 text-[#f9734c] shadow-[0_0_20px_rgba(249,115,76,0.28),inset_0_1px_0_rgba(255,255,255,0.14)]'
                        : 'border-white/[0.12] text-white shadow-[0_8px_20px_rgba(0,0,0,0.48),inset_0_1px_0_rgba(255,255,255,0.15)] hover:border-white/25',
                    )}
                  >
                    {anyDeckLoading ? (
                      <Loader2 className="size-5 animate-spin" />
                    ) : anyDeckPlaying ? (
                      <Pause className="size-5 fill-current" />
                    ) : (
                      <Play className="size-5 fill-current ml-0.5" />
                    )}
                  </button>

                  {/* Right Deck B LED bars */}
                  <div className="flex items-center gap-[3px] h-7" aria-hidden="true">
                    {[14, 22, 12, 18, 10].map((h, i) => (
                      <span
                        key={i}
                        className={cn(
                          'w-[2.5px] rounded-full transition-all duration-300',
                          deckBPlaying
                            ? 'bg-[#f9734c] shadow-[0_0_6px_rgba(249,115,76,0.75)] animate-pulse'
                            : 'bg-zinc-700',
                        )}
                        style={{
                          height: `${deckBPlaying ? Math.min(26, h + 4) : h}px`,
                          animationDelay: `${i * 90}ms`,
                        }}
                      />
                    ))}
                  </div>
                </div>

                {/* Recessed DJ Crossfader Rail */}
                <div className="w-full max-w-[172px] space-y-3">
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      disabled={!activeDecks.deckA}
                      onClick={() => handleSwitchCrossfader('A')}
                      className={cn(
                        'text-xs font-mono font-bold transition-colors cursor-pointer disabled:opacity-30',
                        activeDeckSide === 'A'
                          ? 'text-emerald-400'
                          : 'text-zinc-500 hover:text-zinc-300',
                      )}
                    >
                      A
                    </button>

                    {/* Machined Dark Slot + Brushed Aluminum Fader Cap */}
                    <button
                      type="button"
                      disabled={!activeDecks.deckA || !activeDecks.deckB}
                      onClick={() => handleSwitchCrossfader(activeDeckSide === 'A' ? 'B' : 'A')}
                      aria-label="A / B"
                      className="relative flex-1 h-7 flex items-center cursor-pointer disabled:cursor-default group/fader"
                    >
                      {/* Deep recessed slot */}
                      <span className="w-full h-[6px] rounded-full bg-[#09090b] border border-white/[0.06] shadow-[inset_0_2px_4px_rgba(0,0,0,0.85)]" />
                      {/* Silkscreen scale ticks */}
                      <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-x-1 -bottom-0.5 flex items-end justify-between"
                      >
                        {[0, 1, 2, 3, 4, 5, 6].map((tick) => (
                          <span
                            key={tick}
                            className={cn(
                              'w-px rounded-full',
                              tick === 3 ? 'h-2 bg-zinc-400/75' : 'h-1.5 bg-zinc-600/75',
                            )}
                          />
                        ))}
                      </span>
                      {/* Sculpted Brushed Silver Fader Cap */}
                      <span
                        className={cn(
                          'absolute top-1/2 -translate-y-1/2 w-[19px] h-[25px] rounded-[5px] bg-gradient-to-b from-zinc-100 via-zinc-300 to-zinc-400 border border-white/60 shadow-[0_4px_10px_rgba(0,0,0,0.65)] grid place-items-center transition-all duration-300 ease-out',
                          activeDeckSide === 'A' ? 'left-1' : 'left-[calc(100%-23px)]',
                        )}
                      >
                        <span
                          className={cn(
                            'w-[2px] h-3.5 rounded-full transition-colors',
                            activeDeckSide === 'A' ? 'bg-emerald-600' : 'bg-[#c94a22]',
                          )}
                        />
                      </span>
                    </button>

                    <button
                      type="button"
                      disabled={!activeDecks.deckB}
                      onClick={() => handleSwitchCrossfader('B')}
                      className={cn(
                        'text-xs font-mono font-bold transition-colors cursor-pointer disabled:opacity-30',
                        activeDeckSide === 'B'
                          ? 'text-[#f9734c]'
                          : 'text-zinc-500 hover:text-zinc-300',
                      )}
                    >
                      B
                    </button>
                  </div>

                  {/* Recessed OLED Comparison Display */}
                  {deckCompareNote && (
                    <div className="rounded-xl bg-[#0d0d10] border border-white/[0.07] px-2.5 py-1.5 shadow-[inset_0_2px_6px_rgba(0,0,0,0.7)]">
                      <p className="text-center text-[10.5px] font-mono text-zinc-400 leading-snug line-clamp-2">
                        {deckCompareNote}
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {/* DECK B (RIGHT — Duplicate Copy / Target Candidate) */}
              <div className="flex flex-col items-center text-center space-y-4 min-w-0">
                <div className="flex items-center justify-center gap-2 text-xs font-semibold tracking-wide text-zinc-200">
                  <span
                    className={cn(
                      'size-1.5 rounded-full transition-all',
                      deckBPlaying
                        ? 'bg-[#f9734c] shadow-[0_0_8px_rgba(249,115,76,0.9)] animate-pulse'
                        : activeDeckSide === 'B'
                          ? 'bg-[#f9734c]/85'
                          : 'bg-zinc-600',
                    )}
                  />
                  <span>
                    {activeDecks.isMappingPair
                      ? t('library.audit.deckBLabelTarget')
                      : t('library.audit.deckBLabelDuplicate')}
                  </span>

                  {/* Multi-copy candidate selector if group has 3+ tracks */}
                  {activeDecks.deckBCandidates.length > 1 && (
                    <span className="inline-flex items-center gap-1 ml-1">
                      {activeDecks.deckBCandidates.map((cand, i) => {
                        const isCurrent = i === deckBIndex;
                        const isQueued = selectedKeys.has(cand.key);
                        return (
                          <button
                            key={cand.key}
                            type="button"
                            onClick={() => setDeckBIndex(i)}
                            className={cn(
                              'h-5 px-1.5 rounded text-[10px] font-mono font-semibold border transition-colors cursor-pointer',
                              isCurrent
                                ? 'bg-white text-zinc-900 border-white'
                                : isQueued
                                  ? 'bg-[#c94a22]/20 text-[#f9734c] border-[#f9734c]/40'
                                  : 'bg-white/[0.06] text-zinc-400 border-white/[0.1] hover:text-white',
                            )}
                          >
                            B{i + 1}
                          </button>
                        );
                      })}
                    </span>
                  )}
                </div>

                <TurntablePlatter
                  side="B"
                  slot={activeDecks.deckB}
                  isActiveDeck={activeDeckSide === 'B'}
                  isSpinning={deckBPlaying}
                  isLoading={deckBLoading}
                  isEjected={deckBEjected}
                  isSwapping={isSwappingDiscs}
                  isDraggingOut={dragVinyl?.side === 'B'}
                  canDragOut={Boolean(activeDecks.deckB?.canRemove && !deckBEjected)}
                  onClickPlatter={() => handlePlaySide('B')}
                  onPlatterPointerDown={startVinylDrag('B', activeDecks.deckB, deckBEjected)}
                  playTooltip={t('library.play')}
                />

                {activeDecks.deckB && (
                  <div className="w-full max-w-[300px] space-y-3">
                    <div className="space-y-1">
                      <div className="flex items-center justify-center gap-1.5 min-w-0">
                        <h3
                          className={cn(
                            'text-[15.5px] font-bold truncate transition-colors',
                            deckBEjected
                              ? 'text-zinc-500 line-through decoration-[#f9734c]/70'
                              : 'text-white',
                          )}
                        >
                          {activeDecks.deckB.title}
                        </h3>
                        {activeDecks.deckB.versionType &&
                          activeDecks.deckB.versionType !== 'UNKNOWN' &&
                          activeDecks.deckB.versionType !== 'STUDIO' && (
                            <span className="text-[10.5px] font-mono text-zinc-400 shrink-0">
                              {getVersionText(activeDecks.deckB.versionType)}
                            </span>
                          )}
                      </div>
                      <p className="text-xs text-zinc-400 truncate">
                        <span>{activeDecks.deckB.artists.join(' / ')}</span>
                        {activeDecks.deckB.album && (
                          <>
                            <span className="mx-1 text-zinc-600">·</span>
                            <span className="font-medium text-zinc-200">
                              {activeDecks.deckB.album}
                            </span>
                          </>
                        )}
                        {activeDecks.deckB.durationMs ? (
                          <span className="font-mono tabular-nums text-zinc-500">
                            {' '}
                            · {formatDuration(activeDecks.deckB.durationMs)}
                          </span>
                        ) : null}
                      </p>
                    </div>

                    <div className="flex items-center justify-center gap-2">
                      {activeDecks.deckB.canRemove ? (
                        <button
                          type="button"
                          onClick={() =>
                            toggleSelectKey(activeDecks.deckB!.key, { autoAdvance: !deckBEjected })
                          }
                          className={cn(
                            'group/key inline-flex items-center gap-2.5 h-9 px-4 rounded-[8px] text-xs font-medium tracking-wide border transition-all duration-150 cursor-pointer select-none',
                            deckBEjected
                              ? 'bg-[#121215] text-zinc-400 border-white/[0.07] shadow-[inset_0_2px_6px_rgba(0,0,0,0.65)] translate-y-[1px] hover:text-zinc-200'
                              : 'bg-gradient-to-b from-[#2c2c33] to-[#1f1f25] hover:from-[#34343c] hover:to-[#25252c] text-zinc-100 border-white/[0.11] hover:border-[#f9734c]/40 shadow-[0_3px_0_#0a0a0c,0_6px_14px_rgba(0,0,0,0.45),inset_0_1px_0_rgba(255,255,255,0.12)] active:translate-y-[2px] active:shadow-[0_1px_0_#0a0a0c]',
                          )}
                        >
                          <span
                            aria-hidden="true"
                            className={cn(
                              'w-1.5 h-3.5 rounded-[2px] transition-all',
                              deckBEjected
                                ? 'bg-zinc-500'
                                : 'bg-[#f9734c] shadow-[0_0_8px_rgba(249,115,76,0.9)]',
                            )}
                          />
                          <span>
                            {deckBEjected
                              ? t('library.audit.ejectedBtn')
                              : t('library.audit.ejectBtn')}
                          </span>
                        </button>
                      ) : (
                        <span className="text-[11px] text-zinc-500">
                          {t('library.audit.readOnlyCannotRemove')}
                        </span>
                      )}

                      <div className="[&_a]:text-zinc-500 [&_a:hover]:text-zinc-200 [&_a:hover]:bg-white/[0.08]">
                        <TrackOpenLinks
                          compact
                          track={{
                            platform: activeDecks.deckB.platform,
                            trackId: activeDecks.deckB.trackId,
                            title: activeDecks.deckB.title,
                            artists: activeDecks.deckB.artists,
                            externalUrl: activeDecks.deckB.externalUrl,
                          }}
                        />
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          </section>

          {/* Bottom Horizontal Sandwiched Vinyl Pair Queue Strip */}
          <div className="flex items-center gap-2.5">
            <button
              type="button"
              disabled={visibleGroups.length <= 1}
              onClick={() => navigateGroup(-1)}
              aria-label="Previous"
              className="size-8 rounded-full bg-white dark:bg-zinc-900 border border-stone-200/90 dark:border-zinc-800 text-stone-500 hover:text-[#141413] hover:border-stone-400 dark:text-zinc-400 dark:hover:text-zinc-100 grid place-items-center shrink-0 transition-colors cursor-pointer disabled:opacity-35 shadow-[0_1px_3px_rgba(20,20,19,0.04)]"
            >
              <ChevronLeft className="size-4" />
            </button>

            <div
              ref={queueScrollRef}
              className="flex-1 flex items-center gap-2 overflow-x-auto py-2 px-1 ts-scrollbar-none"
            >
              {visibleGroups.slice(0, groupsRenderLimit).map((group) => {
                const isActive = group.id === activeGroup.id;
                const { deckA, deckB } = resolveGroupDecks(group, 0);
                const hasQueuedRemoval = group.tracks.some((tr) => selectedKeys.has(tr.key));
                const deckAQueued = Boolean(deckA && selectedKeys.has(deckA.key));
                const deckBQueued = Boolean(deckB && selectedKeys.has(deckB.key));

                return (
                  <button
                    key={group.id}
                    ref={(el) => {
                      if (el) queueItemRefs.current.set(group.id, el);
                      else queueItemRefs.current.delete(group.id);
                    }}
                    type="button"
                    onClick={() => setActiveGroupId(group.id)}
                    className={cn(
                      'group/pair relative w-[124px] shrink-0 rounded-2xl px-2 pt-2.5 pb-2 text-center transition-all duration-200 cursor-pointer flex flex-col items-center',
                      isActive
                        ? 'bg-stone-200/65 dark:bg-zinc-800/80'
                        : 'bg-transparent hover:bg-stone-100/80 dark:hover:bg-zinc-900/70',
                    )}
                  >
                    {/* Sandwiched Pair of Matte-Black 12" Vinyl Discs */}
                    <div
                      className={cn(
                        'relative w-[98px] h-[66px] mb-2 transition-transform duration-250 ease-out',
                        isActive ? '-translate-y-1' : 'group-hover/pair:-translate-y-0.5',
                      )}
                    >
                      {/* Back / Left Vinyl Disc (Deck A) */}
                      <div
                        className={cn(
                          'absolute left-0.5 top-0.5 size-[62px] rounded-full shadow-[0_5px_12px_rgba(20,20,19,0.28)] ring-1 ring-black/60 grid place-items-center transition-transform duration-300 ease-out',
                          isActive
                            ? '-translate-x-1 -rotate-[8deg]'
                            : 'group-hover/pair:-translate-x-1.5 group-hover/pair:-rotate-[10deg]',
                        )}
                        style={{
                          background:
                            'repeating-radial-gradient(circle at 50% 50%, #121214 0px, #121214 1.8px, #212125 2.5px, #0c0c0e 3.4px)',
                        }}
                      >
                        <div className="size-[28px] rounded-full overflow-hidden ring-2 ring-[#0c0c0e] bg-zinc-100 dark:bg-zinc-800 grid place-items-center">
                          {deckA?.coverUrl ? (
                            <img
                              src={deckA.coverUrl}
                              alt=""
                              loading="lazy"
                              referrerPolicy="no-referrer"
                              className={cn(
                                'size-full object-cover',
                                deckAQueued && 'grayscale brightness-75',
                              )} decoding="async"
                            />
                          ) : deckA ? (
                            <PlatformLogo platform={deckA.platform} className="size-3.5" />
                          ) : (
                            <Disc3 className="size-3 text-zinc-400" />
                          )}
                        </div>
                      </div>

                      {/* Front / Right Vinyl Disc (Deck B, opaque matte vinyl overlapping Deck A) */}
                      <div
                        className={cn(
                          'absolute right-0.5 top-0.5 size-[62px] rounded-full shadow-[-4px_5px_14px_rgba(0,0,0,0.42)] ring-1 ring-white/15 grid place-items-center transition-transform duration-300 ease-out',
                          isActive
                            ? 'translate-x-1 rotate-[8deg]'
                            : 'group-hover/pair:translate-x-1.5 group-hover/pair:rotate-[10deg]',
                        )}
                        style={{
                          background: deckBQueued
                            ? 'repeating-radial-gradient(circle at 50% 50%, #26262a 0px, #26262a 1.8px, #34343a 2.5px, #1f1f23 3.4px)'
                            : 'repeating-radial-gradient(circle at 50% 50%, #141416 0px, #141416 1.8px, #252529 2.5px, #0d0d0f 3.4px)',
                        }}
                      >
                        <div className="size-[28px] rounded-full overflow-hidden ring-2 ring-[#0c0c0e] bg-zinc-100 dark:bg-zinc-800 grid place-items-center">
                          {deckB?.coverUrl ? (
                            <img
                              src={deckB.coverUrl}
                              alt=""
                              loading="lazy"
                              referrerPolicy="no-referrer"
                              className={cn(
                                'size-full object-cover',
                                deckBQueued && 'grayscale brightness-75',
                              )} decoding="async"
                            />
                          ) : deckB ? (
                            <PlatformLogo platform={deckB.platform} className="size-3.5" />
                          ) : (
                            <Disc3 className="size-3 text-zinc-400" />
                          )}
                        </div>
                      </div>

                      {/* Queued-for-removal vermilion badge */}
                      {hasQueuedRemoval && (
                        <span
                          aria-hidden="true"
                          className="absolute -top-0.5 right-0 size-4 rounded-full bg-[#c94a22] text-white ring-2 ring-[#f7f7f5] dark:ring-zinc-950 grid place-items-center shadow-xs"
                        >
                          <X className="size-2.5 stroke-[2.75]" />
                        </span>
                      )}
                    </div>

                    <div
                      className={cn(
                        'w-full text-[12px] truncate transition-colors',
                        isActive
                          ? 'font-bold text-[#141413] dark:text-zinc-100'
                          : 'font-medium text-stone-700 dark:text-zinc-300',
                      )}
                    >
                      {group.title}
                    </div>
                    <div className="w-full text-[10.5px] text-stone-400 dark:text-zinc-500 truncate mt-0.5">
                      {deckB?.artists[0] || deckA?.artists[0] || group.playlistName || ''}
                    </div>

                    {/* Subtle active indicator pill dot under loaded pair */}
                    <span
                      aria-hidden="true"
                      className={cn(
                        'mt-1.5 h-[3px] rounded-full transition-all duration-200',
                        isActive
                          ? 'w-5 bg-[#141413] dark:bg-zinc-100 opacity-100'
                          : 'w-1.5 bg-transparent opacity-0',
                      )}
                    />
                  </button>
                );
              })}
              {hasMoreGroups && (
                <div ref={groupsLoadMoreRef} className="shrink-0 flex items-center pl-1 pr-2">
                  <button
                    type="button"
                    onClick={() => setGroupsRenderLimit((n) => n + 36)}
                    className="h-9 px-3 rounded-xl border border-stone-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[11px] font-medium text-stone-600 dark:text-zinc-300 hover:border-stone-400 dark:hover:border-zinc-500 whitespace-nowrap cursor-pointer"
                  >
                    {t('common.expandMoreCount', { count: visibleGroups.length - groupsRenderLimit })}
                  </button>
                </div>
              )}
            </div>

            <button
              type="button"
              disabled={visibleGroups.length <= 1}
              onClick={() => navigateGroup(1)}
              aria-label="Next"
              className="size-8 rounded-full bg-white dark:bg-zinc-900 border border-stone-200/90 dark:border-zinc-800 text-stone-500 hover:text-[#141413] hover:border-stone-400 dark:text-zinc-400 dark:hover:text-zinc-100 grid place-items-center shrink-0 transition-colors cursor-pointer disabled:opacity-35 shadow-[0_1px_3px_rgba(20,20,19,0.04)]"
            >
              <ChevronRight className="size-4" />
            </button>
          </div>
          </div>

          {/* RIGHT COLUMN: Sculptural Physical Vinyl Discard Crate (Persisted in localStorage + Drag Drop Target) */}
          <aside
            ref={crateRef}
            className={cn(
              'rounded-[28px] bg-white dark:bg-zinc-900 border shadow-[0_10px_30px_rgba(20,20,19,0.05)] overflow-hidden flex flex-col xl:sticky xl:top-4 transition-all duration-200',
              dragVinyl?.overCrate
                ? 'border-[#c94a22] ring-2 ring-[#c94a22]/30 scale-[1.015] shadow-[0_16px_38px_rgba(201,74,34,0.16)]'
                : dragVinyl
                  ? 'border-[#c94a22]/55 ring-2 ring-[#c94a22]/15'
                  : 'border-stone-200/85 dark:border-zinc-800',
            )}
          >
            {/* Crate Header */}
            <div className="px-4 py-3.5 border-b border-stone-100 dark:border-zinc-800/80 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <span
                  aria-hidden="true"
                  className={cn(
                    'size-2 rounded-full shrink-0 transition-colors',
                    selectedRemovableCount > 0 ? 'bg-[#c94a22]' : 'bg-stone-300 dark:bg-zinc-700',
                  )}
                />
                <h3 className="text-[13px] font-semibold text-[#141413] dark:text-zinc-100 truncate">
                  {t('library.audit.crateTitle')}
                </h3>
                <span className="font-mono text-[11px] font-semibold tabular-nums px-1.5 py-0.5 rounded-full bg-stone-100 dark:bg-zinc-800 text-stone-600 dark:text-zinc-300">
                  {String(selectedRemovableCount).padStart(2, '0')}
                </span>
              </div>

              {selectedRemovableCount > 0 && (
                <button
                  type="button"
                  onClick={handleClearSelection}
                  className="text-[11.5px] font-medium text-stone-400 hover:text-[#141413] dark:text-zinc-500 dark:hover:text-zinc-200 transition-colors cursor-pointer shrink-0"
                >
                  {t('library.audit.clearSelection')}
                </button>
              )}
            </div>

            {/* Physical Sculptural Record Box Visual (Vinyls Drop Inside!) */}
            <div
              className={cn(
                'px-4 pt-4 pb-3 border-b border-stone-100 dark:border-zinc-800/80 transition-colors duration-200',
                dragVinyl?.overCrate
                  ? 'bg-[#c94a22]/[0.06] dark:bg-[#c94a22]/15'
                  : 'bg-stone-50/55 dark:bg-zinc-950/35',
              )}
            >
              <div className="relative h-[142px] w-full flex flex-col justify-end select-none">
                {/* Back Recessed Crate Interior Wall */}
                <div
                  className={cn(
                    'absolute inset-x-2 bottom-2 h-[96px] rounded-xl bg-gradient-to-b from-stone-200/85 to-stone-100/90 dark:from-zinc-950 dark:to-zinc-900 border shadow-[inset_0_4px_12px_rgba(20,20,19,0.08)] transition-all duration-200',
                    dragVinyl?.overCrate
                      ? 'border-[#c94a22]/60 ring-1 ring-[#c94a22]/30'
                      : dragVinyl
                        ? 'border-dashed border-[#c94a22]/45'
                        : 'border-stone-200/90 dark:border-zinc-800',
                  )}
                />

                {/* Dropped Matte-Black Grooved Vinyl Discs Stacked Inside the Crate */}
                {queuedCrateTracks.length > 0 ? (
                  <div className="relative z-[2] h-[112px] w-full flex items-end justify-center pb-5 overflow-hidden">
                    {queuedCrateTracks.slice(-5).map(({ track }, idx, arr) => {
                      const total = arr.length;
                      const offsetIdx = idx - (total - 1) / 2;
                      const shiftX = offsetIdx * 24;
                      const rot = offsetIdx * 7;
                      const liftY = Math.abs(offsetIdx) * 3;
                      return (
                        <div
                          key={track.key}
                          className="absolute bottom-3 animate-ts-crate-drop"
                          style={{
                            left: `calc(50% - 48px + ${shiftX}px)`,
                            bottom: `${10 - liftY}px`,
                            zIndex: idx + 1,
                          }}
                        >
                          <div
                            className="size-[96px] rounded-full shadow-[0_6px_16px_rgba(20,20,19,0.34)] ring-1 ring-black/70 grid place-items-center transition-transform duration-300"
                            style={{
                              transform: `rotate(${rot}deg)`,
                              background:
                                'repeating-radial-gradient(circle at 50% 50%, #121214 0px, #121214 2px, #232327 2.8px, #0c0c0e 3.8px)',
                            }}
                          >
                            <div className="size-[42px] rounded-full overflow-hidden ring-2 ring-[#0b0b0d] bg-zinc-100 dark:bg-zinc-800 grid place-items-center">
                              {track.coverUrl ? (
                                <img
                                  src={track.coverUrl}
                                  alt={track.title}
                                  referrerPolicy="no-referrer"
                                  className="size-full object-cover" loading="lazy" decoding="async"
                                />
                              ) : (
                                <PlatformLogo platform={track.platform} className="size-4" />
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                ) : (
                  <div className="relative z-[2] h-[112px] flex items-center justify-center pb-7">
                    <div className="size-[72px] rounded-full border border-dashed border-stone-300/90 dark:border-zinc-700 grid place-items-center text-stone-300 dark:text-zinc-700">
                      <Disc3 className="size-6" aria-hidden="true" />
                    </div>
                  </div>
                )}

                {/* Sculpted White Front Crate Wall with Curved Finger-Notch Cutout */}
                <svg
                  aria-hidden="true"
                  viewBox="0 0 246 72"
                  className="pointer-events-none relative z-[5] w-full h-[68px] -mt-[54px] drop-shadow-[0_-4px_10px_rgba(20,20,19,0.08)]"
                >
                  <defs>
                    <linearGradient id="crate-front-light" x1="0%" y1="0%" x2="0%" y2="100%">
                      <stop offset="0%" stopColor="#ffffff" />
                      <stop offset="100%" stopColor="#f2f2ef" />
                    </linearGradient>
                  </defs>
                  {/* Front box lip with centered recessed handle notch */}
                  <path
                    d="M 10 8 L 82 8 C 90 8 94 26 106 26 L 140 26 C 152 26 156 8 164 8 L 236 8 C 240.4 8 244 11.6 244 16 L 244 60 C 244 65.5 239.5 70 234 70 L 12 70 C 6.5 70 2 65.5 2 60 L 2 16 C 2 11.6 5.6 8 10 8 Z"
                    fill="url(#crate-front-light)"
                    className="dark:fill-[#202025]"
                    stroke="rgba(20,20,19,0.09)"
                    strokeWidth="1.2"
                  />
                  {/* Subtle recessed front label groove */}
                  <rect
                    x="92"
                    y="44"
                    width="62"
                    height="10"
                    rx="5"
                    fill="rgba(20,20,19,0.05)"
                    className="dark:fill-white/[0.06]"
                  />
                </svg>
              </div>

              <div
                className={cn(
                  'mt-1 text-center text-[11px] font-mono transition-colors',
                  dragVinyl?.overCrate
                    ? 'text-[#c94a22] font-semibold'
                    : dragVinyl
                      ? 'text-[#c94a22]/80'
                      : 'text-stone-400 dark:text-zinc-500',
                )}
              >
                {dragVinyl?.overCrate
                  ? t('library.audit.crateDropPrompt')
                  : dragVinyl
                    ? t('library.audit.crateDragHereHint')
                    : selectedRemovableCount > 0
                      ? t('library.audit.crateCountLabel', { count: selectedRemovableCount })
                      : t('library.audit.crateEmptyHint')}
              </div>
            </div>

            {/* Queued Disc List Inside Crate */}
            {queuedCrateTracks.length > 0 && (
              <div
                ref={crateScrollRef}
                className="divide-y divide-stone-100 dark:divide-zinc-800/80 max-h-[244px] overflow-y-auto"
              >
                {queuedCrateTracks.slice(0, crateRenderLimit).map(({ track, groupId }) => (
                  <div
                    key={track.key}
                    className="px-3.5 py-2.5 flex items-center justify-between gap-2.5 hover:bg-stone-50/80 dark:hover:bg-zinc-800/40 transition-colors"
                  >
                    <button
                      type="button"
                      onClick={() => {
                        if (groupId) setActiveGroupId(groupId);
                      }}
                      className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <span
                        className="size-8 rounded-full shrink-0 grid place-items-center ring-1 ring-black/60 shadow-2xs"
                        style={{
                          background:
                            'repeating-radial-gradient(circle at 50% 50%, #141416 0px, #141416 1.5px, #242428 2.2px, #0d0d0f 3px)',
                        }}
                      >
                        <span className="size-4 rounded-full overflow-hidden bg-zinc-100 dark:bg-zinc-800 grid place-items-center">
                          {track.coverUrl ? (
                            <img
                              src={track.coverUrl}
                              alt=""
                              referrerPolicy="no-referrer"
                              className="size-full object-cover" loading="lazy" decoding="async"
                            />
                          ) : (
                            <PlatformLogo platform={track.platform} className="size-2.5" />
                          )}
                        </span>
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block text-xs font-semibold text-[#141413] dark:text-zinc-100 truncate">
                          {track.title}
                        </span>
                        <span className="block text-[10.5px] text-stone-400 dark:text-zinc-500 truncate">
                          {track.album || track.artists.join(' / ')}
                        </span>
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => toggleSelectKey(track.key)}
                      title={t('library.audit.cratePullOut')}
                      aria-label={t('library.audit.cratePullOut')}
                      className="size-6 rounded-full grid place-items-center text-stone-400 hover:text-[#c94a22] hover:bg-stone-100 dark:text-zinc-500 dark:hover:text-[#f9734c] dark:hover:bg-zinc-800 transition-colors cursor-pointer shrink-0"
                    >
                      <X className="size-3.5" />
                    </button>
                  </div>
                ))}
                {hasMoreCrateTracks && (
                  <div ref={crateLoadMoreRef} className="py-2 flex justify-center">
                    <button
                      type="button"
                      onClick={() => setCrateRenderLimit((n) => n + 60)}
                      className="text-[11px] font-medium text-stone-500 hover:text-stone-900 dark:text-zinc-400 dark:hover:text-zinc-100 cursor-pointer"
                    >
                      {t('common.loadMoreTracks', { count: queuedCrateTracks.length - crateRenderLimit })}
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Crate Execute Footer */}
            <div className="p-3.5 border-t border-stone-100 dark:border-zinc-800/80 bg-white dark:bg-zinc-900">
              <button
                type="button"
                disabled={selectedRemovableCount === 0}
                onClick={() => setConfirmOpen(true)}
                className={cn(
                  'w-full h-9.5 rounded-xl text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-all',
                  selectedRemovableCount > 0
                    ? 'bg-[#141413] hover:bg-[#c94a22] dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-[#e86b3c] dark:hover:text-white text-white shadow-[0_4px_12px_rgba(20,20,19,0.16)] cursor-pointer'
                    : 'bg-stone-100 dark:bg-zinc-800 text-stone-400 dark:text-zinc-500 cursor-not-allowed',
                )}
              >
                <Trash2 className="size-3.5" aria-hidden="true" />
                <span>{t('library.audit.crateExecuteBtn', { count: selectedRemovableCount })}</span>
              </button>
            </div>
          </aside>
        </div>
      )}

      {/* Removal Confirmation Modal */}
      <Modal
        open={confirmOpen}
        onClose={() => !removing && setConfirmOpen(false)}
        title={t('library.audit.confirmRemoveTitle')}
        description={t('library.audit.confirmRemoveDesc', { count: selectedRemovableCount })}
      >
        <div className="space-y-4">
          <div className="flex items-center justify-between gap-3 rounded-xl bg-stone-50/80 dark:bg-zinc-950/70 border border-stone-200/80 dark:border-zinc-800 px-3.5 py-3">
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs font-semibold text-[#141413] dark:text-zinc-100">
                {t('library.audit.resetMappingsLabel')}
              </div>
              <div className="text-[11px] text-stone-500 dark:text-zinc-400">
                {t('library.audit.resetMappingsDesc')}
              </div>
            </div>
            <Switch
              checked={resetMappings}
              onChange={setResetMappings}
              ariaLabel={t('library.audit.resetMappingsLabel')}
            />
          </div>

          <div className="flex items-center justify-end gap-2">
            <Button
              variant="secondary"
              size="sm"
              disabled={removing}
              onClick={() => setConfirmOpen(false)}
            >
              {t('common.cancel')}
            </Button>
            <Button
              variant="danger"
              size="sm"
              loading={removing}
              onClick={() => void handleConfirmRemove()}
            >
              {!removing && <Trash2 className="size-3.5" aria-hidden="true" />}
              {t('library.audit.confirmRemoveBtn')}
            </Button>
          </div>
        </div>
      </Modal>
      {/* Floating 12" Grooved Vinyl Record While Dragging Off Platter Toward Discard Crate */}
      {dragVinyl &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            ref={dragGhostOuterRef}
            aria-hidden="true"
            className="pointer-events-none fixed top-0 left-0 z-[95]"
            style={{
              transform: `translate3d(${dragVinyl.initialX - 86}px, ${dragVinyl.initialY - 86}px, 0)`,
              willChange: 'transform',
            }}
          >
            <div
              ref={dragGhostInnerRef}
              className="size-[172px] rounded-full overflow-hidden ring-1 ring-white/15 shadow-[0_26px_54px_rgba(12,12,16,0.52)] grid place-items-center transition-transform duration-150 ease-out"
              style={{
                transform: `scale(${dragVinyl.overCrate ? 0.64 : 0.92}) rotate(${dragVinyl.overCrate ? -8 : 0}deg)`,
                background:
                  'repeating-radial-gradient(circle at 50% 50%, #111113 0px, #111113 2.1px, #1f1f23 2.9px, #0b0b0c 4.1px)',
              }}
            >
              {/* Specular groove sheen */}
              <div
                className="pointer-events-none absolute inset-0 rounded-full"
                style={{
                  background:
                    'conic-gradient(from 28deg, rgba(255,255,255,0.2) 0deg, transparent 48deg, transparent 168deg, rgba(255,255,255,0.14) 208deg, transparent 262deg, rgba(255,255,255,0.2) 360deg)',
                }}
              />
              {/* Circular album artwork center label */}
              <div className="relative size-[78px] rounded-full overflow-hidden ring-[3px] ring-[#0c0c0e] bg-[#242429] shadow-[0_3px_12px_rgba(0,0,0,0.65)] grid place-items-center">
                {dragVinyl.slot.coverUrl ? (
                  <img
                    src={dragVinyl.slot.coverUrl}
                    alt={dragVinyl.slot.title}
                    referrerPolicy="no-referrer"
                    className="size-full object-cover" loading="lazy" decoding="async"
                  />
                ) : (
                  <PlatformLogo platform={dragVinyl.slot.platform} className="size-6" />
                )}
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
