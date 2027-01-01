/**
 * The info button in a session's header: when the session started, how many
 * turns it has run, what it runs on, and the project and task it is filed
 * under. The facts are read when they are asked for, so they are current.
 */
import InfoOutlined from '@mui/icons-material/InfoOutlined';
import type { SessionInfo } from '@syndatis-agent/session-view';
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import { agentName } from '../lib/agent-labels';
import { getSessionInfo } from '../lib/api';
import { errorText } from '../lib/error-text';
import { jobTime } from '../lib/job-format';

import styles from './SessionInfo.module.css';

const WIDTH = 360;
const EDGE = 8;

/** A session's facts, read again whenever `refreshKey` changes (its status: a turn started or ended). */
export function useSessionInfo(sessionId: string | undefined, refreshKey?: unknown): { info?: SessionInfo; error?: string } {
  const [state, setState] = useState<{ id: string; info?: SessionInfo; error?: string }>();
  useEffect(() => {
    if (!sessionId) return;
    let alive = true;
    getSessionInfo(sessionId)
      .then((info) => { if (alive) setState({ id: sessionId, info }); })
      .catch((err: unknown) => { if (alive) setState({ id: sessionId, error: errorText(err) }); });
    return () => { alive = false; };
  }, [sessionId, refreshKey]);
  return state && state.id === sessionId ? state : {};
}

/** "12", or "84 model calls" for a workflow run, which has no messages to count. */
export function turnsLabel({ turns, turnUnit }: Pick<SessionInfo, 'turns' | 'turnUnit'>): string {
  const count = turns.toLocaleString();
  return turnUnit === 'model-call' ? `${count} model ${turns === 1 ? 'call' : 'calls'}` : count;
}

/** The connection by name; a chat on a coding agent may have none, and a deleted one has only its id left. */
export function connectionLabel({ connection, agent }: Pick<SessionInfo, 'connection' | 'agent'>): string {
  if (connection) return connection.name ?? `${connection.id} (deleted)`;
  return agent ? `${agentName(agent)}, no saved connection` : 'Not recorded';
}

/** The facts as rows of a `<dl>`. */
export function SessionInfoRows({ info }: { info: SessionInfo }) {
  const model = [info.model, info.effort].filter(Boolean).join(' · ');
  return (
    <>
      <dt>Started</dt>
      <dd>{jobTime(info.startedAt)}</dd>
      <dt>Turns</dt>
      <dd>{turnsLabel(info)}</dd>
      <dt>Connection</dt>
      <dd title={info.connection?.id}>{connectionLabel(info)}</dd>
      {model && (
        <>
          <dt>Model</dt>
          <dd>{model}</dd>
        </>
      )}
      <dt>Project</dt>
      <dd>{info.project.name}</dd>
      <dt>Task</dt>
      <dd>{info.task.name}</dd>
    </>
  );
}

function SessionInfoPanel({ sessionId, refreshKey }: { sessionId: string; refreshKey?: unknown }) {
  const { info, error } = useSessionInfo(sessionId, refreshKey);
  if (error) return <p className={styles.error} role="alert">Could not read the session&apos;s details: {error}</p>;
  if (!info) return <p className={styles.loading}>Loading…</p>;
  return <dl className={styles.rows}><SessionInfoRows info={info} /></dl>;
}

export default function SessionInfoButton({ sessionId, refreshKey, className }: {
  sessionId: string;
  refreshKey?: unknown;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState({ top: EDGE, left: EDGE });
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const panelId = useId();
  useEffect(() => setOpen(false), [sessionId]);
  // Drawn in document.body: the header may sit at either edge of a narrow pane, which would cut the panel off.
  useLayoutEffect(() => {
    if (!open) return;
    const measure = () => {
      const anchor = button.current?.getBoundingClientRect();
      if (!anchor) return;
      setPlace({ top: anchor.bottom + 4, left: Math.max(EDGE, Math.min(anchor.left, window.innerWidth - WIDTH - EDGE)) });
    };
    measure();
    const close = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!panel.current?.contains(target) && !button.current?.contains(target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      button.current?.focus();
    };
    window.addEventListener('resize', measure);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    return () => {
      window.removeEventListener('resize', measure);
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);
  return (
    <>
      <button
        ref={button}
        type="button"
        className={className}
        onClick={() => setOpen((o) => !o)}
        aria-label="Session info"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        title="When this session started, its turns, its connection, and its project and task"
        data-testid="session-info-button"
      >
        <InfoOutlined style={{ fontSize: 16 }} aria-hidden="true" />
      </button>
      {open && createPortal(
        <div ref={panel} id={panelId} role="dialog" aria-label="Session info" className={styles.panel} style={{ ...place, width: WIDTH }}>
          <SessionInfoPanel sessionId={sessionId} refreshKey={refreshKey} />
        </div>,
        document.body,
      )}
    </>
  );
}
