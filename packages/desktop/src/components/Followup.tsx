/**
 * Followup chats: a new chat opened from an existing chat on any chosen
 * connection (native or coding agent), with read-only history tools for the
 * previous session, previous connection details in its system prompt, and an
 * optional handoff note written by the previous model.
 */
import ExpandMore from '@mui/icons-material/ExpandMore';
import { isAgentProvider, isConnectionActive, isLLMProvider } from '@syndatis-agent/core/types/connection';
import type { ExecutorModelCatalog } from '@syndatis-agent/session-view';
import React, { useCallback, useEffect, useRef, useState } from 'react';

import { agentName, effortLabel } from '../lib/agent-labels';
import {
  followupSession,
  getConnections,
  getDefaultConnectionId,
  getExecutorModels,
  listFollowups,
  type ConnectionConfig,
  type FollowupSummary,
} from '../lib/api';
import { errorText } from '../lib/error-text';
import { sessionHref } from '../lib/session-links';

import ActionButton from './ActionButton';
import styles from './Followup.module.css';
import { MessageTextBlock } from './Message';
import { SessionLink } from './Reflection';

export interface FollowupTarget {
  id: string;
  title: string;
  connectionId?: string;
  connectionName?: string;
  provider?: string;
  model?: string;
  effort?: string;
  handoffNote?: string;
}

/** `metadata.followupOf` when the session is a followup chat. */
export function followupTargetOf(metadata: unknown): FollowupTarget | undefined {
  const raw = (metadata as { followupOf?: Record<string, unknown> } | undefined)?.followupOf;
  if (!raw || typeof raw.id !== 'string' || !raw.id) return undefined;
  const str = (key: string) => (typeof raw[key] === 'string' && (raw[key] as string).trim() ? (raw[key] as string) : undefined);
  return {
    id: raw.id,
    title: typeof raw.title === 'string' ? raw.title : '',
    ...(str('connectionId') ? { connectionId: str('connectionId') } : {}),
    ...(str('connectionName') ? { connectionName: str('connectionName') } : {}),
    ...(str('provider') ? { provider: str('provider') } : {}),
    ...(str('model') ? { model: str('model') } : {}),
    ...(str('effort') ? { effort: str('effort') } : {}),
    ...(str('handoffNote') ? { handoffNote: str('handoffNote') } : {}),
  };
}

