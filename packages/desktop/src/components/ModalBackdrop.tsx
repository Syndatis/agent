import React, { useEffect, useRef, useState } from 'react';

/**
 * Open backdrops by id. Ids are taken at first render, which runs parents
 * before children, so the largest open id is the topmost modal even when an
 * outer and an inner one mount together (their effects run child first).
 */
const openBackdrops = new Set<number>();
let nextBackdropId = 0;
const topmost = (): number => Math.max(...openBackdrops);

export interface ModalBackdropProps {
  /**
   * Called on a press that starts and ends on the backdrop itself, and on
   * Escape. Without it the backdrop dismisses nothing, but still keeps
   * Escape from reaching a modal underneath.
   */
  onDismiss?: () => void;
  /** Ignore presses and Escape, e.g. while a request is in flight. */
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
}

/**
 * The layer behind a modal. A press must both start and end on the layer
 * to dismiss: the browser sends `click` to the common ancestor of the
 * mousedown and mouseup targets, so a text selection dragged out of a field
 * would otherwise close the modal. Escape dismisses the topmost modal unless
 * something inside handled it first (a dropdown closing calls preventDefault).
 */
const ModalBackdrop: React.FC<ModalBackdropProps> = ({
  onDismiss,
  disabled = false,
  className = 'modal-backdrop',
  children,
}) => {
  const [id] = useState(() => nextBackdropId++);
  const pressStartedHere = useRef(false);
  const latest = useRef({ onDismiss, disabled });
  useEffect(() => {
    latest.current = { onDismiss, disabled };
  });

  useEffect(() => {
    openBackdrops.add(id);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (topmost() !== id) return;
      event.preventDefault();
      const { onDismiss: dismiss, disabled: off } = latest.current;
      if (!off) dismiss?.();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      openBackdrops.delete(id);
    };
  }, [id]);

  return (
    <div
      className={className}
      onMouseDown={(event) => {
        pressStartedHere.current = event.target === event.currentTarget;
      }}
      onClick={(event) => {
        const started = pressStartedHere.current;
        pressStartedHere.current = false;
        if (!started || event.target !== event.currentTarget || disabled) return;
        onDismiss?.();
      }}
    >
      {children}
    </div>
  );
};

export default ModalBackdrop;
