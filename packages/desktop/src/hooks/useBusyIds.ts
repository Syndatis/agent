import { useCallback, useState } from 'react';

export interface BusyIds {
  /** Whether `id` has an action of this kind in flight. */
  has: (id: string) => boolean;
  /** Runs `work` with `id` marked busy; a second call while it runs is ignored. */
  run: (id: string, work: () => Promise<unknown>) => Promise<void>;
}

/** The ids with an action in flight (testing, deleting…), one set per kind of action. */
export function useBusyIds(): BusyIds {
  const [busy, setBusy] = useState<ReadonlySet<string>>(() => new Set());

  const has = useCallback((id: string) => busy.has(id), [busy]);

  const run = useCallback(
    async (id: string, work: () => Promise<unknown>) => {
      if (busy.has(id)) return;
      setBusy((prev) => new Set(prev).add(id));
      try {
        await work();
      } finally {
        setBusy((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    },
    [busy],
  );

  return { has, run };
}
