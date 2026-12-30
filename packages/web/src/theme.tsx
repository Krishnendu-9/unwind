import { useLayoutEffect, useState, useSyncExternalStore } from 'react';
import { Icon } from './parts.js';

const KEY = 'unwind-theme';
const system = window.matchMedia('(prefers-color-scheme: dark)');

type Theme = 'light' | 'dark';

function savedChoice(): Theme | undefined {
  const saved = localStorage.getItem(KEY);
  return saved === 'light' || saved === 'dark' ? saved : undefined;
}

function watchSystem(changed: () => void): () => void {
  system.addEventListener('change', changed);
  return () => {
    system.removeEventListener('change', changed);
  };
}

/** Switches between light and dark. Until someone chooses, the page does what the computer does. */
export function ThemeButton(): React.JSX.Element {
  const systemIsDark = useSyncExternalStore(watchSystem, () => system.matches);
  const [chosen, setChosen] = useState(savedChoice);
  const other: Theme = (chosen ?? (systemIsDark ? 'dark' : 'light')) === 'dark' ? 'light' : 'dark';

  const name = other === 'dark' ? 'Dark mode' : 'Light mode';

  useLayoutEffect(() => {
    if (chosen) {
      document.documentElement.dataset['theme'] = chosen;
    }
  }, [chosen]);

  return (
    <button
      type="button"
      className="quiet icon"
      title={name}
      aria-label={name}
      onClick={() => {
        localStorage.setItem(KEY, other);
        setChosen(other);
      }}
    >
      <Icon name={other} />
    </button>
  );
}
