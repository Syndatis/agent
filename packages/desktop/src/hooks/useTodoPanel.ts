import { useCallback, useEffect, useState } from 'react';

/** The one key for the desktop surface's TODO panel. Mobile gets its own. */
export const TODO_PANEL_STORAGE_KEY = 'syndatis.todoPanel.desktop';

/**
 * The two stored preferences. There is no third, automatic one: `open` shows
 * a rail while the list is empty and the panel once it has an element, and
 * `hidden` shows nothing whatever the list holds.
 */
export type TodoPanelPreference = 'open' | 'hidden';

function read(): TodoPanelPreference {
  // Node 22 has a localStorage global whose methods are undefined unless it
  // was started with --localstorage-file, so probe the method (tests, SSR).
  if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') return 'open';
  return localStorage.getItem(TODO_PANEL_STORAGE_KEY) === 'hidden' ? 'hidden' : 'open';
}

/**
 * Local-storage backed preference for the TODO panel beside a session:
 * per browser profile and origin, nothing server-side. Open by default.
 *
 * Like `useShowReasoning`, it follows the browser `storage` event, so hiding
 * the panel in one window hides it in the others.
 */
export function useTodoPanel(): [TodoPanelPreference, (value: TodoPanelPreference) => void] {
  const [preference, setPreference] = useState<TodoPanelPreference>(read);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (event: StorageEvent) => {
      // `key` is null when the whole store was cleared.
      if (event.key === TODO_PANEL_STORAGE_KEY || event.key === null) setPreference(read());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const update = useCallback((value: TodoPanelPreference) => {
    setPreference(value);
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      localStorage.setItem(TODO_PANEL_STORAGE_KEY, value);
    }
  }, []);

  return [preference, update];
}
