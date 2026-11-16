/**
 * What the Info tab can change about a session besides its goal and its
 * connection: the title, the working directory, the model and effort a
 * Claude Code or Codex chat runs on, and the session itself (delete).
 */
import type { ExecutorModelCatalog, TaskExecutor } from '@syndatis-agent/session-view';
import React, { useEffect, useState } from 'react';

import AgentSettingsSwitcher, { type AgentSettings } from '../components/AgentSettingsSwitcher';
import { isAbsolutePath, runsOnLabel } from '../lib/agent-labels';
import { deleteAgentSession, generateChatTitle, getExecutorModels, setChatTitle, setSessionWorkingDirectory } from '../lib/api';
import { errorText } from '../lib/error-text';

import styles from './mobile.module.css';

/** Rename a chat, or have the default model title it from its transcript. */
export const TitleEditor: React.FC<{ sessionId: string; title: string; onChanged: (title: string) => void }> = ({
  sessionId,
  title,
  onChanged,
}) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const [busy, setBusy] = useState<'' | 'save' | 'generate'>('');
  const [error, setError] = useState('');

  const save = async () => {
    const next = draft.trim();
    if (!next) return;
    setBusy('save');
    setError('');
    try {
      onChanged(await setChatTitle(sessionId, next));
      setEditing(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy('');
    }
  };
  const generate = async () => {
    setBusy('generate');
    setError('');
    try {
      const next = await generateChatTitle(sessionId);
      onChanged(next);
      setDraft(next);
      setEditing(false);
    } catch (err) {
      setError(`No title: ${errorText(err)}`);
    } finally {
      setBusy('');
    }
  };

  return (
    <div className={styles.infoBlock} data-testid="m-title-editor">
      <span className={styles.label}>Title</span>
      {editing ? (
        <>
          <input className={styles.input} value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Title" maxLength={200} />
          <div className={styles.actions}>
            <button type="button" className={styles.primary} onClick={() => void save()} disabled={!!busy || !draft.trim()}>
              {busy === 'save' ? 'Saving…' : 'Save'}
            </button>
            <button type="button" className={styles.secondary} onClick={() => setEditing(false)} disabled={!!busy}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <>
          <span className={styles.infoValue}>{title}</span>
          <div className={styles.actions}>
            <button type="button" className={styles.secondary} onClick={() => { setDraft(title); setEditing(true); }} disabled={!!busy}>
              Rename
            </button>
            <button type="button" className={styles.secondary} onClick={() => void generate()} disabled={!!busy}>
              {busy === 'generate' ? 'Writing a title…' : 'Title from transcript'}
            </button>
          </div>
        </>
      )}
      {error && <div className={styles.hint} role="alert">{error}</div>}
    </div>
  );
};

/** Where a native chat's file and shell tools run; applies from the next message. */
export const DirectoryEditor: React.FC<{
  sessionId: string;
  directory?: string;
  running: boolean;
  onChanged: (directory: string) => void;
}> = ({ sessionId, directory, running, onChanged }) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(directory ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const save = async () => {
    const next = draft.trim();
    if (!next) return;
    if (!isAbsolutePath(next)) {
      setError('Give the full path, starting with /.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      onChanged(await setSessionWorkingDirectory(sessionId, next));
      setEditing(false);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.infoBlock} data-testid="m-directory-editor">
      <span className={styles.label}>Working directory</span>
      {editing ? (
        <>
          <input
            className={styles.input}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="/path/to/project"
            aria-label="Working directory"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
          <div className={styles.hintQuiet}>The chat&apos;s file and shell tools run here, from your next message.</div>
          <div className={styles.actions}>
            <button type="button" className={styles.primary} onClick={() => void save()} disabled={busy || running || !draft.trim()}>
              {busy ? 'Saving…' : running ? 'Wait for the turn to end' : 'Save'}
            </button>
            <button type="button" className={styles.secondary} onClick={() => setEditing(false)} disabled={busy}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <>
          <span className={styles.infoValue}>{directory || 'Not set'}</span>
          <div className={styles.actions}>
            <button type="button" className={styles.secondary} onClick={() => { setDraft(directory ?? ''); setError(''); setEditing(true); }}>
              Change directory
            </button>
          </div>
        </>
      )}
      {error && <div className={styles.hint} role="alert">{error}</div>}
    </div>
  );
};

/** The model and effort a Claude Code or Codex chat runs on, changeable from its next turn. */
export const AgentModelEditor: React.FC<{
  sessionId: string;
  provider: Exclude<TaskExecutor, 'syndatis'>;
  model?: string;
  effort?: string;
  running: boolean;
}> = ({ sessionId, provider, model, effort, running }) => {
  const [catalog, setCatalog] = useState<ExecutorModelCatalog | null>(null);
  const [changing, setChanging] = useState(false);
  const [settings, setSettings] = useState<AgentSettings | null>(null);
  useEffect(() => {
    let alive = true;
    setCatalog(null);
    getExecutorModels(provider)
      .then((next) => { if (alive) setCatalog(next); })
      .catch(() => { if (alive) setCatalog({ models: [], efforts: [], warning: "Could not load the CLI's models; enter a model ID." }); });
    return () => { alive = false; };
  }, [provider]);
  useEffect(() => { setSettings(null); setChanging(false); }, [sessionId]);
  const current = settings ?? { model, effort };

  return (
    <div className={styles.infoBlock} data-testid="m-agent-model">
      <span className={styles.label}>Runs on</span>
      <span className={styles.infoValue}>{runsOnLabel(provider, current.model, current.effort, catalog)}</span>
      {changing ? (
        <AgentSettingsSwitcher
          sessionId={sessionId}
          provider={provider}
          model={current.model}
          effort={current.effort}
          catalog={catalog}
          running={running}
          onChanged={(to) => { setSettings(to); setChanging(false); }}
          onCancel={() => setChanging(false)}
        />
      ) : (
        <div className={styles.actions}>
          <button type="button" className={styles.secondary} onClick={() => setChanging(true)}>
            Change model or effort
          </button>
        </div>
      )}
    </div>
  );
};

/** Delete the session and its history, after asking. */
export const DeleteSessionButton: React.FC<{ sessionId: string; onDeleted: () => void }> = ({ sessionId, onDeleted }) => {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const remove = async () => {
    if (!window.confirm('Delete this session? Its history will be lost.')) return;
    setBusy(true);
    setError('');
    try {
      await deleteAgentSession(sessionId);
      onDeleted();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <div className={styles.infoBlock}>
      <button type="button" className={styles.danger} onClick={() => void remove()} disabled={busy} data-testid="m-delete-session">
        {busy ? 'Deleting…' : 'Delete session'}
      </button>
      {error && <div className={styles.hint} role="alert">{error}</div>}
    </div>
  );
};
