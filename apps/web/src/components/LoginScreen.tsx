import { useEffect, useState, type FormEvent } from 'react';
import { AlertCircle, ArrowRight, Eye, EyeOff, Languages, Loader2, Moon, Sun, User } from 'lucide-react';
import type { AuthStatusDto, SystemVersionStatusDto } from '@tunesync/shared';
import { api } from '../api';
import { useI18n, type Locale } from '../lib/i18n';
import tunesyncLogo from '../assets/tunesync-logo.svg';
import { Button, cn } from './ui';

interface Props {
  theme: 'light' | 'dark';
  authStatus?: AuthStatusDto | null;
  versionStatus?: SystemVersionStatusDto | null;
  onToggleTheme: () => void;
  onAuthenticated: (status: AuthStatusDto) => void;
}

function formatClock(now: Date, locale: Locale): { time: string; date: string } {
  const hh = String(now.getHours()).padStart(2, '0');
  const mm = String(now.getMinutes()).padStart(2, '0');
  if (locale === 'en-US') {
    const date = now.toLocaleDateString('en-US', {
      weekday: 'long',
      month: 'short',
      day: 'numeric',
    });
    return { time: `${hh}:${mm}`, date };
  }
  const date = now.toLocaleDateString('zh-CN', {
    month: 'long',
    day: 'numeric',
    weekday: 'long',
  });
  return { time: `${hh}:${mm}`, date };
}

