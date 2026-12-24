import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ExternalLink,
  Headphones,
  Loader2,
  Music2,
  Pause,
  Play,
  RefreshCw,
} from 'lucide-react';
import type { DashboardIntroQuizDto, DashboardIntroQuizMode, Platform } from '@tunesync/shared';
import { api } from '../api';
import { useI18n } from '../lib/i18n';
import { getTrackLinks } from './TrackOpenLinks';
import { cn } from './ui';

interface DailyIntroQuizCardProps {
  currentUserId: string;
  initialQuiz: DashboardIntroQuizDto | null;
  onNotify: (msg: string, isError?: boolean) => void;
}

interface StreakRecord {
  lastCorrectDate: string;
  streak: number;
}

interface QuizAnswerRecord {
  selectedKey: string | null;
  revealed: boolean;
}

interface PersistedQuizState {
  dateKey: string;
  mode: DashboardIntroQuizMode;
  round: number;
  currentQuiz: DashboardIntroQuizDto | null;
  answers: Record<string, QuizAnswerRecord>;
  dailyAttempted: boolean;
}

const STREAK_KEY_PREFIX = 'tunesync:intro-quiz-streak:';
const STATE_KEY_PREFIX = 'tunesync:intro-quiz-state:';
const SEEN_KEYS_PREFIX = 'tunesync:intro-quiz-seen:';

