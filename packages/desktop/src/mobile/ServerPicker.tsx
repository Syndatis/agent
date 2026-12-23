/**
 * Settings > Server: the servers saved on this phone with their API keys.
 * Tapping one checks it and switches to it; Edit and Add open a form. A
 * server that does not answer or refuses the key leaves the one in use alone.
 */
import React, { useState } from 'react';

import {
  activateServer,
  normalizeServerUrl,
  readSavedServers,
  removeServer,
  saveServer,
  serverLabel,
  tryServer,
  type SavedServer,
} from '../lib/saved-servers';

import styles from './mobile.module.css';
import now from './now.module.css';

/** The form: `original` is the address being edited, null for a new server. */
interface Draft {
  original: string | null;
  name: string;
  url: string;
  key: string;
}

export const ServerPicker: React.FC<{
  /** The address in use. */
  serverUrl: string;
  /** Another server, or another key, is in use now. */
  onSwitched: () => void;
}> = ({ serverUrl, onSwitched }) => {
  const current = normalizeServerUrl(serverUrl);
  const [servers, setServers] = useState(() => readSavedServers(serverUrl));
  const [draft, setDraft] = useState<Draft | null>(null);
  const [checking, setChecking] = useState<string | null>(null);
  const [note, setNote] = useState('');

  const connect = async (server: SavedServer): Promise<boolean> => {
    setChecking(server.url);
    setNote('');
    const problem = await tryServer(server);
    setChecking(null);
    if (problem) {
      setNote(problem);
      return false;
    }
    activateServer(server);
    return true;
  };

  const choose = async (server: SavedServer) => {
    if (server.url === current) return;
    if (!server.key) {
      setDraft({ original: server.url, name: server.name, url: server.url, key: '' });
      setNote('Enter the API key of this server.');
      return;
    }
    if (!(await connect(server))) return;
    // Writes the list too: the server in use so far may not have been saved yet.
    saveServer(servers, server);
    onSwitched();
  };

  const submit = async (use: boolean) => {
    if (!draft) return;
    const url = normalizeServerUrl(draft.url);
    if (!url) {
      setNote('Enter a full URL, e.g. http://192.0.2.10:4040');
      return;
    }
    const before = servers.find((s) => s.url === draft.original);
    if (url !== draft.original && servers.some((s) => s.url === url)) {
      setNote('A server with this address is already saved.');
      return;
    }
    const server: SavedServer = { url, name: draft.name.trim(), key: draft.key.trim() || before?.key || '' };
    if (!server.key) {
      setNote('An API key is required.');
      return;
    }
    const changed = !before || before.url !== server.url || before.key !== server.key;
    const switching = use || (draft.original === current && changed);
    if (switching && !(await connect(server))) return;
    setServers(saveServer(servers, server, draft.original ?? undefined));
    setDraft(null);
    setNote(switching ? '' : 'Saved.');
    if (switching) onSwitched();
  };

  const remove = (server: SavedServer) => {
    if (!window.confirm(`Remove ${serverLabel(server)}? Its API key is forgotten on this device.`)) return;
    setServers(removeServer(servers, server.url));
    setDraft(null);
    setNote('');
  };

  const edited = draft?.original ? servers.find((s) => s.url === draft.original) : undefined;
  const editingCurrent = !!edited && edited.url === current;
  const busy = checking !== null;

  return (
    <>
      {!draft && (
        <ul className={now.serverList} aria-label="Saved servers">
          {servers.map((server) => {
            const active = server.url === current;
            const label = serverLabel(server);
            return (
              <li key={server.url} className={now.serverItem}>
                <button
                  type="button"
                  className={now.manageRow}
                  aria-current={active ? 'true' : undefined}
                  disabled={busy}
                  onClick={() => void choose(server)}
                >
                  <span className={now.manageLabel}>{label}</span>
                  <span className={now.manageNote}>
                    {checking === server.url ? 'Connecting…' : `${active ? 'Connected · ' : ''}${server.url}`}
                  </span>
                </button>
                <button
                  type="button"
                  className={styles.secondary}
                  aria-label={`Edit ${label}`}
                  disabled={busy}
                  onClick={() => { setNote(''); setDraft({ original: server.url, name: server.name, url: server.url, key: '' }); }}
                >
                  Edit
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {!draft && (
        <button type="button" className={styles.secondary} disabled={busy} onClick={() => { setNote(''); setDraft({ original: null, name: '', url: '', key: '' }); }}>
          Add a server
        </button>
      )}

      {draft && (
        <form className={now.serverForm} aria-label={edited ? 'Edit server' : 'Add a server'} onSubmit={(e) => { e.preventDefault(); void submit(!editingCurrent); }}>
          <label className={styles.field}>
            <span className={styles.label}>Name (optional)</span>
            <input className={styles.input} value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} placeholder="Home" />
          </label>
          <label className={styles.field}>
            <span className={styles.label}>Server URL</span>
            <input
              className={styles.input}
              type="url"
              value={draft.url}
              onChange={(e) => setDraft({ ...draft, url: e.target.value })}
              placeholder="http://192.0.2.10:4040"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              inputMode="url"
            />
          </label>
          <label className={styles.field}>
            <span className={styles.label}>{edited?.key ? 'API key (leave blank to keep the saved one)' : 'API key'}</span>
            <input
              className={styles.input}
              type="password"
              value={draft.key}
              onChange={(e) => setDraft({ ...draft, key: e.target.value })}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </label>
          <button type="submit" className={styles.primary} disabled={busy}>
            {busy ? 'Checking…' : editingCurrent ? 'Save' : 'Save and connect'}
          </button>
          {!editingCurrent && (
            <button type="button" className={styles.secondary} disabled={busy} onClick={() => void submit(false)}>Save without connecting</button>
          )}
          <button type="button" className={styles.secondary} disabled={busy} onClick={() => { setDraft(null); setNote(''); }}>Cancel</button>
          {edited && !editingCurrent && (
            <button type="button" className={styles.danger} disabled={busy} onClick={() => remove(edited)}>Remove this server</button>
          )}
        </form>
      )}
      {note && <div className={styles.hint} role="status">{note}</div>}
    </>
  );
};
