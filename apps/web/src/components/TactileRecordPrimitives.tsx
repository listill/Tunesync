import { useEffect, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { Check, Music2 } from 'lucide-react';
import { vinylAudioFoley } from '../lib/vinylAudioFoley';
import { cn } from './ui';

/**
 * Deterministic warm vinyl label palette derived from a string seed (title/artist)
 * so every record without custom cover art still looks like a curated pressing.
 */
const LABEL_PALETTES = [
  'linear-gradient(135deg, #c85a2a 0%, #8f3214 100%)',
  'linear-gradient(135deg, #0f766e 0%, #115e59 100%)',
  'linear-gradient(135deg, #b45309 0%, #78350f 100%)',
  'linear-gradient(135deg, #9f1239 0%, #881337 100%)',
  'linear-gradient(135deg, #334155 0%, #1e293b 100%)',
  'linear-gradient(135deg, #166534 0%, #14532d 100%)',
  'linear-gradient(135deg, #5b21b6 0%, #3b0764 100%)',
  'linear-gradient(135deg, #57534e 0%, #292524 100%)',
];

const SLEEVE_FALLBACK_GRADIENTS = [
  'linear-gradient(145deg, #1e2d3d 0%, #3f5a72 52%, #8da7bc 100%)',
  'linear-gradient(145deg, #6b2410 0%, #b8421b 52%, #e8a26a 100%)',
  'linear-gradient(145deg, #153d27 0%, #246642 55%, #78b991 100%)',
  'linear-gradient(145deg, #43240d 0%, #99582a 56%, #dfb584 100%)',
  'linear-gradient(145deg, #0e2930 0%, #1b646b 55%, #76b8b6 100%)',
  'linear-gradient(145deg, #4b1020 0%, #9e2643 55%, #e38fa3 100%)',
  'linear-gradient(145deg, #2b2826 0%, #57524e 55%, #b5b0aa 100%)',
  'linear-gradient(145deg, #18294a 0%, #2b4f94 55%, #84a5de 100%)',
];

function hashSeed(seed: string): number {
  let h = 0;
  for (let i = 0; i < seed.length; i++) {
    h = (h * 31 + seed.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

export function getVinylLabelBackground(seed: string): string {
  return LABEL_PALETTES[hashSeed(seed || 'tunesync') % LABEL_PALETTES.length]!;
}

export function getSleeveFallbackGradient(seed: string): string {
  return SLEEVE_FALLBACK_GRADIENTS[hashSeed(seed || 'tunesync') % SLEEVE_FALLBACK_GRADIENTS.length]!;
}

const TONEARM_GIMBAL_X = 160;
const TONEARM_GIMBAL_Y = 34;
const TONEARM_PARK_DEG = -22;
const TONEARM_OUTER_DEG = 0;
const TONEARM_INNER_DEG = 15;
const TONEARM_DROP_THRESHOLD_DEG = -4;
// Vector from gimbal (160, 34) to cartridge center (114, 95) at theta=0
const TONEARM_BASE_VECTOR_DEG =
  (Math.atan2(95 - TONEARM_GIMBAL_Y, 114 - TONEARM_GIMBAL_X) * 180) / Math.PI; // ~127.02 deg

function normalizeAngleDelta(delta: number): number {
  let d = delta;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

/**
 * Tactile brushed-aluminum plinth turntable with:
 * - Inertial 33⅓ RPM spinning platter (rAF physics with smooth spin-up & coast-down)
 * - Direct pointer-draggable vinyl platter (manual spin / scratch)
 * - Direct pointer-draggable metallic S-tonearm (drag onto grooves to drop needle & play/seek,
 *   drag off record to lift needle & stop)
 * - Recessed brushed-metal Start/Stop hardware button
 */
export function TurntablePlatter({
  isPlaying,
  progress = 0,
  coverUrl,
  seed = 'daily-vinyl',
  onToggle,
  onNeedleDrop,
  onNeedleLift,
  onScrubDelta,
  ariaLabel,
  className,
}: {
  isPlaying: boolean;
  progress?: number;
  coverUrl?: string | null;
  seed?: string;
  onToggle?: () => void;
  onNeedleDrop?: (grooveRatio: number) => void;
  onNeedleLift?: () => void;
  onScrubDelta?: (deltaDeg: number) => void;
  ariaLabel?: string;
  className?: string;
}) {
  const [imgFailed, setImgFailed] = useState(false);
  // Fallback ambient spin so the turntable always physically responds even when tracks lack preview URLs
  const [ambientSpin, setAmbientSpin] = useState(false);
  const [ambientGroove, setAmbientGroove] = useState(0);
  const [dragArmAngle, setDragArmAngle] = useState<number | null>(null);
  const [isDraggingDisc, setIsDraggingDisc] = useState(false);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const rotorRef = useRef<HTMLDivElement | null>(null);
  const discAngleRef = useRef(0);
  const discVelocityRef = useRef(0); // deg/sec
  const draggingDiscRef = useRef(false);
  const lastDiscPointerDegRef = useRef(0);
  const discDragMovedRef = useRef(0);
  const lastMoveTsRef = useRef(0);
  const dragArmAngleRef = useRef<number | null>(null);

  useEffect(() => {
    setImgFailed(false);
  }, [coverUrl]);

  // Keep ambient spin synced off whenever controlled audio is playing or just finished
  const prevIsPlayingRef = useRef(isPlaying);
  useEffect(() => {
    if (isPlaying && ambientSpin) {
      setAmbientSpin(false);
    } else if (prevIsPlayingRef.current && !isPlaying) {
      setAmbientSpin(false);
    }
    prevIsPlayingRef.current = isPlaying;
  }, [isPlaying, ambientSpin]);

  const effectivePlaying = isPlaying || ambientSpin;
  const motorEngaged =
    dragArmAngle !== null
      ? dragArmAngle >= TONEARM_DROP_THRESHOLD_DEG
      : effectivePlaying;
  const effectivePlayingRef = useRef(motorEngaged);
  effectivePlayingRef.current = motorEngaged;

  const wakeDiscLoopRef = useRef<() => void>(() => {});

  useEffect(() => {
    if (motorEngaged) {
      wakeDiscLoopRef.current();
    }
  }, [motorEngaged]);

  // Smooth inertial 33⅓ RPM rotation loop (parks idle rAF completely when stopped!)
  useEffect(() => {
    let rafId = 0;
    let prevTs = performance.now();
    const reducedMotion =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    const tick = (now: number) => {
      rafId = 0;
      if (document.hidden) return;
      const dt = Math.min(0.05, Math.max(0.001, (now - prevTs) / 1000));
      prevTs = now;

      if (!draggingDiscRef.current) {
        const targetVel = !reducedMotion && effectivePlayingRef.current ? 58 : 0;
        if (targetVel > 0) {
          discVelocityRef.current += (targetVel - discVelocityRef.current) * Math.min(1, dt * 4.5);
        } else {
          discVelocityRef.current *= Math.pow(0.06, dt);
          if (Math.abs(discVelocityRef.current) < 0.2) {
            discVelocityRef.current = 0;
          }
        }
        if (discVelocityRef.current !== 0) {
          discAngleRef.current = (discAngleRef.current + discVelocityRef.current * dt) % 360;
          if (rotorRef.current) {
            rotorRef.current.style.transform = `rotate(${discAngleRef.current.toFixed(2)}deg)`;
          }
        }
      }

      const needsNextFrame =
        draggingDiscRef.current ||
        (!reducedMotion && effectivePlayingRef.current) ||
        discVelocityRef.current !== 0;
      if (needsNextFrame) {
        rafId = window.requestAnimationFrame(tick);
      }
    };

    const startLoop = () => {
      if (rafId !== 0 || document.hidden) return;
      prevTs = performance.now();
      rafId = window.requestAnimationFrame(tick);
    };
    wakeDiscLoopRef.current = startLoop;

    const handleVisibility = () => {
      if (document.hidden) {
        if (rafId !== 0) {
          window.cancelAnimationFrame(rafId);
          rafId = 0;
        }
      } else if (effectivePlayingRef.current || discVelocityRef.current !== 0) {
        startLoop();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    if (effectivePlayingRef.current || discVelocityRef.current !== 0) {
      startLoop();
    }
    return () => {
      document.removeEventListener('visibilitychange', handleVisibility);
      wakeDiscLoopRef.current = () => {};
      if (rafId !== 0) window.cancelAnimationFrame(rafId);
    };
  }, []);

  const toSvgCoords = (clientX: number, clientY: number) => {
    const rect = containerRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
    return {
      x: ((clientX - rect.left) / rect.width) * 192,
      y: ((clientY - rect.top) / rect.height) * 142,
    };
  };

  useEffect(() => () => vinylAudioFoley.stopScratch(), []);

  // Manual vinyl platter drag / scratch handlers
  const handleDiscPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const { x, y } = toSvgCoords(e.clientX, e.clientY);
    draggingDiscRef.current = true;
    setIsDraggingDisc(true);
    lastDiscPointerDegRef.current = (Math.atan2(y - 71, x - 74) * 180) / Math.PI;
    discDragMovedRef.current = 0;
    lastMoveTsRef.current = performance.now();
    vinylAudioFoley.startScratch();
  };

  const handleDiscPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingDiscRef.current) return;
    const { x, y } = toSvgCoords(e.clientX, e.clientY);
    const curDeg = (Math.atan2(y - 71, x - 74) * 180) / Math.PI;
    const delta = normalizeAngleDelta(curDeg - lastDiscPointerDegRef.current);
    lastDiscPointerDegRef.current = curDeg;
    discDragMovedRef.current += Math.abs(delta);

    const now = performance.now();
    const dt = Math.max(0.008, (now - lastMoveTsRef.current) / 1000);
    lastMoveTsRef.current = now;

    discAngleRef.current = (discAngleRef.current + delta) % 360;
    const vel = Math.max(-420, Math.min(420, delta / dt));
    discVelocityRef.current = vel;
    if (rotorRef.current) {
      rotorRef.current.style.transform = `rotate(${discAngleRef.current.toFixed(2)}deg)`;
    }
    if (discDragMovedRef.current > 2.5) {
      vinylAudioFoley.updateScratch(vel);
    }
    if (Math.abs(delta) > 0.25) {
      onScrubDelta?.(delta);
    }
  };

  const handleDiscPointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!draggingDiscRef.current) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    draggingDiscRef.current = false;
    setIsDraggingDisc(false);
    vinylAudioFoley.stopScratch();
    wakeDiscLoopRef.current();

    // Quick click on platter without drag acts as Play/Pause
    if (discDragMovedRef.current < 5) {
      handleStartStop();
    }
  };

  // Draggable S-tonearm handlers (pivot around gimbal at 160, 34)
  const computeArmAngleFromPointer = (clientX: number, clientY: number) => {
    const { x, y } = toSvgCoords(clientX, clientY);
    const vecDeg = (Math.atan2(y - TONEARM_GIMBAL_Y, x - TONEARM_GIMBAL_X) * 180) / Math.PI;
    const rawRot = normalizeAngleDelta(vecDeg - TONEARM_BASE_VECTOR_DEG);
    return Math.max(-25, Math.min(16, rawRot));
  };

  const handleArmPointerDown = (e: ReactPointerEvent<SVGGElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const nextAngle = computeArmAngleFromPointer(e.clientX, e.clientY);
    dragArmAngleRef.current = nextAngle;
    setDragArmAngle(nextAngle);
  };

  const handleArmPointerMove = (e: ReactPointerEvent<SVGGElement>) => {
    if (dragArmAngleRef.current === null) return;
    const nextAngle = computeArmAngleFromPointer(e.clientX, e.clientY);
    dragArmAngleRef.current = nextAngle;
    setDragArmAngle(nextAngle);
  };

  const handleArmPointerUp = (e: ReactPointerEvent<SVGGElement>) => {
    if (dragArmAngleRef.current === null) return;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    const finalAngle = dragArmAngleRef.current;
    dragArmAngleRef.current = null;
    setDragArmAngle(null);

    if (finalAngle >= TONEARM_DROP_THRESHOLD_DEG) {
      const ratio = Math.max(
        0,
        Math.min(1, (finalAngle - TONEARM_OUTER_DEG) / (TONEARM_INNER_DEG - TONEARM_OUTER_DEG)),
      );
      vinylAudioFoley.playNeedleDrop();
      setAmbientGroove(ratio);
      if (onNeedleDrop) {
        onNeedleDrop(ratio);
        setAmbientSpin(true);
      } else {
        setAmbientSpin(true);
        if (!isPlaying) onToggle?.();
      }
    } else {
      vinylAudioFoley.playNeedleLift();
      setAmbientSpin(false);
      setAmbientGroove(0);
      if (onNeedleLift) {
        onNeedleLift();
      } else if (isPlaying) {
        onToggle?.();
      }
    }
  };

  const handleStartStop = () => {
    if (effectivePlaying) {
      vinylAudioFoley.playNeedleLift();
      setAmbientSpin(false);
      if (isPlaying) {
        onToggle?.();
      } else {
        onNeedleLift?.();
      }
    } else {
      vinylAudioFoley.playNeedleDrop();
      if (onToggle) {
        onToggle();
      } else {
        setAmbientSpin(true);
      }
    }
  };

  const showCover = Boolean(coverUrl && !imgFailed);
  const clampedProgress = Math.max(0, Math.min(1, isPlaying ? progress : ambientGroove));
  const restingArmDeg = effectivePlaying
    ? TONEARM_OUTER_DEG + clampedProgress * (TONEARM_INNER_DEG - TONEARM_OUTER_DEG)
    : TONEARM_PARK_DEG;
  const activeArmDeg = dragArmAngle ?? restingArmDeg;
  const needleOverGroove = activeArmDeg >= TONEARM_DROP_THRESHOLD_DEG;

  return (
    <div
      ref={containerRef}
      aria-label={ariaLabel}
      className={cn(
        'relative w-[192px] h-[142px] rounded-[14px] shrink-0 select-none touch-none',
        'bg-gradient-to-br from-[#282624] to-[#171514] border border-[#3c3834]',
        'shadow-[inset_0_2px_6px_rgba(0,0,0,0.62),0_4px_12px_rgba(28,25,23,0.18)]',
        className,
      )}
    >
      {/* Recessed aluminum platter rim + interactive draggable vinyl disc */}
      <div
        draggable={false}
        onDragStart={(e) => e.preventDefault()}
        onPointerDown={handleDiscPointerDown}
        onPointerMove={handleDiscPointerMove}
        onPointerUp={handleDiscPointerUp}
        onPointerCancel={handleDiscPointerUp}
        className={cn(
          'absolute left-[13px] top-[10px] w-[122px] h-[122px] rounded-full bg-gradient-to-br from-[#524e4a] to-[#24211f] p-[4px] shadow-[inset_0_2px_4px_rgba(0,0,0,0.65)]',
          isDraggingDisc ? 'cursor-grabbing' : 'cursor-grab',
        )}
      >
        <div
          ref={rotorRef}
          className="ts-vinyl-disc relative w-full h-full grid place-items-center will-change-transform"
        >
          {/* Subtle machined rim strobe dots rotating with the platter */}
          <svg
            viewBox="0 0 114 114"
            className="pointer-events-none absolute inset-0 w-full h-full opacity-45"
            aria-hidden="true"
          >
            {Array.from({ length: 24 }).map((_, i) => {
              const rad = ((i * 15) * Math.PI) / 180;
              return (
                <circle
                  key={i}
                  cx={57 + Math.cos(rad) * 54.6}
                  cy={57 + Math.sin(rad) * 54.6}
                  r={i % 6 === 0 ? 1.1 : 0.7}
                  fill="#d6d3d1"
                />
              );
            })}
          </svg>

          {/* Center record paper label */}
          <div
            className="w-[44px] h-[44px] rounded-full overflow-hidden grid place-items-center relative shadow-[inset_0_0_0_1px_rgba(0,0,0,0.28),0_0_0_2px_#111]"
            style={showCover ? undefined : { background: getVinylLabelBackground(seed) }}
          >
            {showCover && (
              <img
                src={coverUrl!}
                alt=""
                draggable={false}
                onDragStart={(e) => e.preventDefault()}
                referrerPolicy="no-referrer"
                onError={() => setImgFailed(true)}
                className="absolute inset-0 w-full h-full object-cover pointer-events-none select-none [-webkit-user-drag:none]" loading="lazy" decoding="async"
              />
            )}
            <span className="relative z-10 w-[7px] h-[7px] rounded-full bg-gradient-to-br from-stone-100 to-stone-500 shadow-[inset_0_1px_1px_rgba(0,0,0,0.5)] ring-1 ring-black/40" />
          </div>
        </div>
      </div>

      {/* Interactive Tonearm + Hardware Start/Stop Button SVG */}
      <svg
        viewBox="0 0 192 142"
        className="absolute inset-0 w-full h-full pointer-events-none"
      >
        <defs>
          <linearGradient id="ts-turntable-metal" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#f5f5f4" />
            <stop offset="50%" stopColor="#a8a29e" />
            <stop offset="100%" stopColor="#57534e" />
          </linearGradient>
          <linearGradient id="ts-turntable-arm" x1="0" y1="0" x2="1" y2="0">
            <stop offset="0%" stopColor="#e7e5e4" />
            <stop offset="50%" stopColor="#ffffff" />
            <stop offset="100%" stopColor="#a8a29e" />
          </linearGradient>
        </defs>

        {/* Gimbal Base */}
        <circle cx={TONEARM_GIMBAL_X} cy={TONEARM_GIMBAL_Y} r="15" fill="#3b3734" stroke="#6b6560" strokeWidth="1.2" />
        <circle cx={TONEARM_GIMBAL_X} cy={TONEARM_GIMBAL_Y} r="9" fill="url(#ts-turntable-metal)" stroke="#1c1917" strokeWidth="1" />
        <circle cx={TONEARM_GIMBAL_X} cy={TONEARM_GIMBAL_Y} r="3.6" fill="#1c1917" />

        {/* Draggable Pivoting S-Tonearm Group (calibrated to land tangent on 4 o'clock grooves) */}
        <g
          onPointerDown={handleArmPointerDown}
          onPointerMove={handleArmPointerMove}
          onPointerUp={handleArmPointerUp}
          onPointerCancel={handleArmPointerUp}
          style={{
            transformOrigin: `${TONEARM_GIMBAL_X}px ${TONEARM_GIMBAL_Y}px`,
            transform: `rotate(${activeArmDeg.toFixed(2)}deg)`,
            transition:
              dragArmAngle !== null
                ? 'none'
                : 'transform 420ms cubic-bezier(0.22, 1, 0.36, 1)',
          }}
          className={cn(
            'pointer-events-auto',
            dragArmAngle !== null ? 'cursor-grabbing' : 'cursor-grab',
          )}
        >
          {/* Generous invisible hit zone along the arm & headshell */}
          <path
            d="M160 34 L150 72 Q146 84 128 91 L114 95"
            fill="none"
            stroke="transparent"
            strokeWidth="22"
            strokeLinecap="round"
          />

          {/* Counterweight (strictly collinear with upper arm shaft at +14.7deg) */}
          <rect
            x="156"
            y="12"
            width="8"
            height="10.5"
            rx="2"
            fill="url(#ts-turntable-metal)"
            transform="rotate(14.7 160 34)"
          />
          {/* Cast Shadow */}
          <path
            d="M160 34 L150 72 Q146 84 128 91 L118 94"
            fill="none"
            stroke="rgba(0,0,0,0.5)"
            strokeWidth="4.8"
            strokeLinecap="round"
            transform="translate(2,3)"
          />
          {/* Brushed Metallic S-Tube */}
          <path
            d="M160 34 L150 72 Q146 84 128 91 L118 94"
            fill="none"
            stroke="url(#ts-turntable-arm)"
            strokeWidth="3.3"
            strokeLinecap="round"
          />
          {/* Cartridge Headshell (aligned tangent to vinyl grooves at -59deg) */}
          <g transform="rotate(-59 114 95)">
            <rect
              x="107"
              y="91.5"
              width="14"
              height="7"
              rx="1.8"
              fill="#262321"
              stroke={dragArmAngle !== null && needleOverGroove ? '#f59e0b' : '#b8b2ac'}
              strokeWidth={dragArmAngle !== null ? '1.15' : '0.85'}
            />
            <rect x="108.5" y="93.5" width="3.5" height="3" rx="0.6" fill="#78716c" />
          </g>
        </g>

        {/* Recessed Brushed-Metal Start/Stop Turntable Button */}
        <g
          role="button"
          tabIndex={0}
          aria-label={ariaLabel}
          onClick={(e) => {
            e.stopPropagation();
            handleStartStop();
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              handleStartStop();
            }
          }}
          transform="translate(167, 118)"
          className="pointer-events-auto cursor-pointer focus:outline-none"
        >
          <circle
            cx="0"
            cy="0"
            r="10.5"
            fill="#141312"
            stroke={effectivePlaying ? '#f59e0b' : '#44403c'}
            strokeWidth="1.2"
          />
          <circle cx="0" cy="0" r="8" fill="url(#ts-turntable-metal)" />
          {effectivePlaying ? (
            <g fill="#1c1917">
              <rect x="-2.6" y="-3" width="1.9" height="6" rx="0.5" />
              <rect x="0.7" y="-3" width="1.9" height="6" rx="0.5" />
            </g>
          ) : (
            <polygon points="-1.8,-3.2 3.6,0 -1.8,3.2" fill="#1c1917" />
          )}
        </g>
      </svg>
    </div>
  );
}

/**
 * Tactile album sleeve with a grooved black vinyl disc peeking out of its right edge.
 * Hover slides the vinyl disc further out; when `isPlaying`, the sleeve subtly lifts
 * and the peeking disc spins smoothly.
 */
export function VinylSleeveThumb({
  coverUrl,
  title,
  seed,
  size = 'md',
  isPlaying = false,
  selected = false,
  labelBackground,
  overlay,
  className,
}: {
  coverUrl?: string | null;
  title: string;
  seed?: string;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  isPlaying?: boolean;
  selected?: boolean;
  labelBackground?: string;
  overlay?: ReactNode;
  className?: string;
}) {
  const [imgFailed, setImgFailed] = useState(false);

  useEffect(() => {
    setImgFailed(false);
  }, [coverUrl]);

  const showImg = Boolean(coverUrl && !imgFailed);
  const labelBg = labelBackground ?? getVinylLabelBackground(seed ?? title);

  if (size === 'xs') {
    return (
      <div className={cn('relative w-[48px] h-[40px] shrink-0 group/vinyl', className)}>
        <div
          className={cn(
            'absolute right-0 top-[2px] w-[36px] h-[36px] transition-transform duration-300 ease-out',
            isPlaying
              ? 'translate-x-[3px]'
              : 'group-hover:translate-x-[3px] group-hover/vinyl:translate-x-[3px]',
          )}
        >
          <div
            className={cn(
              'ts-vinyl-disc ts-vinyl-rotor w-full h-full grid place-items-center',
              isPlaying && 'ts-vinyl-playing',
            )}
          >
            <div className="w-[12px] h-[12px] rounded-full" style={{ background: labelBg }} />
          </div>
        </div>
        <div
          className="ts-sleeve w-[40px] h-[40px] relative z-10 flex items-center justify-center text-white/80"
          style={showImg ? undefined : { background: getSleeveFallbackGradient(seed ?? title) }}
        >
          {showImg ? (
            <img
              src={coverUrl!}
              alt={title}
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={() => setImgFailed(true)}
              className="w-full h-full object-cover" decoding="async"
            />
          ) : (
            <Music2 className="size-4 opacity-75" aria-hidden="true" />
          )}
          {overlay}
        </div>
      </div>
    );
  }

  if (size === 'sm') {
    return (
      <div className={cn('relative w-[84px] h-[72px] shrink-0 group/vinyl', className)}>
        <div
          className={cn(
            'absolute right-0 top-[4px] w-[64px] h-[64px] transition-transform duration-300 ease-out',
            isPlaying
              ? 'translate-x-[4px]'
              : 'group-hover:translate-x-[4px] group-hover/vinyl:translate-x-[4px]',
          )}
        >
          <div
            className={cn(
              'ts-vinyl-disc ts-vinyl-rotor w-full h-full grid place-items-center',
              isPlaying && 'ts-vinyl-playing',
            )}
          >
            <div
              className="w-[22px] h-[22px] rounded-full grid place-items-center shadow-[0_0_0_1.5px_#111]"
              style={{ background: labelBg }}
            >
              <span className="w-[4px] h-[4px] rounded-full bg-stone-200" />
            </div>
          </div>
        </div>
        <div
          className="ts-sleeve w-[72px] h-[72px] relative z-10 flex items-center justify-center text-white/85"
          style={showImg ? undefined : { background: getSleeveFallbackGradient(seed ?? title) }}
        >
          {showImg ? (
            <img
              src={coverUrl!}
              alt={title}
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={() => setImgFailed(true)}
              className="w-full h-full object-cover" decoding="async"
            />
          ) : (
            <Music2 className="size-6 opacity-70" aria-hidden="true" />
          )}
          {overlay}
        </div>
      </div>
    );
  }

  if (size === 'md') {
    return (
      <div className={cn('relative w-[124px] h-[104px] shrink-0 group/vinyl', className)}>
        <div
          className={cn(
            'absolute right-0 top-[7px] w-[90px] h-[90px] transition-transform duration-300 ease-out',
            isPlaying
              ? 'translate-x-[5px]'
              : 'group-hover:translate-x-[5px] group-hover/vinyl:translate-x-[5px]',
          )}
        >
          <div
            className={cn(
              'ts-vinyl-disc ts-vinyl-rotor w-full h-full grid place-items-center',
              isPlaying && 'ts-vinyl-playing',
            )}
          >
            <div
              className="w-[30px] h-[30px] rounded-full grid place-items-center shadow-[0_0_0_1.5px_#111]"
              style={{ background: labelBg }}
            >
              <span className="w-[5px] h-[5px] rounded-full bg-stone-200" />
            </div>
          </div>
        </div>
        <div
          className={cn(
            'ts-sleeve w-[104px] h-[104px] relative z-10 flex items-center justify-center text-white/90 transition-transform duration-300',
            isPlaying && '-translate-y-0.5',
          )}
          style={showImg ? undefined : { background: getSleeveFallbackGradient(seed ?? title) }}
        >
          {showImg ? (
            <img
              src={coverUrl!}
              alt={title}
              loading="lazy"
              referrerPolicy="no-referrer"
              onError={() => setImgFailed(true)}
              className="w-full h-full object-cover" decoding="async"
            />
          ) : (
            <Music2 className="size-7 opacity-70" aria-hidden="true" />
          )}
          {overlay}
        </div>
      </div>
    );
  }

  // size === 'lg': full responsive vinyl sleeve with slide-out hover-spin disc
  // and physical hinged gatefold opening when `selected` is true.
  // Layer order (back -> front):
  //   z-[2] Back cover board (forms the inner sleeve pocket)
  //   z-[6] Grooved vinyl disc (sandwiched INSIDE between back board and front cover)
  //   z-10  Front cover (hinges open along left spine, casting shadow onto the disc inside)
  return (
    <div
      className={cn(
        'relative w-full pr-[22px] sm:pr-[26px] group/vinyl [perspective:900px]',
        className,
      )}
    >
      {/* z-[2] Back board of record jacket (behind the vinyl so the disc sits INSIDE the pocket) */}
      <div
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute top-0 left-0 right-[22px] sm:right-[26px] aspect-square rounded-[6px] z-[2] transition-all duration-300 ease-out',
          'bg-gradient-to-br from-[#ece5d7] to-[#ddd4c1] dark:from-zinc-800 dark:to-zinc-900 border border-[#d6ccb7] dark:border-zinc-700',
          selected
            ? 'opacity-100 translate-x-[2px] shadow-[0_6px_14px_rgba(28,25,23,0.14)]'
            : 'opacity-0 translate-x-0',
        )}
      />

      {/* z-[6] Grooved vinyl disc — sandwiched BETWEEN back board (z-2) and front cover (z-10) */}
      <div
        className={cn(
          'absolute right-0 top-[6%] bottom-[6%] aspect-square z-[6] transition-transform duration-300 ease-out',
          selected
            ? 'translate-x-[11px]'
            : isPlaying
              ? 'translate-x-[6px]'
              : 'group-hover:translate-x-[7px] group-hover/vinyl:translate-x-[7px]',
        )}
      >
        <div
          className={cn(
            'ts-vinyl-disc ts-vinyl-rotor w-full h-full grid place-items-center',
            isPlaying && 'ts-vinyl-playing shadow-[0_10px_22px_rgba(0,0,0,0.45)]',
          )}
        >
          <div
            className="w-[34%] h-[34%] rounded-full grid place-items-center shadow-[0_0_0_2px_#111]"
            style={{ background: labelBg }}
          >
            <span className="w-[16%] h-[16%] rounded-full bg-stone-200 shadow-inner" />
          </div>
        </div>
      </div>

      {/* z-10 Front paper record cover (hinges open along left spine when selected) */}
      <div
        className={cn(
          'ts-sleeve relative z-10 aspect-square w-full origin-left transition-all duration-300 ease-out',
          selected
            ? '[transform:rotateY(-20deg)_translateY(-2px)] shadow-[10px_10px_20px_rgba(0,0,0,0.34)]'
            : isPlaying && '-translate-y-1',
        )}
        style={showImg ? undefined : { background: getSleeveFallbackGradient(seed ?? title) }}
      >
        {showImg ? (
          <img
            src={coverUrl!}
            alt={title}
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={() => setImgFailed(true)}
            className="w-full h-full object-cover" decoding="async"
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-white/60">
            <Music2 className="size-9" aria-hidden="true" />
          </div>
        )}
        {overlay}
      </div>
    </div>
  );
}