/** A forward continuation arrow: what marks a followup action and banner. */
export const FollowupIcon: React.FC<{ size?: number }> = ({ size = 14 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" className={styles.icon}>
    <path d="M5 6v6a4 4 0 0 0 4 4h10" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    <path d="m15 12 4 4-4 4" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>
);

function openVia(onOpenSession: ((id: string) => void) | undefined, id: string): void {
  if (onOpenSession) onOpenSession(id);
  else window.location.assign(sessionHref(id));
}

function formatPrevConnection(target: FollowupTarget): string | undefined {
  const parts: string[] = [];
  if (target.connectionName) parts.push(target.connectionName);
  else if (target.provider) parts.push(isAgentProvider(target.provider) ? agentName(target.provider) : target.provider);
  if (target.model) parts.push(target.model);
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

/** The top of a followup chat: links back to the previous session and optionally expands its handoff note. */
export const FollowupBanner: React.FC<{
  target: FollowupTarget;
  onOpenSession?: (id: string) => void;
  className?: string;
}> = ({ target, onOpenSession, className }) => {
  const [showNote, setShowNote] = useState(false);
  const prev = formatPrevConnection(target);
  return (
    <div className={`${styles.bannerWrap} ${className ?? ''}`} role="note" data-testid="followup-banner">
      <div className={styles.banner}>
        <FollowupIcon />
        <span>Followup to</span>
        <SessionLink
          sessionId={target.id}
          onOpenSession={onOpenSession}
          className={styles.bannerLink}
          title="Open the previous session this chat follows up on"
        >
          {target.title || target.id}
        </SessionLink>
        {prev && <span className={styles.bannerMeta}>({prev})</span>}
        {target.handoffNote && (
          <button
            type="button"
            className={styles.noteToggle}
            onClick={() => setShowNote((v) => !v)}
            aria-expanded={showNote}
            data-testid="followup-note-toggle"
          >
            {showNote ? 'Hide handoff note' : 'Handoff note'}
          </button>
        )}
      </div>
      {showNote && target.handoffNote && (
        <div className={styles.handoffBody} data-testid="followup-handoff-body">
          <MessageTextBlock text={target.handoffNote} />
        </div>
      )}
    </div>
  );
};

/**
 * The Followup action on a chat: pick a connection (and optional model/effort),
 * optionally ask the previous model to write a handoff note, and open the new
 * followup chat where the user directs what to do next.
 */
export const FollowupControl: React.FC<{
  sessionId: string;
  currentConnectionId?: string;
  running?: boolean;
  onOpenSession?: (id: string) => void;
  /** The panel opens in the flow (phone Info tab) rather than as a popover. */
  inline?: boolean;
  buttonClassName?: string;
}> = ({ sessionId, currentConnectionId, running = false, onOpenSession, inline = false, buttonClassName }) => {
  const [open, setOpen] = useState(false);
  const [followups, setFollowups] = useState<FollowupSummary[]>([]);
  const [connections, setConnections] = useState<ConnectionConfig[] | null>(null);
  const [connectionId, setConnectionId] = useState(currentConnectionId ?? '');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [catalog, setCatalog] = useState<ExecutorModelCatalog>({ models: [], efforts: [] });
  const [handoffNote, setHandoffNote] = useState(false);
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');
  const box = useRef<HTMLSpanElement>(null);

  const refreshFollowups = useCallback(async () => {
    try {
      setFollowups(await listFollowups(sessionId));
    } catch {
      // A server without followups lists none.
    }
  }, [sessionId]);

  useEffect(() => {
    setFollowups([]);
    setOpen(false);
    setError('');
    setHandoffNote(false);
    setModel('');
    setEffort('');
    void refreshFollowups();
  }, [refreshFollowups]);

  // Load active chat connections when the panel opens.
  useEffect(() => {
    if (!open) return;
    let alive = true;
    Promise.all([getConnections(), getDefaultConnectionId().catch(() => null)])
      .then(([all, defaultId]) => {
        if (!alive) return;
        const usable = all.filter((c) => isLLMProvider(c.provider) && isConnectionActive(c));
        setConnections(usable);
        setConnectionId((prev) => {
          if (prev && usable.some((c) => c.id === prev)) return prev;
          if (currentConnectionId && usable.some((c) => c.id === currentConnectionId)) return currentConnectionId;
          if (defaultId && usable.some((c) => c.id === defaultId)) return defaultId;
          return usable[0]?.id ?? '';
        });
      })
      .catch((err: unknown) => {
        if (alive) setError(errorText(err));
      });
    return () => { alive = false; };
  }, [open, currentConnectionId]);

  const chosen = connections?.find((c) => c.id === connectionId);

  // Load model/effort catalog for the selected connection.
  useEffect(() => {
    if (!open || !chosen) {
      setCatalog({ models: [], efforts: [] });
      return;
    }
    let alive = true;
    const executor = isAgentProvider(chosen.provider) ? chosen.provider : 'syndatis';
    getExecutorModels(executor, executor === 'syndatis' ? chosen.id : undefined)
      .then((rows) => { if (alive) setCatalog(rows); })
      .catch(() => { if (alive) setCatalog({ models: [], efforts: [] }); });
    return () => { alive = false; };
  }, [open, chosen]);

  // Close desktop popover on outside click or Escape (unless currently creating a handoff note).
  useEffect(() => {
    if (!open || inline) return;
    const onDown = (event: MouseEvent) => {
      if (!creating && box.current && !box.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (!creating && event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open, inline, creating]);

  const selectedModel = catalog.models.find((m) => m.id === (model || chosen?.model || catalog.defaultModel));
  const efforts = selectedModel?.efforts ?? catalog.efforts;

  const submit = async () => {
    if (!chosen) return;
    setCreating(true);
    setError('');
    try {
      const id = await followupSession(sessionId, {
        connectionId: chosen.id,
        ...(model.trim() ? { model: model.trim() } : {}),
        ...(effort ? { effort } : {}),
        ...(handoffNote && !running ? { handoffNote: true } : {}),
      });
      setOpen(false);
      openVia(onOpenSession, id);
    } catch (err) {
      setError(`Could not open followup: ${errorText(err)}`);
    } finally {
      setCreating(false);
    }
  };

  const toggle = () => {
    if (!open) void refreshFollowups();
    setOpen((o) => !o);
  };

  const count = followups.length;
  return (
    <span ref={box} className={inline ? styles.controlInline : styles.control}>
      <ActionButton
        icon={<FollowupIcon />}
        label={creating ? (handoffNote ? 'Writing handoff…' : 'Opening…') : 'Followup'}
        className={buttonClassName}
        onClick={toggle}
        disabled={creating}
        aria-expanded={open}
        tip="Start a followup chat on a chosen connection with read-only access to this session's history and an optional handoff note."
        data-testid="followup-button"
      />
      {count > 0 && (
        <ActionButton
          plain
          icon={<ExpandMore fontSize="small" />}
          label={`Followups (${count})`}
          detail={count}
          className={buttonClassName}
          onClick={toggle}
          aria-expanded={open}
          data-testid="followups-button"
        />
      )}
      {open && (
        <div className={inline ? styles.panelInline : styles.panel} data-testid="followup-panel">
          <form className={styles.form} onSubmit={(e) => { e.preventDefault(); void submit(); }}>
            <label className={styles.field}>
              Connection
              <select
                value={connectionId}
                onChange={(e) => { setConnectionId(e.target.value); setModel(''); setEffort(''); }}
                disabled={!connections || creating}
                data-testid="followup-connection-select"
              >
                {!connections && <option value="">Loading…</option>}
                {connections && connections.length === 0 && <option value="">No active chat connections</option>}
                {connections?.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name || c.id} · {isAgentProvider(c.provider) ? agentName(c.provider) : c.provider}
                    {c.model ? ` (${c.model})` : ''}
                    {c.id === currentConnectionId ? ' (current)' : ''}
                  </option>
                ))}
              </select>
            </label>
            <div className={styles.row}>
              <label className={styles.field}>
                Model
                {catalog.models.length > 0 ? (
                  <select
                    value={model}
                    onChange={(e) => { setModel(e.target.value); setEffort(''); }}
                    disabled={creating}
                    data-testid="followup-model-select"
                  >
                    <option value="">{chosen?.model ? `Default · ${chosen.model}` : 'Connection default'}</option>
                    {catalog.models.map((m) => (
                      <option key={m.id} value={m.id}>{m.name}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    value={model}
                    onChange={(e) => setModel(e.target.value)}
                    placeholder={chosen?.model ? `Default · ${chosen.model}` : 'Connection default'}
                    disabled={creating}
                    data-testid="followup-model-input"
                  />
                )}
              </label>
              <label className={styles.field}>
                Effort
                <select
                  value={effort}
                  onChange={(e) => setEffort(e.target.value)}
                  disabled={creating || efforts.length === 0}
                  data-testid="followup-effort-select"
                >
                  <option value="">Default</option>
                  {efforts.map((level) => (
                    <option key={level} value={level}>{effortLabel(level)}</option>
                  ))}
                </select>
              </label>
            </div>
            <label className={`${styles.checkbox} ${running ? styles.checkboxDisabled : ''}`}>
              <input
                type="checkbox"
                checked={handoffNote && !running}
                onChange={(e) => setHandoffNote(e.target.checked)}
                disabled={creating || running}
                data-testid="followup-handoff-checkbox"
              />
              <span>Ask previous model for a handoff note</span>
            </label>
            <p className={styles.hint}>
              {running
                ? 'Handoff notes are unavailable while this session is running.'
                : 'The new chat gets read-only history tools for this session and starts ready for your instructions.'}
            </p>
            {error && <p className={styles.error} role="alert">{error}</p>}
            <div className={styles.actions}>
              <button type="button" className={styles.secondaryBtn} onClick={() => setOpen(false)} disabled={creating}>
                Cancel
              </button>
              <button
                type="submit"
                className={styles.primaryBtn}
                disabled={creating || !chosen}
                data-testid="followup-submit"
              >
                {creating ? (handoffNote ? 'Writing handoff note…' : 'Opening…') : 'Start followup'}
              </button>
            </div>
          </form>
          {count > 0 && (
            <div className={styles.existing} data-testid="followup-list">
              <div className={styles.existingHeader}>Previous followups</div>
              {followups.slice(0, 5).map((f) => (
                <SessionLink
                  key={f.id}
                  sessionId={f.id}
                  onOpenSession={(id) => { setOpen(false); openVia(onOpenSession, id); }}
                  className={styles.listItem}
                >
                  <FollowupIcon size={12} />
                  <span className={styles.listTitle}>{f.title}</span>
                  <span className={styles.listStatus}>· {f.status}</span>
                </SessionLink>
              ))}
              {count > 5 && <span className={styles.listMore}>{count - 5} older not shown</span>}
            </div>
          )}
        </div>
      )}
    </span>
  );
};
