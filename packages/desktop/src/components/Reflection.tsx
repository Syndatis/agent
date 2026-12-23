/**
 * Reflection chats, on every surface of the app: a chat opened on a session
 * that reads its status and whole history and can nudge it while it runs.
 *
 * - `ReflectControl`: the Reflect action on a session, with "Reflections (N)"
 *   once it has some (desktop session bar, phone Info tab).
 * - `ReflectionBanner`: the top of a reflection chat, linking the session it
 *   reflects on.
 * - `ReflectionMark`: the small marker a session list puts on a reflection chat.
 *
 * A link opens a session through the client's own navigation when one is
 * given (`onOpenSession`), else through the `?session=` link both the desktop
 * and the phone shell open on load.
 */
import ExpandMore from '@mui/icons-material/ExpandMore';
import React, { useCallback, useEffect, useRef, useState } from 'react';

import { listReflections, reflectOnSession, type ReflectionSummary } from '../lib/api';
import { errorText } from '../lib/error-text';
import { isPlainClick, sessionHref } from '../lib/session-links';

import ActionButton from './ActionButton';
import styles from './Reflection.module.css';

/** The session a reflection chat reflects on, as its snapshot (or a list row) carries it. */
export interface ReflectionTarget {
  id: string;
  title: string;
}

/** `metadata.reflectionOf` when the session is a reflection chat. */
export function reflectionTargetOf(metadata: unknown): ReflectionTarget | undefined {
  const of = (metadata as { reflectionOf?: { id?: unknown; title?: unknown } } | undefined)?.reflectionOf;
  return of && typeof of.id === 'string' && of.id
    ? { id: of.id, title: typeof of.title === 'string' ? of.title : '' }
    : undefined;
}

/** A hand mirror: what marks a reflection chat. */
export const ReflectIcon: React.FC<{ size?: number }> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className={styles.icon}>
    <ellipse cx="12" cy="9" rx="6" ry="7" stroke="currentColor" strokeWidth="2" />
    <path d="M12 16v6M9 22h6M9.5 6.5 12 5" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
  </svg>
);

function openVia(onOpenSession: ((id: string) => void) | undefined, id: string): void {
  if (onOpenSession) onOpenSession(id);
  else window.location.assign(sessionHref(id));
}

/** A link to a session: the client opens it itself on a plain click, the browser otherwise. */
export const SessionLink: React.FC<{
  sessionId: string;
  onOpenSession?: (id: string) => void;
  className?: string;
  title?: string;
  'aria-label'?: string;
  children: React.ReactNode;
}> = ({ sessionId, onOpenSession, className, title, 'aria-label': ariaLabel, children }) => (
  <a
    className={className}
    href={sessionHref(sessionId)}
    title={title}
    aria-label={ariaLabel}
    onClick={(event) => {
      if (!onOpenSession || !isPlainClick(event)) return;
      event.preventDefault();
      onOpenSession(sessionId);
    }}
  >
    {children}
  </a>
);

/** The top of a reflection chat: what it reflects on, one click away. */
export const ReflectionBanner: React.FC<{
  target: ReflectionTarget;
  onOpenSession?: (id: string) => void;
  className?: string;
}> = ({ target, onOpenSession, className }) => (
  <div className={`${styles.banner} ${className ?? ''}`} role="note" data-testid="reflection-banner">
    <ReflectIcon />
    <span>Reflection on</span>
    <SessionLink sessionId={target.id} onOpenSession={onOpenSession} className={styles.bannerLink} title="Open the session this chat reflects on">
      {target.title || target.id}
    </SessionLink>
  </div>
);

/** The marker a session list puts on a reflection chat. */
export const ReflectionMark: React.FC<{ target?: ReflectionTarget }> = ({ target }) => (
  <span
    className={styles.mark}
    title={target?.title ? `Reflection on ${target.title}` : 'Reflection chat'}
    data-testid="reflection-mark"
  >
    <ReflectIcon size={11} />
    Reflection
  </span>
);

/**
 * The Reflect action. A session with no reflection gets one at a click; one
 * that has some offers the latest to open, and a new one. "Reflections (N)"
 * beside it opens the same list.
 */
export const ReflectControl: React.FC<{
  sessionId: string;
  onOpenSession?: (id: string) => void;
  /** The list opens in the flow (a phone's Info tab) rather than as a popover. */
  inline?: boolean;
  buttonClassName?: string;
}> = ({ sessionId, onOpenSession, inline = false, buttonClassName }) => {
  const [reflections, setReflections] = useState<ReflectionSummary[]>([]);
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLSpanElement>(null);

  const refresh = useCallback(async () => {
    try {
      setReflections(await listReflections(sessionId));
    } catch {
      // A server without reflections lists none; the Reflect action says why if it is used.
    }
  }, [sessionId]);

  useEffect(() => {
    setReflections([]);
    setOpen(false);
    setError('');
    void refresh();
  }, [refresh]);

  // A popover closes on a click elsewhere or Escape.
  useEffect(() => {
    if (!open || inline) return;
    const onDown = (event: MouseEvent) => {
      if (box.current && !box.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, inline]);

  const create = async () => {
    setCreating(true);
    setError('');
    try {
      const id = await reflectOnSession(sessionId);
      setOpen(false);
      openVia(onOpenSession, id);
    } catch (err) {
      setError(`Could not open a reflection: ${errorText(err)}`);
    } finally {
      setCreating(false);
    }
  };

  const toggleList = () => {
    if (!open) void refresh();
    setOpen((o) => !o);
  };

  const count = reflections.length;
  return (
    <span ref={box} className={inline ? styles.controlInline : styles.control}>
      <ActionButton
        icon={<ReflectIcon />}
        label={creating ? 'Opening…' : 'Reflect'}
        className={buttonClassName}
        onClick={() => (count > 0 ? toggleList() : void create())}
        disabled={creating}
        aria-expanded={count > 0 ? open : undefined}
        tip="Open a chat that reflects on this session: it reads its status and whole history, and can nudge it while it runs."
        data-testid="reflect-button"
      />
      {count > 0 && (
        <ActionButton plain icon={<ExpandMore fontSize="small" />} label={`Reflections (${count})`} detail={count} className={buttonClassName} onClick={toggleList} aria-expanded={open} data-testid="reflections-button" />
      )}
      {open && (
        <div className={inline ? styles.listInline : styles.list} data-testid="reflect-list">
          {reflections.slice(0, 5).map((r) => (
            <SessionLink key={r.id} sessionId={r.id} onOpenSession={(id) => { setOpen(false); openVia(onOpenSession, id); }} className={styles.listItem}>
              <ReflectIcon size={12} />
              <span className={styles.listTitle}>Open {r.title}</span>
              <span className={styles.listStatus}> · {r.status}</span>
            </SessionLink>
          ))}
          {count > 5 && <span className={styles.listMore}>{count - 5} older not shown</span>}
          <button type="button" className={styles.listNew} onClick={() => void create()} disabled={creating}>
            {creating ? 'Opening…' : 'New reflection'}
          </button>
        </div>
      )}
      {error && <span className={styles.error} role="alert">{error}</span>}
    </span>
  );
};