/**
 * Warm backlit analog VU meter dial for Hi-Fi Insights console.
 */
export function AnalogVuMeter({
  percent,
  label,
  valueText,
  subText,
  className,
}: {
  percent: number;
  label: string;
  valueText: string;
  subText?: string;
  className?: string;
}) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  // Sweep from -42deg (0%) to +42deg (100%)
  const angleDeg = -42 + (clamped / 100) * 84;

  return (
    <div className={cn('flex items-center gap-3.5 min-w-0', className)}>
      <div className="w-[74px] h-[46px] rounded-[8px] shrink-0 overflow-hidden relative bg-gradient-to-b from-[#faf4e4] to-[#efe5ce] dark:from-[#2c2519] dark:to-[#1f1911] border border-[#c8beb0] dark:border-[#4e412d] shadow-[inset_0_2px_5px_rgba(45,35,20,0.18),0_1px_0_rgba(255,255,255,0.85)] dark:shadow-[inset_0_2px_6px_rgba(0,0,0,0.6)]">
        <svg viewBox="0 0 78 48" className="w-full h-full" aria-hidden="true">
          <path
            d="M12,38 A28,28 0 0,1 66,38"
            fill="none"
            className="stroke-[#8c7e6b] dark:stroke-[#9a8668]"
            strokeWidth="1.4"
          />
          <path
            d="M52,18 A28,28 0 0,1 66,38"
            fill="none"
            stroke="#c2410c"
            strokeWidth="2.2"
          />
          <line
            x1="39"
            y1="43"
            x2="39"
            y2="14"
            className="stroke-[#1c1917] dark:stroke-[#f59e0b]"
            strokeWidth="1.7"
            strokeLinecap="round"
            style={{
              transformOrigin: '39px 43px',
              transform: `rotate(${angleDeg.toFixed(1)}deg)`,
              transition: 'transform 600ms cubic-bezier(0.22, 1, 0.36, 1)',
            }}
          />
          <circle cx="39" cy="43" r="4.5" className="fill-[#292524] dark:fill-[#78716c]" />
          <text
            x="39"
            y="34"
            textAnchor="middle"
            className="fill-[#8c7e6b] dark:fill-[#b39d7b]"
            fontSize="6.5"
            fontFamily="ui-monospace, SFMono-Regular, monospace"
          >
            VU
          </text>
        </svg>
      </div>
      <div className="min-w-0">
        <div className="text-[11.5px] text-stone-500 dark:text-zinc-400 truncate">{label}</div>
        <div className="text-2xl font-bold font-mono tabular-nums tracking-tight text-stone-900 dark:text-zinc-100 leading-tight">
          {valueText}
        </div>
        {subText && (
          <div className="text-[11px] text-stone-400 dark:text-zinc-500 truncate mt-0.5">
            {subText}
          </div>
        )}
      </div>
    </div>
  );
}

