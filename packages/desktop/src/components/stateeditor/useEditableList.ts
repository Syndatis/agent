import { useCallback, useState } from 'react';

/** The expanded index once item `removed` is gone: later items move up by one. */
export function indexAfterRemove(current: number | null, removed: number): number | null {
  if (current === null || current === removed) return null;
  return current > removed ? current - 1 : current;
}

/** The expanded index once items `from` and `to` have swapped places. */
export function indexAfterSwap(current: number | null, from: number, to: number): number | null {
  if (current === from) return to;
  if (current === to) return from;
  return current;
}

function flagsAfterRemove(flags: Record<number, boolean>, removed: number): Record<number, boolean> {
  const next: Record<number, boolean> = {};
  for (const [key, on] of Object.entries(flags)) {
    const at = indexAfterRemove(Number(key), removed);
    if (at !== null && on) next[at] = true;
  }
  return next;
}

/**
 * Add / update / remove / reorder for a list edited in place (transitions,
 * human options, operation parameters), with the UI state of each row (which
 * one is expanded, a per-row panel flag) kept with its row when rows before
 * it are removed or rows are swapped.
 */
export function useEditableList<T extends object>(items: T[], onChange: (items: T[]) => void) {
  const [expanded, setExpanded] = useState<number | null>(null);
  const [flags, setFlags] = useState<Record<number, boolean>>({});

  const toggle = useCallback((index: number) => {
    setExpanded((current) => (current === index ? null : index));
  }, []);

  const add = useCallback(
    (item: T) => {
      onChange([...items, item]);
      setExpanded(items.length);
    },
    [items, onChange],
  );

  const update = useCallback(
    (index: number, updates: Partial<T>) => {
      onChange(items.map((item, i) => (i === index ? { ...item, ...updates } : item)));
    },
    [items, onChange],
  );

  const remove = useCallback(
    (index: number) => {
      onChange(items.filter((_, i) => i !== index));
      setExpanded((current) => indexAfterRemove(current, index));
      setFlags((current) => flagsAfterRemove(current, index));
    },
    [items, onChange],
  );

  const move = useCallback(
    (index: number, direction: -1 | 1) => {
      const to = index + direction;
      if (to < 0 || to >= items.length) return;
      const next = [...items];
      [next[index], next[to]] = [next[to], next[index]];
      onChange(next);
      setExpanded((current) => indexAfterSwap(current, index, to));
      setFlags((current) => ({ ...current, [index]: !!current[to], [to]: !!current[index] }));
    },
    [items, onChange],
  );

  const toggleFlag = useCallback((index: number) => {
    setFlags((current) => ({ ...current, [index]: !current[index] }));
  }, []);

  return {
    expanded,
    toggle,
    add,
    update,
    remove,
    move,
    flag: (index: number): boolean => !!flags[index],
    toggleFlag,
  };
}