export function LoginScreen({ theme, authStatus, versionStatus, onToggleTheme, onAuthenticated }: Props) {
  const { locale, toggleLocale, t } = useI18n();
  const [now, setNow] = useState<Date>(() => new Date());
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [shakeKey, setShakeKey] = useState(0);
  const isMultiUser = Boolean(authStatus?.multiUserEnabled);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const { time, date } = formatClock(now, locale);
  const isDark = theme === 'dark';

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!password || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await api.login({
        ...(isMultiUser && username.trim() ? { username: username.trim() } : {}),
        password,
        rememberMe,
      });
      setPassword('');
      onAuthenticated(res.status);
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : t('login.incorrectAccessPasswordPlease'),
      );
      setShakeKey((k) => k + 1);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="relative min-h-screen overflow-hidden select-none flex flex-col justify-between bg-slate-100 dark:bg-zinc-950 text-slate-900 dark:text-zinc-100">
      {/* Cohesive Ambient Motion Backdrop (matches Tunesync slate/zinc canvas + Cobalt blue brand accent) */}
      <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden="true">
        {/* Subtle Architectural Dot Grid (gives frosted glass crisp texture to refract) */}
        <div
          className="absolute inset-0 opacity-[0.45] dark:opacity-[0.22]"
          style={{
            backgroundImage: isDark
              ? 'radial-gradient(rgba(148,163,184,0.28) 1px, transparent 1px)'
              : 'radial-gradient(rgba(100,116,139,0.22) 1px, transparent 1px)',
            backgroundSize: '24px 24px',
          }}
        />

        {/* Animated Soft Cobalt & Sky Ambient Light Ribbons */}
        <div className="animate-lockscreen-a absolute -top-[18%] left-[12%] h-[520px] w-[520px] rounded-full bg-blue-500/20 dark:bg-blue-600/24 blur-[110px]" />
        <div className="animate-lockscreen-b absolute -bottom-[20%] right-[10%] h-[540px] w-[540px] rounded-full bg-sky-400/22 dark:bg-cyan-500/18 blur-[120px]" />
        <div className="animate-lockscreen-c absolute top-[38%] left-1/2 -translate-x-1/2 h-[360px] w-[580px] rounded-full bg-blue-400/15 dark:bg-blue-500/14 blur-[100px]" />

        {/* 2-Layer Balanced Calm Water Swell (crisp subtle contour + serene continuous flow) */}
        <div className="absolute inset-x-0 bottom-0 h-[52vh] min-h-[300px] max-h-[540px] overflow-hidden">
          {/* Layer 1: Wide Calm Swell (1440px period, ±28px curve, flowing left in 30s) */}
          <svg
            viewBox="0 0 2880 420"
            preserveAspectRatio="none"
            className="animate-water-slow absolute bottom-0 left-0 h-full w-[200%] blur-[0.75px] will-change-transform"
          >
            <defs>
              <linearGradient id="ts-water-1" x1="0%" y1="0%" x2="0%" y2="100%">
                <stop offset="0%" stopColor="#3B82F6" stopOpacity={isDark ? '0.13' : '0.09'} />
                <stop offset="68%" stopColor="#0EA5E9" stopOpacity={isDark ? '0.06' : '0.045'} />
                <stop offset="100%" stopColor="#0EA5E9" stopOpacity="0" />
              </linearGradient>
            </defs>
            <path
              d="M0,120 C240,92 480,92 720,120 C960,148 1200,148 1440,120 C1680,92 1920,92 2160,120 C2400,148 2640,148 2880,120 L2880,420 L0,420 Z"
              fill="url(#ts-water-1)"
            />
            <path
              d="M0,120 C240,92 480,92 720,120 C960,148 1200,148 1440,120 C1680,92 1920,92 2160,120 C2400,148 2640,148 2880,120"
              fill="none"
              stroke={isDark ? 'rgba(125,211,252,0.12)' : 'rgba(255,255,255,0.34)'}
              strokeWidth="1"
            />
          </svg>

          {/* Layer 2: Counter-Flowing Calm Current (1440px period, ±22px curve, flowing right in 22s) */}
          <svg
            viewBox="0 0 2880 420"
            preserveAspectRatio="none"
            className="animate-water-mid absolute bottom-0 left-0 h-[82%] w-[200%] blur-[0.5px] will-change-transform"
          >
            <defs>
              <linearGradient id="ts-water-2" x1="0%" y1="0%" x2="0%" y2="100%">
                <stop offset="0%" stopColor="#0EA5E9" stopOpacity={isDark ? '0.12' : '0.085'} />
                <stop offset="72%" stopColor="#38BDF8" stopOpacity={isDark ? '0.05' : '0.035'} />
                <stop offset="100%" stopColor="#38BDF8" stopOpacity="0" />
              </linearGradient>
            </defs>
            <path
              d="M0,150 C240,172 480,172 720,150 C960,128 1200,128 1440,150 C1680,172 1920,172 2160,150 C2400,128 2640,128 2880,150 L2880,420 L0,420 Z"
              fill="url(#ts-water-2)"
            />
            <path
              d="M0,150 C240,172 480,172 720,150 C960,128 1200,128 1440,150 C1680,172 1920,172 2160,150 C2400,128 2640,128 2880,150"
              fill="none"
              stroke={isDark ? 'rgba(56,189,248,0.12)' : 'rgba(255,255,255,0.38)'}
              strokeWidth="1"
            />
          </svg>
        </div>
      </div>

      {/* Minimal Top-Right Controls: Language Pill + Theme Toggle */}
      <header className="relative z-10 h-14 px-5 sm:px-8 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={toggleLocale}
          aria-label={t('common.switchLanguageAria')}
          title={t('common.switchLanguageAria')}
          className="h-8 px-2.5 rounded-lg inline-flex items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-zinc-200 bg-white/65 dark:bg-zinc-900/65 hover:bg-white/90 dark:hover:bg-zinc-800/80 backdrop-blur-md border border-slate-200/80 dark:border-zinc-800 shadow-2xs transition-colors cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500/40"
        >
          <Languages className="size-3.5 text-slate-500 dark:text-zinc-400" aria-hidden="true" />
          <span>{t('common.langBadge')}</span>
        </button>

        <Button
          type="button"
          variant="ghost"
          size="sm"
          iconOnly
          onClick={onToggleTheme}
          aria-label={
            isDark
              ? t('common.switchToLightMode')
              : t('common.switchToDarkMode')
          }
          title={
            isDark
              ? t('common.switchToLightMode')
              : t('common.switchToDarkMode')
          }
          className="bg-white/65 dark:bg-zinc-900/65 backdrop-blur-md border border-slate-200/80 dark:border-zinc-800 shadow-2xs"
        >
          {isDark ? <Sun className="size-4" /> : <Moon className="size-4" />}
        </Button>
      </header>

      {/* Main Centered Lock Screen Workspace */}
      <main className="relative z-10 flex-1 flex flex-col items-center justify-center px-4 py-6">
        <div className="w-full max-w-[380px] flex flex-col items-center space-y-7">
          {/* Lock Screen Clock & Date */}
          <div className="flex flex-col items-center text-center space-y-1">
            <div className="text-xs sm:text-[13px] font-medium text-slate-500 dark:text-zinc-400 tracking-wide">
              {date}
            </div>
            <div className="text-[64px] sm:text-[76px] leading-none font-semibold tracking-[-0.04em] tabular-nums text-slate-900 dark:text-zinc-50">
              {time}
            </div>
          </div>

          {/* Frosted Glass Unlock Card (same rounded-2xl / border grammar as Tunesync Cards) */}
          <div className="w-full rounded-2xl bg-white/72 dark:bg-zinc-900/72 backdrop-blur-2xl border border-white/80 dark:border-zinc-800/90 ring-1 ring-slate-900/[0.04] dark:ring-white/[0.04] shadow-[0_24px_60px_-20px_rgba(15,23,42,0.14)] dark:shadow-[0_28px_70px_-16px_rgba(0,0,0,0.65)] p-6 space-y-5">
            {/* Native Squircle Brand Header (matches Sidebar logo treatment, zero circle wrapper) */}
            <div className="flex items-center gap-3.5">
              <img
                src={tunesyncLogo}
                alt="Tunesync"
                className="size-11 shrink-0 object-contain drop-shadow-[0_6px_14px_rgba(37,99,235,0.28)] select-none"
                draggable={false}
              />
              <div className="min-w-0">
                <h1 className="text-[15px] font-semibold tracking-tight text-slate-900 dark:text-zinc-100 leading-tight">
                  Tunesync
                </h1>
                <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
                  {t('login.enterYourAccessPassword')}
                </p>
              </div>
            </div>

            <form onSubmit={handleSubmit} className="space-y-3.5">
              {isMultiUser && (
                <div className="relative flex items-center overflow-hidden rounded-xl bg-white dark:bg-zinc-950 border border-slate-200 dark:border-zinc-700/80 shadow-2xs transition-all focus-within:border-blue-500/80 dark:focus-within:border-blue-400 focus-within:ring-2 focus-within:ring-blue-500/15">
                  <User className="size-3.5 text-slate-400 dark:text-zinc-500 ml-3.5 shrink-0" />
                  <input
                    id="login-username"
                    type="text"
                    autoFocus
                    autoComplete="username"
                    value={username}
                    onChange={(e) => {
                      setUsername(e.target.value);
                      if (error) setError(null);
                    }}
                    placeholder={t('household.usernamePlaceholder')}
                    aria-label={t('household.usernameLabel')}
                    className="w-full h-10 pl-2.5 pr-3.5 rounded-xl bg-transparent text-[13.5px] text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:outline-none select-text"
                  />
                </div>
              )}

              <div
                key={shakeKey}
                className={cn(
                  'relative flex items-center overflow-hidden rounded-xl bg-white dark:bg-zinc-950 border border-slate-200 dark:border-zinc-700/80 shadow-2xs transition-all focus-within:border-blue-500/80 dark:focus-within:border-blue-400 focus-within:ring-2 focus-within:ring-blue-500/15',
                  shakeKey > 0 && error && 'animate-lockscreen-shake border-rose-400 dark:border-rose-500/80',
                )}
              >
                <input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  autoFocus={!isMultiUser}
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (error) setError(null);
                  }}
                  placeholder={t('login.enterAccessPassword')}
                  aria-label={t('login.accessPassword')}
                  className="w-full h-10 pl-3.5 pr-20 rounded-xl bg-transparent text-[13.5px] text-slate-900 dark:text-zinc-100 placeholder:text-slate-400 dark:placeholder:text-zinc-500 focus:outline-none select-text"
                  required
                />

                <button
                  type="button"
                  onClick={() => setShowPassword((v) => !v)}
                  aria-label={
                    showPassword
                      ? t('common.hidePassword')
                      : t('common.showPassword')
                  }
                  className="absolute right-10 size-7 rounded-lg grid place-items-center text-slate-400 hover:text-slate-700 dark:text-zinc-500 dark:hover:text-zinc-200 transition-colors cursor-pointer"
                >
                  {showPassword ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                </button>

                <button
                  type="submit"
                  disabled={!password || submitting}
                  aria-label={t('login.unlock')}
                  title={t('login.pressEnterOrClick')}
                  className={cn(
                    'absolute right-1.5 size-7 rounded-lg grid place-items-center transition-all',
                    password && !submitting
                      ? 'bg-blue-600 hover:bg-blue-700 text-white shadow-2xs cursor-pointer'
                      : 'bg-slate-100 dark:bg-zinc-800 text-slate-400 dark:text-zinc-500 cursor-not-allowed',
                  )}
                >
                  {submitting ? (
                    <Loader2 className="size-3.5 animate-spin" />
                  ) : (
                    <ArrowRight className="size-3.5" />
                  )}
                </button>
              </div>

              {error && (
                <div
                  role="alert"
                  className="flex items-center gap-2 px-3 py-2 rounded-xl bg-rose-50/90 dark:bg-rose-950/50 border border-rose-200/80 dark:border-rose-900/70 text-xs text-rose-700 dark:text-rose-300"
                >
                  <AlertCircle className="size-3.5 shrink-0" />
                  <span>{error}</span>
                </div>
              )}

              <div className="flex items-center justify-between pt-0.5 text-xs text-slate-500 dark:text-zinc-400">
                <label className="inline-flex items-center gap-2 cursor-pointer hover:text-slate-700 dark:hover:text-zinc-200 transition-colors">
                  <input
                    type="checkbox"
                    checked={rememberMe}
                    onChange={(e) => setRememberMe(e.target.checked)}
                    className="size-3.5 rounded border-slate-300 dark:border-zinc-600 text-blue-600 focus:ring-blue-500"
                  />
                  <span>{t('login.keepSignedInFor')}</span>
                </label>
                <span className="text-[11px] font-mono text-slate-400 dark:text-zinc-500">
                  {t('login.pressEnter')}
                </span>
              </div>
            </form>
          </div>
        </div>
      </main>

      {/* Bottom Whisper Footer */}
      <footer className="relative z-10 pb-5 px-4 text-center space-y-1">
        <p className="text-[11px] text-slate-400 dark:text-zinc-500">
          {(() => {
            const [before, after] = t('login.footerEncryption', {
              envVar: '__TUNESYNC_ENV__',
            }).split('__TUNESYNC_ENV__');
            return (
              <>
                {before}
                <span className="font-mono text-slate-600 dark:text-zinc-400">
                  TUNESYNC_PASSWORD
                </span>
                {after}
              </>
            );
          })()}
        </p>
        <p className="text-[10.5px] text-slate-400/90 dark:text-zinc-500 font-mono">
          Tunesync v{versionStatus?.currentVersion ?? '1.0.0-beta.6'} · {t('version.sidebarCopyright')}
        </p>
      </footer>
    </div>
  );
}
