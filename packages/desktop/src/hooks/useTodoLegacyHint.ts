import { useCallback, useEffect, useState } from 'react';

/**
 * The paths of archived task lists whose note the user dismissed, as a JSON
 * array. A key of its own: the panel's two preferences (open, hidden) stay
 * one key holding one word.
 */
export const TODO_LEGACY_HINT_STORAGE_KEY = 'syndatis.todoPanel.legacyHintDismissed';

/** More than anyone dismisses by hand; the oldest go first. */
const MAX_DISMISSED = 200;

function read(): string[] {
  // Node 22 has a localStorage global whose methods are undefined unless it
  // was started with --localstorage-file, so probe the method (tests, SSR).
  if (typeof localStorage === 'undefined' || typeof localStorage.getItem !== 'function') return [];
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(TODO_LEGACY_HINT_STORAGE_KEY) ?? '[]');
    return Array.isArray(stored) ? stored.filter((path): path is string => typeof path === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Whether the note about the archived task list at `path` is still to be
 * shown, and how to dismiss it. A dismissal is kept per path, per browser
 * profile and origin, and is never undone here: the note does not come back
 * for that path. Like the panel's preference, it follows the `storage`
 * event, so dismissing it in one window dismisses it in the others.
 */
export function useTodoLegacyHint(path: string | undefined): { visible: boolean; dismiss: () => void } {
  const [dismissed, setDismissed] = useState<string[]>(read);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onStorage = (event: StorageEvent) => {
      // `key` is null when the whole store was cleared.
      if (event.key === TODO_LEGACY_HINT_STORAGE_KEY || event.key === null) setDismissed(read());
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const dismiss = useCallback(() => {
    if (!path) return;
    // Read again: another window may have dismissed a different path since.
    const next = [...read().filter((other) => other !== path), path].slice(-MAX_DISMISSED);
    setDismissed(next);
    if (typeof localStorage !== 'undefined' && typeof localStorage.setItem === 'function') {
      try {
        localStorage.setItem(TODO_LEGACY_HINT_STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* a full store keeps the dismissal for this window only */
      }
    }
  }, [path]);

  return { visible: !!path && !dismissed.includes(path), dismiss };
}