export function VinylCheckButton({
  checked,
  selectionActive = false,
  variant = 'overlay',
  onClick,
  ariaLabel,
  className,
}: {
  checked: boolean;
  selectionActive?: boolean;
  variant?: 'overlay' | 'inline';
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  ariaLabel: string;
  className?: string;
}) {
  if (variant === 'inline') {
    return (
      <button
        type="button"
        role="checkbox"
        aria-checked={checked}
        aria-label={ariaLabel}
        onClick={onClick}
        className={cn(
          'size-[18px] rounded-[5px] border grid place-items-center shrink-0 transition-colors duration-150 cursor-pointer focus:outline-none',
          checked
            ? 'bg-stone-900 border-stone-900 text-white dark:bg-zinc-100 dark:border-zinc-100 dark:text-zinc-900'
            : 'bg-white/85 dark:bg-zinc-900 border-stone-300 dark:border-zinc-600 text-transparent hover:border-stone-600 dark:hover:border-zinc-400',
          className,
        )}
      >
        <Check className="size-3 stroke-[2.75]" aria-hidden="true" />
      </button>
    );
  }

  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={onClick}
      className={cn(
        'h-5 rounded-[6px] border flex items-center justify-center backdrop-blur-xs overflow-hidden transition-[width,margin,opacity,background-color,border-color] duration-150 cursor-pointer shrink-0 focus:outline-none',
        checked
          ? 'w-5 bg-stone-900/95 border-white/25 text-white dark:bg-zinc-100 dark:border-black/15 dark:text-zinc-900 opacity-100 shadow-xs'
          : selectionActive
            ? 'w-5 bg-black/45 border-white/65 text-transparent opacity-100 hover:bg-black/65 hover:border-white'
            : 'w-0 -mr-1 opacity-0 bg-black/45 border-white/65 text-transparent group-hover:w-5 group-hover:mr-0 group-hover:opacity-100 hover:bg-black/65 hover:border-white',
        className,
      )}
    >
      <Check className="size-3 stroke-[2.75] shrink-0" aria-hidden="true" />
    </button>
  );
}

