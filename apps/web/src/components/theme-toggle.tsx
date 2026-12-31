import { Monitor, Moon, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';

type ThemeMode = 'light' | 'dark' | 'auto';

const getInitialMode = (): ThemeMode => {
  if (globalThis.window === undefined) {
    return 'dark';
  }

  const stored = globalThis.localStorage.getItem('theme');
  if (stored === 'light' || stored === 'dark' || stored === 'auto') {
    return stored;
  }

  return 'dark';
};

function applyThemeMode(mode: ThemeMode) {
  const prefersDark = globalThis.matchMedia(
    '(prefers-color-scheme: dark)',
  ).matches;
  let resolved: 'dark' | 'light' = prefersDark ? 'dark' : 'light';
  if (mode !== 'auto') {
    resolved = mode;
  }

  document.documentElement.classList.remove('light', 'dark');
  document.documentElement.classList.add(resolved);

  if (mode === 'auto') {
    delete document.documentElement.dataset.theme;
  } else {
    document.documentElement.dataset.theme = mode;
  }

  document.documentElement.style.colorScheme = resolved;
}

export default function ThemeToggle() {
  const [mode, setMode] = useState<ThemeMode>('dark');

  useEffect(() => {
    const initialMode = getInitialMode();
    setMode(initialMode);
    applyThemeMode(initialMode);
  }, []);

  useEffect(() => {
    if (mode !== 'auto') {
      return;
    }

    const media = globalThis.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyThemeMode('auto');

    media.addEventListener('change', onChange);
    return () => {
      media.removeEventListener('change', onChange);
    };
  }, [mode]);

  function toggleMode() {
    let nextMode: ThemeMode = 'light';
    if (mode === 'light') {
      nextMode = 'dark';
    } else if (mode === 'dark') {
      nextMode = 'auto';
    }
    setMode(nextMode);
    applyThemeMode(nextMode);
    globalThis.localStorage.setItem('theme', nextMode);
  }

  let Icon = Moon;
  let modeLabel = 'Dark';
  if (mode === 'light') {
    Icon = Sun;
    modeLabel = 'Light';
  } else if (mode === 'auto') {
    Icon = Monitor;
    modeLabel = 'System';
  }

  return (
    <button
      type="button"
      onClick={toggleMode}
      aria-label={`Theme: ${modeLabel}. Click to switch.`}
      title={`Theme: ${modeLabel}`}
      className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-background/80 text-muted-foreground transition hover:bg-accent hover:text-foreground"
    >
      <Icon className="h-3.5 w-3.5" />
    </button>
  );
}
