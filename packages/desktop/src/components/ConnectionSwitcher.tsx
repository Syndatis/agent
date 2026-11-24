/**
 * Move a chat to another connection, while it runs too: the server stops its
 * turn and has it carry on on the new one. A chat used to stay on a model
 * that had run out of credit until its turn ended, which it no longer could.
 */
import { isConnectionActive, isTextConnection, type ConnectionConfig } from '@syndatis-agent/core/types/connection';
import React, { useEffect, useState } from 'react';

import { getConnections, switchSessionConnection } from '../lib/api';
import { errorText } from '../lib/error-text';

import styles from './ConnectionSwitcher.module.css';

export interface SwitchedConnection {
  connectionId: string;
  /** The model it now runs: the one asked for, else the connection's own. */
  model?: string;
  continued: boolean;
}

interface Props {
  sessionId: string;
  connectionId?: string;
  running: boolean;
  onSwitched: (to: SwitchedConnection) => void;
  onCancel?: () => void;
}

export default function ConnectionSwitcher({ sessionId, connectionId, running, onSwitched, onCancel }: Props) {
  const [connections, setConnections] = useState<ConnectionConfig[] | null>(null);
  const [target, setTarget] = useState(connectionId ?? '');
  const [model, setModel] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    getConnections()
      .then((all) => {
        if (!alive) return;
        // A chat with its own history cannot move onto a CLI connection: the server refuses it.
        const usable = all.filter((c) => isTextConnection(c) && isConnectionActive(c));
        setConnections(usable);
        setTarget((t) => usable.some((c) => c.id === t) ? t : usable[0]?.id ?? '');
      })
      .catch((err: unknown) => alive && setError(errorText(err)));
    return () => {
      alive = false;
    };
  }, []);

  const chosen = connections?.find((c) => c.id === target);
  const unchanged = target === connectionId && !model.trim();

  const submit = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await switchSessionConnection(sessionId, target, { model: model.trim() || undefined, note: note.trim() || undefined });
      onSwitched({ connectionId: result.connectionId ?? target, model: result.model ?? chosen?.model, continued: result.continued });
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className={styles.switcher} aria-label="Change connection" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
      <label>
        Connection
        <select value={target} onChange={(e) => setTarget(e.target.value)} disabled={!connections || busy}>
          {!connections && <option value="">Loading…</option>}
          {connections?.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name || c.id}{c.model ? ` · ${c.model}` : ''}{c.id === connectionId ? ' (current)' : ''}
            </option>
          ))}
        </select>
      </label>
      <label>
        Model
        <input
          value={model}
          onChange={(e) => setModel(e.target.value)}
          placeholder={chosen?.model ? `Connection default · ${chosen.model}` : 'Connection default'}
          disabled={busy}
        />
      </label>
      {running && (
        <label>
          Note for the chat (optional)
          <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder="Why it moved, or what to do next" disabled={busy} />
        </label>
      )}
      <p className={styles.hint}>
        {running
          ? 'Its running turn is stopped, and it carries on on the new connection.'
          : 'Its next turn runs on the new connection.'}
      </p>
      {error && <p className={styles.error} role="alert">{error}</p>}
      <div className={styles.buttons}>
        {onCancel && <button type="button" onClick={onCancel} disabled={busy}>Cancel</button>}
        <button type="submit" className={styles.primary} disabled={busy || !chosen || unchanged}>
          {busy ? (running ? 'Stopping and moving…' : 'Moving…') : 'Switch'}
        </button>
      </div>
    </form>
  );
}