/**
 * Miniature animated Hi-Fi LED level meter bars (for dark desktop player strip).
 */
export function HiFiLedBars({ active }: { active: boolean }) {
  return (
    <div
      className="inline-flex items-end gap-[2.5px] h-[18px] px-1.5 py-[3px] rounded-md bg-[#11100f] border border-[#33302d] shrink-0"
      aria-hidden="true"
    >
      <span
        className={cn(
          'w-[3px] rounded-[1px] bg-emerald-500',
          active ? 'h-[11px] animate-ts-eq-1' : 'h-[4px] opacity-40',
        )}
      />
      <span
        className={cn(
          'w-[3px] rounded-[1px] bg-emerald-500',
          active ? 'h-[13px] animate-ts-eq-2' : 'h-[5px] opacity-40',
        )}
      />
      <span
        className={cn(
          'w-[3px] rounded-[1px] bg-emerald-400',
          active ? 'h-[9px] animate-ts-eq-3' : 'h-[4px] opacity-40',
        )}
      />
      <span
        className={cn(
          'w-[3px] rounded-[1px] bg-amber-400',
          active ? 'h-[14px] animate-ts-eq-1' : 'h-[3px] opacity-35',
        )}
      />
      <span
        className={cn(
          'w-[3px] rounded-[1px] bg-emerald-500',
          active ? 'h-[10px] animate-ts-eq-2' : 'h-[4px] opacity-40',
        )}
      />
    </div>
  );
}
