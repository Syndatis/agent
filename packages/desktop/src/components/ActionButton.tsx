import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { useIconOnly } from '../lib/appearance';

import styles from './ActionButton.module.css';

const TIP_DELAY_MS = 350;
const EDGE = 6;

export interface ActionButtonProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'title' | 'children'> {
  icon: React.ReactNode;
  /** The button's words: shown beside the icon, or in its tip when compact. */
  label: string;
  /** What the button does, in a sentence. */
  tip?: string;
  /** The count or state in the label, kept beside the icon when the words are not shown. */
  detail?: React.ReactNode;
  /** The words stand alone in comfortable density; the icon is for compact. */
  plain?: boolean;
  /** What the button toggles is on. Marked in compact, where "Hide" and "Show" look the same. */
  on?: boolean;
  ref?: React.Ref<HTMLButtonElement>;
}

/**
 * A toolbar, header or row button with an icon and words. In compact density
 * the words move into a tip, shown on hover and on keyboard focus; they stay
 * the button's accessible name. On a touch screen, which has no hover, the
 * words stay.
 */
const ActionButton: React.FC<ActionButtonProps> = ({ icon, label, tip, detail, plain, on, className, type = 'button', ref, ...rest }) => {
  const iconOnly = useIconOnly();
  const tipId = useId();
  const own = useRef<HTMLButtonElement | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [open, setOpen] = useState(false);
  const hide = () => {
    clearTimeout(timer.current);
    setOpen(false);
  };
  useEffect(() => () => clearTimeout(timer.current), []);
  const attach = (node: HTMLButtonElement | null) => {
    own.current = node;
    if (typeof ref === 'function') ref(node);
    else if (ref) ref.current = node;
  };

  if (!iconOnly) {
    return (
      <button {...rest} ref={attach} type={type} className={className} title={tip ?? (plain ? undefined : label)}>
        {plain ? label : <>{icon} <span>{label}</span></>}
      </button>
    );
  }
  return (
    <>
      <button
        aria-label={label}
        {...rest}
        ref={attach}
        type={type}
        className={`${className ?? ''} ${styles.iconOnly}`}
        data-on={on || undefined}
        // A disabled button gets no pointer or focus events, so its tip has to be the browser's.
        title={rest.disabled ? tip ?? label : undefined}
        aria-describedby={open && tip && tip !== label ? tipId : undefined}
        onMouseEnter={(event) => {
          rest.onMouseEnter?.(event);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => setOpen(true), TIP_DELAY_MS);
        }}
        onMouseLeave={(event) => { rest.onMouseLeave?.(event); hide(); }}
        onFocus={(event) => {
          rest.onFocus?.(event);
          if (event.currentTarget.matches(':focus-visible')) setOpen(true);
        }}
        onBlur={(event) => { rest.onBlur?.(event); hide(); }}
        onClick={(event) => { hide(); rest.onClick?.(event); }}
        onKeyDown={(event) => {
          if (event.key === 'Escape') hide();
          rest.onKeyDown?.(event);
        }}
      >
        {icon}
        {detail != null && <span className={styles.detail}>{detail}</span>}
      </button>
      {open && <Tip id={tipId} anchor={own} label={label} tip={tip} />}
    </>
  );
};

/** Under its button, or above it at the foot of the window; kept inside the window's sides. */
const Tip: React.FC<{ id: string; anchor: React.RefObject<HTMLElement | null>; label: string; tip?: string }> = ({ id, anchor, label, tip }) => {
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number }>();
  useLayoutEffect(() => {
    if (!anchor.current || !box.current) return;
    const button = anchor.current.getBoundingClientRect();
    const { width, height } = box.current.getBoundingClientRect();
    const below = button.bottom + EDGE;
    setAt({
      left: Math.max(EDGE, Math.min(button.left + button.width / 2 - width / 2, window.innerWidth - width - EDGE)),
      top: below + height + EDGE > window.innerHeight ? button.top - height - EDGE : below,
    });
  }, [anchor, label, tip]);
  return createPortal(
    <div ref={box} id={id} role="tooltip" className={styles.tip} style={at ?? { visibility: 'hidden', left: 0, top: 0 }}>
      <strong>{label}</strong>
      {tip && tip !== label && <span>{tip}</span>}
    </div>,
    document.body,
  );
};

export default ActionButton;