function readSeenQuizKeys(userId: string): string[] {
  try {
    const raw = localStorage.getItem(`${SEEN_KEYS_PREFIX}${userId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((k): k is string => typeof k === 'string' && k.length > 0).slice(0, 80)
      : [];
  } catch {
    return [];
  }
}

function recordSeenQuizKey(userId: string, answerKey: string): string[] {
  const prev = readSeenQuizKeys(userId);
  const next = [answerKey, ...prev.filter((k) => k !== answerKey)].slice(0, 80);
  try {
    localStorage.setItem(`${SEEN_KEYS_PREFIX}${userId}`, JSON.stringify(next));
  } catch {
    // Ignore storage quota errors
  }
  return next;
}
const OPTION_INDICES = ['01', '02', '03', '04'] as const;
const LAUNCH_ORDER: Platform[] = [
  'spotify',
  'apple_music',
  'netease',
  'qqmusic',
  'tidal',
  'deezer',
  'youtube_music',
  'qobuz',
];

function HandwrittenCheckMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <path
        d="M3.8 13.4c1.9 1.4 3.6 3.3 5.1 5.4.35.48 1.05.42 1.34-.1 2.2-4.05 5.65-9.15 10.35-13.65"
        stroke="currentColor"
        strokeWidth="2.15"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M8.6 18.3c.4.45.95.4 1.25-.1 1.3-2.35 3.1-5.2 5.4-8.05"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
        opacity="0.3"
      />
    </svg>
  );
}

function HandwrittenCrossMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" className={className}>
      <path
        d="M5.6 6.4c3.9 3.2 8.1 7.4 12.8 11.9"
        stroke="currentColor"
        strokeWidth="2.1"
        strokeLinecap="round"
      />
      <path
        d="M19.1 5.3c-4.6 4.1-9.4 8.7-14.2 13.5"
        stroke="currentColor"
        strokeWidth="2.2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function formatClock(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return '0:00';
  const total = Math.floor(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function readStreak(userId: string): StreakRecord {
  try {
    const raw = window.localStorage.getItem(`${STREAK_KEY_PREFIX}${userId}`);
    if (!raw) return { lastCorrectDate: '', streak: 0 };
    const parsed = JSON.parse(raw) as Partial<StreakRecord>;
    return {
      lastCorrectDate: typeof parsed.lastCorrectDate === 'string' ? parsed.lastCorrectDate : '',
      streak: Number.isFinite(parsed.streak) ? Number(parsed.streak) : 0,
    };
  } catch {
    return { lastCorrectDate: '', streak: 0 };
  }
}

function recordDailyCorrectStreak(userId: string, dateKey: string): number {
  const prev = readStreak(userId);
  if (prev.lastCorrectDate === dateKey) return prev.streak;

  let nextStreak = 1;
  if (prev.lastCorrectDate) {
    const prevDate = new Date(`${prev.lastCorrectDate}T00:00:00Z`);
    const curDate = new Date(`${dateKey}T00:00:00Z`);
    const diffDays = Math.round((curDate.getTime() - prevDate.getTime()) / 86_400_000);
    if (diffDays === 1) {
      nextStreak = prev.streak + 1;
    }
  }
  try {
    window.localStorage.setItem(
      `${STREAK_KEY_PREFIX}${userId}`,
      JSON.stringify({ lastCorrectDate: dateKey, streak: nextStreak }),
    );
  } catch {
    // ignore
  }
  return nextStreak;
}

function readPersistedQuizState(userId: string, expectedDateKey?: string): PersistedQuizState | null {
  try {
    const raw = window.localStorage.getItem(`${STATE_KEY_PREFIX}${userId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedQuizState>;
    if (!parsed || typeof parsed.dateKey !== 'string') return null;
    if (expectedDateKey && parsed.dateKey !== expectedDateKey) return null;
    const mode: DashboardIntroQuizMode =
      parsed.mode === 'title' || parsed.mode === 'artist' ? parsed.mode : 'mixed';
    const round = Number.isFinite(parsed.round) ? Number(parsed.round) : 0;
    const answers: Record<string, QuizAnswerRecord> =
      parsed.answers && typeof parsed.answers === 'object' ? parsed.answers : {};
    return {
      dateKey: parsed.dateKey,
      mode,
      round,
      currentQuiz: parsed.currentQuiz ?? null,
      answers,
      dailyAttempted: Boolean(parsed.dailyAttempted),
    };
  } catch {
    return null;
  }
}

function writePersistedQuizState(userId: string, state: PersistedQuizState): void {
  try {
    window.localStorage.setItem(`${STATE_KEY_PREFIX}${userId}`, JSON.stringify(state));
  } catch {
    // ignore storage quota / private mode errors
  }
}

export function DailyIntroQuizCard({
  currentUserId,
  initialQuiz,
  onNotify,
}: DailyIntroQuizCardProps) {
  const { t } = useI18n();

  const resolveInitial = () => {
    const saved = readPersistedQuizState(currentUserId, initialQuiz?.dateKey);
    const activeQuiz = saved?.currentQuiz ?? initialQuiz;
    const ans = activeQuiz ? saved?.answers[activeQuiz.quizId] : undefined;
    return {
      quiz: activeQuiz,
      mode: saved?.mode ?? ('mixed' as DashboardIntroQuizMode),
      round: saved?.round ?? (activeQuiz?.round ?? 0),
      selectedKey: ans?.selectedKey ?? null,
      revealed: Boolean(ans?.revealed),
    };
  };

  const initialState = resolveInitial();
  const [quiz, setQuiz] = useState<DashboardIntroQuizDto | null>(initialState.quiz);
  const [mode, setMode] = useState<DashboardIntroQuizMode>(initialState.mode);
  const [round, setRound] = useState<number>(initialState.round);
  const [loadingNext, setLoadingNext] = useState(false);

  const [selectedKey, setSelectedKey] = useState<string | null>(initialState.selectedKey);
  const [revealed, setRevealed] = useState(initialState.revealed);
  const [streak, setStreak] = useState<number>(() => readStreak(currentUserId).streak);

  // Isolated quiz preview audio (never leaks title to the bottom mini-player)
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const resolvedUrlRef = useRef<Map<string, string>>(new Map());
  const [loadingAudio, setLoadingAudio] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [currentSec, setCurrentSec] = useState(0);
  const [durationSec, setDurationSec] = useState(30);
  const [noPreview, setNoPreview] = useState(false);
  const lastTimeUpdateTsRef = useRef(0);

  const stopQuizAudio = useCallback(() => {
    const audio = audioRef.current;
    if (audio) {
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
    }
    setPlaying(false);
    setCurrentSec(0);
    setDurationSec(30);
  }, []);

  // Re-hydrate cleanly when switching accounts or rolling over to a new calendar day
  const initialDateKey = initialQuiz?.dateKey;
  useEffect(() => {
    stopQuizAudio();
    setStreak(readStreak(currentUserId).streak);
    const saved = readPersistedQuizState(currentUserId, initialDateKey);
    const activeQuiz = saved?.currentQuiz ?? initialQuiz;
    const ans = activeQuiz ? saved?.answers[activeQuiz.quizId] : undefined;
    setQuiz(activeQuiz);
    setMode(saved?.mode ?? 'mixed');
    setRound(saved?.round ?? (activeQuiz?.round ?? 0));
    setSelectedKey(ans?.selectedKey ?? null);
    setRevealed(Boolean(ans?.revealed));
    setNoPreview(false);
  }, [currentUserId, initialDateKey, stopQuizAudio]);

  useEffect(() => {
    return () => stopQuizAudio();
  }, [stopQuizAudio]);

  const persistProgress = useCallback(
    (patch: {
      nextQuiz: DashboardIntroQuizDto;
      nextMode: DashboardIntroQuizMode;
      nextRound: number;
      answerRecord?: QuizAnswerRecord;
      markDailyAttempted?: boolean;
    }) => {
      const prev = readPersistedQuizState(currentUserId, patch.nextQuiz.dateKey);
      const nextAnswers: Record<string, QuizAnswerRecord> = { ...(prev?.answers ?? {}) };
      if (patch.answerRecord) {
        nextAnswers[patch.nextQuiz.quizId] = patch.answerRecord;
      }
      writePersistedQuizState(currentUserId, {
        dateKey: patch.nextQuiz.dateKey,
        mode: patch.nextMode,
        round: patch.nextRound,
        currentQuiz: patch.nextQuiz,
        answers: nextAnswers,
        dailyAttempted: Boolean(prev?.dailyAttempted || patch.markDailyAttempted),
      });
    },
    [currentUserId],
  );

  const handleTogglePlay = async () => {
    if (!quiz) return;
    const audio = audioRef.current;
    if (!audio) return;

    if (playing) {
      audio.pause();
      setPlaying(false);
      return;
    }

    if (audio.src && audio.readyState >= 2) {
      try {
        await audio.play();
        setPlaying(true);
      } catch {
        onNotify(t('common.browserBlockedOrFailed'), true);
      }
      return;
    }

    setLoadingAudio(true);
    setNoPreview(false);
    try {
      let url = quiz.answer.previewUrl || resolvedUrlRef.current.get(quiz.answerKey) || null;
      if (!url) {
        const res = await api.getLibraryPreview({
          title: quiz.answer.title,
          artist: quiz.answer.artists[0],
          isrc: quiz.answer.isrc,
        });
        url = res.previewUrl ?? null;
        if (url) resolvedUrlRef.current.set(quiz.answerKey, url);
      }
      if (!url) {
        setNoPreview(true);
        return;
      }
      audio.src = url;
      audio.volume = 0.85;
      audio.currentTime = 0;
      await audio.play();
      setPlaying(true);
    } catch {
      setNoPreview(true);
    } finally {
      setLoadingAudio(false);
    }
  };

  const handleChooseOption = (optionKey: string) => {
    if (!quiz || revealed) return;
    const prev = readPersistedQuizState(currentUserId, quiz.dateKey);
    // Double-guard: if this quizId was already answered/revealed today, lock it without allowing re-guess
    if (prev?.answers[quiz.quizId]?.revealed) {
      setSelectedKey(prev.answers[quiz.quizId]!.selectedKey);
      setRevealed(true);
      return;
    }

    setSelectedKey(optionKey);
    setRevealed(true);

    const isDailyFirstAttempt = quiz.round === 0 && !prev?.dailyAttempted;
    persistProgress({
      nextQuiz: quiz,
      nextMode: mode,
      nextRound: round,
      answerRecord: { selectedKey: optionKey, revealed: true },
      markDailyAttempted: quiz.round === 0,
    });

    if (isDailyFirstAttempt && optionKey === quiz.answerKey) {
      const nextStreak = recordDailyCorrectStreak(currentUserId, quiz.dateKey);
      setStreak(nextStreak);
    }
  };

  const handleRevealAnswer = () => {
    if (!quiz || revealed) return;
    setRevealed(true);
    persistProgress({
      nextQuiz: quiz,
      nextMode: mode,
      nextRound: round,
      answerRecord: { selectedKey: null, revealed: true },
      markDailyAttempted: quiz.round === 0,
    });
  };

  const fetchQuizRound = async (nextRound: number, nextMode: DashboardIntroQuizMode) => {
    stopQuizAudio();
    setLoadingNext(true);
    setNoPreview(false);
    try {
      const seenKeys = quiz?.answerKey
        ? recordSeenQuizKey(currentUserId, quiz.answerKey)
        : readSeenQuizKeys(currentUserId);
      const res = await api.getDashboardIntroQuiz({
        round: nextRound,
        excludeKey: quiz?.answerKey,
        excludeKeys: seenKeys.slice(0, 50),
        mode: nextMode,
      });
      if (res.quiz) {
        recordSeenQuizKey(currentUserId, res.quiz.answerKey);
        const saved = readPersistedQuizState(currentUserId, res.quiz.dateKey);
        const existingAns = saved?.answers[res.quiz.quizId];
        setQuiz(res.quiz);
        setRound(nextRound);
        setSelectedKey(existingAns?.selectedKey ?? null);
        setRevealed(Boolean(existingAns?.revealed));
        persistProgress({
          nextQuiz: res.quiz,
          nextMode,
          nextRound,
        });
      }
    } catch (err) {
      onNotify(err instanceof Error ? err.message : String(err), true);
    } finally {
      setLoadingNext(false);
    }
  };

  const handleNextRound = () => {
    void fetchQuizRound(round + 1, mode);
  };

  const handleSwitchMode = (nextMode: DashboardIntroQuizMode) => {
    if (nextMode === mode && !loadingNext) return;
    setMode(nextMode);
    void fetchQuizRound(round + 1, nextMode);
  };

  const handleOpenAnswerInApp = () => {
    if (!quiz) return;
    const ans = quiz.answer;
    const map = ans.platformTracks ?? { [ans.platform]: ans.trackId };
    let chosenPlatform = ans.platform;
    let chosenId = ans.trackId;
    for (const p of LAUNCH_ORDER) {
      if (map[p]) {
        chosenPlatform = p;
        chosenId = map[p]!;
        break;
      }
    }
    const links = getTrackLinks({
      platform: chosenPlatform,
      trackId: chosenId,
      title: ans.title,
      artists: ans.artists,
      album: ans.album,
    });
    if (links.appUrl) {
      window.location.href = links.appUrl;
    } else if (links.webUrl) {
      window.open(links.webUrl, '_blank', 'noopener,noreferrer');
    }
  };

  if (!quiz) return null;

  const isCorrect = revealed && selectedKey === quiz.answerKey;
  const isWrongPick = revealed && selectedKey !== null && selectedKey !== quiz.answerKey;
  const questionType = quiz.questionType ?? 'guess_title';
  const isGuessArtist = questionType === 'guess_artist';
  const isSameArtistHard = !isGuessArtist && Boolean(quiz.sameArtistChallenge);
  const answerArtistText = quiz.answer.artists[0] || quiz.answer.artists.join(' / ');
  const progressPct =
    durationSec > 0 ? Math.min(100, (currentSec / durationSec) * 100) : 0;

  const modeTabs: Array<{ id: DashboardIntroQuizMode; label: string }> = [
    { id: 'mixed', label: t('home.quizModeMixed') },
    { id: 'title', label: t('home.quizModeTitle') },
    { id: 'artist', label: t('home.quizModeArtist') },
  ];

  const questionCue = isGuessArtist
    ? t('home.quizBadgeArtist')
    : isSameArtistHard
      ? `${t('home.quizBadgeTitle')} · ${t('home.quizBadgeSameArtist')}`
      : t('home.quizBadgeTitle');

  const unrevealedHint = isGuessArtist
    ? t('home.quizPlayHintArtist')
    : isSameArtistHard
      ? t('home.quizPlayHintSameArtist')
      : t('home.quizPlayHintTitle');

  return (
    <section className="rounded-2xl border border-stone-200/90 dark:border-zinc-800 bg-white dark:bg-zinc-900/90 flex flex-col justify-between overflow-hidden shadow-2xs h-full">
      {/* Header — mirrors DailyLyricCard (px-5 py-4, quiet typography, no candy badges) */}
      <div className="px-5 py-4 border-b border-stone-200/70 dark:border-zinc-800/80 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 min-w-0">
          <Headphones className="size-4 text-stone-500 dark:text-zinc-400 shrink-0" />
          <h3 className="text-[14px] font-semibold text-stone-900 dark:text-zinc-100 truncate">
            {t('home.quizEyebrow')}
          </h3>
          <span className="text-stone-300 dark:text-zinc-700 text-xs">·</span>
          <span className="text-xs font-mono text-stone-400 dark:text-zinc-500 shrink-0">
            {quiz.round === 0
              ? t('home.quizDailyTag')
              : `#${quiz.round + 1}`}
          </span>
          {streak > 0 && (
            <>
              <span className="text-stone-300 dark:text-zinc-700 text-xs">·</span>
              <span className="text-xs font-mono text-stone-500 dark:text-zinc-400 shrink-0">
                {t('home.quizStreak', { count: streak })}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-3 shrink-0">
          {/* Understated typographic mode switcher */}
          <div
            role="tablist"
            aria-label={t('home.quizEyebrow')}
            className="inline-flex items-center gap-2.5 text-xs"
          >
            {modeTabs.map((tab) => {
              const active = mode === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  disabled={loadingNext}
                  onClick={() => handleSwitchMode(tab.id)}
                  className={cn(
                    'transition-colors cursor-pointer disabled:opacity-50',
                    active
                      ? 'font-semibold text-stone-900 dark:text-zinc-100'
                      : 'font-normal text-stone-400 dark:text-zinc-500 hover:text-stone-700 dark:hover:text-zinc-300',
                  )}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            disabled={loadingNext}
            onClick={handleNextRound}
            className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg text-xs font-medium text-stone-600 dark:text-zinc-300 bg-white dark:bg-zinc-800/80 border border-stone-200/80 dark:border-zinc-700 hover:text-stone-900 dark:hover:text-zinc-100 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={cn('size-3', loadingNext && 'animate-spin')} />
            <span>{t('home.quizNextBtn')}</span>
          </button>
        </div>
      </div>

      {/* Body: Editorial Cue + Unified Hairline-Divided 2x2 Tracklist */}
      <div className="px-5 py-4 flex-1 flex flex-col justify-center gap-3">
        <div className="flex items-center justify-between gap-2 min-w-0">
          <div className="flex items-center gap-1.5 min-w-0 text-xs">
            <span className="font-medium text-stone-700 dark:text-zinc-200 shrink-0">
              {questionCue}
            </span>
            <span className="text-stone-300 dark:text-zinc-700 shrink-0">·</span>
            <span className="text-stone-400 dark:text-zinc-500 truncate">
              {unrevealedHint}
            </span>
          </div>

          {!revealed && (
            <button
              type="button"
              onClick={handleRevealAnswer}
              className="text-xs text-stone-400 dark:text-zinc-500 hover:text-stone-700 dark:hover:text-zinc-300 transition-colors cursor-pointer shrink-0"
            >
              {t('home.quizRevealBtn')}
            </button>
          )}
        </div>

        {/* Hairline 2x2 Grid (zero boxy cards, zero neon borders) */}
        <div className="rounded-xl border border-stone-200/85 dark:border-zinc-800 overflow-hidden grid grid-cols-1 sm:grid-cols-2 gap-px bg-stone-200/75 dark:bg-zinc-800/80">
          {quiz.options.map((opt, idx) => {
            const isAnswer = opt.key === quiz.answerKey;
            const isPicked = opt.key === selectedKey;
            const showRight = revealed && isAnswer;
            const showWrong = revealed && isPicked && !isAnswer;
            const primaryLabel = isGuessArtist
              ? opt.primaryArtist || opt.artists[0] || opt.title
              : opt.title;
            const revealedSub = isGuessArtist
              ? isAnswer
                ? `${quiz.answer.title}${quiz.answer.releaseYear ? ` · ${quiz.answer.releaseYear}` : ''}`
                : `${opt.title}${opt.releaseYear ? ` · ${opt.releaseYear}` : ''}`
              : `${opt.artists.join(' / ')}${opt.releaseYear ? ` · ${opt.releaseYear}` : ''}`;

            return (
              <button
                key={opt.key}
                type="button"
                disabled={revealed}
                onClick={() => handleChooseOption(opt.key)}
                className={cn(
                  'min-h-[56px] px-3.5 py-2.5 text-left flex items-center gap-3 transition-colors min-w-0',
                  !revealed &&
                    'bg-white dark:bg-zinc-900 hover:bg-stone-50 dark:hover:bg-zinc-800/75 cursor-pointer',
                  showRight && 'bg-stone-50/95 dark:bg-zinc-800/80',
                  showWrong && 'bg-white dark:bg-zinc-900',
                  revealed && !showRight && !showWrong && 'bg-white dark:bg-zinc-900',
                )}
              >
                <span
                  className={cn(
                    'text-[11px] font-mono tabular-nums w-4 shrink-0',
                    showRight
                      ? 'text-stone-900 dark:text-zinc-100 font-semibold'
                      : 'text-stone-400 dark:text-zinc-500',
                    revealed && !showRight && !showWrong && 'opacity-45',
                  )}
                >
                  {OPTION_INDICES[idx]}
                </span>

                <div
                  className={cn(
                    'min-w-0 flex-1',
                    revealed && !showRight && !showWrong && 'opacity-45',
                  )}
                >
                  <div
                    className={cn(
                      'text-[13px] truncate',
                      showRight
                        ? 'font-semibold text-stone-900 dark:text-zinc-100'
                        : showWrong
                          ? 'font-medium text-stone-500 dark:text-zinc-400 line-through decoration-stone-400/70'
                          : 'font-medium text-stone-800 dark:text-zinc-200',
                    )}
                  >
                    {primaryLabel}
                  </div>
                  {revealed && (
                    <div className="text-[11px] text-stone-500 dark:text-zinc-400 truncate mt-0.5">
                      {revealedSub}
                    </div>
                  )}
                </div>

                {showRight && (
                  <HandwrittenCheckMark className="size-[18px] text-emerald-700 dark:text-emerald-400 shrink-0" />
                )}
                {showWrong && (
                  <HandwrittenCrossMark className="size-[18px] text-rose-500/85 dark:text-rose-400 shrink-0" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Footer Listening Deck — exact structural mirror of DailyLyricCard's Footer Track Bar */}
      <div className="px-5 py-3.5 border-t border-stone-200/70 dark:border-zinc-800/80 bg-stone-50/45 dark:bg-zinc-950/30 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0 flex-1">
          {/* Tactile Clickable Album Sleeve (exact size-10 matching DailyLyricCard) */}
          <button
            type="button"
            disabled={loadingAudio}
            onClick={() => void handleTogglePlay()}
            aria-label={playing ? t('home.quizPauseBtn') : t('home.quizPlayBtn')}
            className="group/q relative size-10 rounded-lg overflow-hidden shrink-0 ring-1 ring-stone-200/90 dark:ring-zinc-700 bg-stone-100 dark:bg-zinc-800 cursor-pointer disabled:opacity-70"
          >
            {quiz.answer.coverUrl ? (
              <img
                src={quiz.answer.coverUrl}
                alt={revealed ? quiz.answer.title : '?'}
                referrerPolicy="no-referrer"
                className={cn(
                  'size-full object-cover transition-all duration-500',
                  !revealed && 'blur-md scale-125 brightness-75',
                )} loading="lazy" decoding="async"
              />
            ) : (
              <div className="size-full grid place-items-center text-stone-400">
                <Music2 className="size-4" />
              </div>
            )}
            <span
              className={cn(
                'absolute inset-0 bg-black/40 text-white grid place-items-center transition-opacity',
                !revealed || playing || loadingAudio
                  ? 'opacity-100'
                  : 'opacity-0 group-hover/q:opacity-100',
              )}
            >
              {loadingAudio ? (
                <Loader2 className="size-3.5 animate-spin" />
              ) : playing ? (
                <Pause className="size-3.5" />
              ) : (
                <Play className="size-3.5 translate-x-[0.5px]" />
              )}
            </span>
          </button>

          {/* Two-line Audio Info + Ultra-slim Hairline Scrubber */}
          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2 min-w-0">
              {noPreview ? (
                <span className="text-xs text-stone-500 dark:text-zinc-400 truncate">
                  {t('home.quizNoPreview')}
                </span>
              ) : revealed ? (
                <span className="text-[13px] font-medium text-stone-900 dark:text-zinc-100 truncate">
                  {quiz.answer.title}
                  <span className="font-normal text-stone-500 dark:text-zinc-400">
                    {' '}
                    · {answerArtistText}
                  </span>
                </span>
              ) : (
                <button
                  type="button"
                  disabled={loadingAudio}
                  onClick={() => void handleTogglePlay()}
                  className="text-[12.5px] font-medium text-stone-700 dark:text-zinc-200 hover:text-stone-900 dark:hover:text-zinc-100 truncate cursor-pointer text-left"
                >
                  {loadingAudio
                    ? t('home.quizLoadingAudio')
                    : playing
                      ? t('home.quizPlayingLabel')
                      : t('home.quizTapCoverPlay')}
                </button>
              )}

              <span className="text-[11px] font-mono tabular-nums shrink-0">
                {revealed ? (
                  <span
                    className={
                      isCorrect
                        ? 'text-emerald-700 dark:text-emerald-400 font-medium'
                        : isWrongPick
                          ? 'text-rose-500/90 dark:text-rose-400 font-medium'
                          : 'text-stone-400 dark:text-zinc-500'
                    }
                  >
                    {isCorrect
                      ? t('home.quizStatusCorrect')
                      : isWrongPick
                        ? t('home.quizStatusWrong')
                        : t('home.quizStatusRevealed')}
                  </span>
                ) : (
                  <span className="text-stone-400 dark:text-zinc-500">
                    {formatClock(currentSec)} / {formatClock(durationSec)}
                  </span>
                )}
              </span>
            </div>

            <div className="mt-2 h-[3px] w-full rounded-full bg-stone-200/85 dark:bg-zinc-800 overflow-hidden">
              <div
                className="h-full rounded-full bg-stone-900 dark:bg-zinc-100 transition-[width] duration-150"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        </div>

        {revealed && (
          <button
            type="button"
            onClick={handleOpenAnswerInApp}
            title={t('home.quizOpenApp')}
            aria-label={t('home.quizOpenApp')}
            className="inline-flex items-center gap-1 text-xs font-medium text-stone-500 dark:text-zinc-400 hover:text-stone-900 dark:hover:text-zinc-100 transition-colors cursor-pointer shrink-0"
          >
            <ExternalLink className="size-3.5" />
          </button>
        )}
      </div>

      {/* Isolated quiz audio element */}
      <audio
        ref={audioRef}
        preload="none"
        playsInline
        className="hidden"
        onLoadedMetadata={() => {
          const audio = audioRef.current;
          if (audio && Number.isFinite(audio.duration) && audio.duration > 0) {
            setDurationSec(audio.duration);
          }
        }}
        onTimeUpdate={() => {
          const audio = audioRef.current;
          if (!audio) return;
          const now = performance.now();
          if (!audio.paused && now - lastTimeUpdateTsRef.current < 250) return;
          lastTimeUpdateTsRef.current = now;
          setCurrentSec(audio.currentTime);
          if (Number.isFinite(audio.duration) && audio.duration > 0) {
            setDurationSec(audio.duration);
          }
        }}
        onEnded={() => {
          setPlaying(false);
          setCurrentSec(0);
        }}
        onError={() => {
          setPlaying(false);
          setNoPreview(true);
        }}
      />
    </section>
  );
}
