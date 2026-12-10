import { useCallback, useEffect, useState } from 'react';

export type Theme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'tunesync:theme';

function readStoredTheme(): Theme {
  try {
    if (typeof window !== 'undefined') {
      const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
      if (stored === 'dark' || stored === 'light') {
        return stored;
      }
      if (document.documentElement.classList.contains('dark')) {
        return 'dark';
      }
    }
  } catch {
    // Ignore storage access errors
  }
  return 'light';
}

function applyThemeClass(theme: Theme, disableTransitions = false): void {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  const nextDark = theme === 'dark';
  const changed = root.classList.contains('dark') !== nextDark;
  if (!changed) return;

  if (disableTransitions) {
    root.classList.add('theme-switching');
  }
  root.classList.toggle('dark', nextDark);
  if (disableTransitions) {
    void window.getComputedStyle(root).opacity;
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(() => {
        root.classList.remove('theme-switching');
      });
    });
  }
}

export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(readStoredTheme);

  const setTheme = useCallback((next: Theme) => {
    applyThemeClass(next, true);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // Ignore storage write errors
    }
    setThemeState(next);
  }, []);

  const toggleTheme = useCallback(() => {
    setTheme(theme === 'dark' ? 'light' : 'dark');
  }, [theme, setTheme]);

  useEffect(() => {
    applyThemeClass(theme, false);
  }, [theme]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      const next: Theme = event.newValue === 'dark' ? 'dark' : 'light';
      applyThemeClass(next, true);
      setThemeState(next);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  return {
    theme,
    isDark: theme === 'dark',
    setTheme,
    toggleTheme,
  };
}
