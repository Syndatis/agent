import { useCallback, useEffect, useRef } from 'react';

/**
 * Android's back gesture closes what a screen opened over itself (the file
 * browser, an editor) instead of the screen. While `open`, one history entry
 * stands for the overlay; back pops it and calls `onClose`. The returned
 * function closes from a button, taking that entry off again so a later back
 * does not land on it. An `onClose` that answers `true` only went one step back
 * inside the overlay, which keeps its entry.
 */
export function useBackClose(open: boolean, onClose: () => void | boolean): () => void {
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const pushed = useRef(false);

  useEffect(() => {
    if (!open) return;
    try {
      window.history.pushState({ overlay: true }, '');
      pushed.current = true;
    } catch {
      pushed.current = false;
    }
    const onPop = () => {
      if (!pushed.current) return;
      pushed.current = false;
      if (closeRef.current() !== true) return;
      window.history.pushState({ overlay: true }, '');
      pushed.current = true;
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [open]);

  return useCallback(() => {
    if (pushed.current) {
      try {
        // The popstate this causes closes the overlay.
        window.history.back();
        return;
      } catch {
        pushed.current = false;
      }
    }
    closeRef.current();
  }, []);
}
