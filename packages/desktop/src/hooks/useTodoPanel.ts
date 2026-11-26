import { useCallback, useEffect, useState } from 'react';

import { readSetting, writeSetting } from '../lib/local-setting';

/** The one key for the desktop surface's TODO panel. Mobile gets its own. */
export const TODO_PANEL_STORAGE_KEY = 'syndatis.todoPanel.desktop';

/**
 * The two stored preferences. There is no third, automatic one: `open` shows
 * a rail while the list is empty and the panel once it has an element, and
 * `hidden` shows nothing whatever the list holds.
 */
export type TodoPanelPreference = 'open' | 'hidden';

function read(): TodoPanelPreference {
  return readSetting(TODO_PANEL_STORAGE_KEY) === 'hidden' ? 'hidden' : 'open';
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
    writeSetting(TODO_PANEL_STORAGE_KEY, value);
  }, []);

  return [preference, update];
}
