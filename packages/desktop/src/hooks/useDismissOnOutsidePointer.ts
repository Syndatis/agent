import { useEffect, type RefObject } from 'react';

/**
 * While `open`, a press outside `ref`'s element calls `close`. Listens to
 * mousedown, so the menu closes before a click lands elsewhere.
 */
export function useDismissOnOutsidePointer(ref: RefObject<HTMLElement | null>, open: boolean, close: () => void): void {
  useEffect(() => {
    if (!open) return;
    const onDocMouseDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, [ref, open, close]);
}
