import { useCallback, useEffect, useRef } from 'react';

/**
 * For whatever holds an editor with a form (a modal, a phone screen): the
 * form reports whether it has unsaved edits through `setDirty`, and every way
 * out (the backdrop, Escape, a close or back button) asks `confirmDiscard()`
 * first. It answers true when there is nothing to lose or the user agrees to
 * lose it.
 */
export function useDiscardGuard(question: string): { setDirty: (dirty: boolean) => void; confirmDiscard: () => boolean } {
  const dirty = useRef(false);
  const setDirty = useCallback((value: boolean) => {
    dirty.current = value;
  }, []);
  const confirmDiscard = useCallback(() => {
    if (!dirty.current) return true;
    if (!window.confirm(question)) return false;
    dirty.current = false;
    return true;
  }, [question]);
  return { setDirty, confirmDiscard };
}

/** For a form: tells `onDirtyChange` whether it holds unsaved edits, and that it holds none once it is gone. */
export function useReportDirty(dirty: boolean, onDirtyChange?: (dirty: boolean) => void): void {
  const latest = useRef(onDirtyChange);
  useEffect(() => {
    latest.current = onDirtyChange;
  });
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useEffect(() => () => latest.current?.(false), []);
}
