import { writeText } from '@tauri-apps/plugin-clipboard-manager';
import { useCallback, useEffect, useState } from 'react';

import * as api from './api';
import { availableActions, formatDate, stateDetail, stateLabel } from './format';
import type { ApiKey, ApiKeyListing, Settings, Status } from './types';

type Tab = 'keys' | 'settings';

const EMPTY_STATUS: Status = {
  state: 'stopped',
  url: '',
  health: null,
  message: null,
  logFile: '',
  canStart: false,
  reclaimed: false,
};

export default function App() {
  const [tab, setTab] = useState<Tab>('keys');
  const [status, setStatus] = useState<Status>(EMPTY_STATUS);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.getStatus().then(setStatus).catch((e) => setError(String(e)));
    const unlisteners = [
      api.onStatus(setStatus),
      api.onError(setError),
      api.onTabRequest((requested) => {
        if (requested === 'keys' || requested === 'settings') setTab(requested);
      }),
    ];
    return () => {
      // Each listener registration is a promise; drop them all on unmount.
      unlisteners.forEach((pending) => void pending.then((off) => off()));
    };
  }, []);

  const act = useCallback(async (action: () => Promise<Status>) => {
    setBusy(true);
    setError(null);
    try {
      setStatus(await action());
    } catch (e) {
      setError(String(e));
      // The attempt failed, but the state may still have moved.
      await api.getStatus().then(setStatus).catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }, []);

  const actions = availableActions(status);

  return (
    <div className="app">
      <header className="status-bar">
        <span className={`dot dot-${status.state}`} aria-hidden="true" />
        <div className="status-text">
          <div className="status-headline">
            {stateLabel(status.state)}
            {status.url ? <span className="status-url">{status.url}</span> : null}
          </div>
          <div className="status-detail">{stateDetail(status)}</div>
        </div>
        <div className="status-actions">
          <button type="button" disabled={busy || !actions.start} onClick={() => act(api.startServer)}>
            Start
          </button>
          <button type="button" disabled={busy || !actions.restart} onClick={() => act(api.restartServer)}>
            Restart
          </button>
          <button type="button" disabled={busy || !actions.stop} onClick={() => act(api.stopServer)}>
            Stop
          </button>
        </div>
      </header>

      {error ? (
        <div className="banner banner-error" role="alert">
          <span>{error}</span>
          <button type="button" className="link" onClick={() => setError(null)}>
            Dismiss
          </button>
        </div>
      ) : null}

      <nav className="tabs">
        <button type="button" className={tab === 'keys' ? 'tab active' : 'tab'} onClick={() => setTab('keys')}>
          API keys
        </button>
        <button
          type="button"
          className={tab === 'settings' ? 'tab active' : 'tab'}
          onClick={() => setTab('settings')}
        >
          Settings
        </button>
      </nav>

      <main className="content">
        {tab === 'keys' ? <KeysPanel onError={setError} /> : <SettingsPanel onError={setError} />}
      </main>
    </div>
  );
}

function KeysPanel({ onError }: { onError: (message: string | null) => void }) {
  const [keys, setKeys] = useState<ApiKeyListing[] | null>(null);
  const [description, setDescription] = useState('');
  /** The one key we are allowed to show in full: the one just minted. */
  const [revealed, setRevealed] = useState<ApiKey | null>(null);
  const [copied, setCopied] = useState(false);

  const reload = useCallback(() => {
    api
      .listApiKeys()
      .then(setKeys)
      .catch((e) => {
        setKeys([]);
        onError(String(e));
      });
  }, [onError]);

  useEffect(reload, [reload]);

  const create = async () => {
    onError(null);
    try {
      const key = await api.createApiKey(description.trim() || null);
      setRevealed(key);
      setCopied(false);
      setDescription('');
      reload();
    } catch (e) {
      onError(String(e));
    }
  };

  const copy = async (value: string) => {
    try {
      await writeText(value);
      setCopied(true);
    } catch (e) {
      onError(String(e));
    }
  };

  return (
    <section>
      <p className="hint">
        Keys live in <code>~/.synagent/api_keys.sqlite</code>. The server re-reads the table on every
        handshake, so a new key works straight away — no restart.
      </p>

      <div className="row">
        <input
          type="text"
          placeholder="What is this key for? (e.g. VS Code on this laptop)"
          value={description}
          onChange={(event) => setDescription(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void create();
          }}
        />
        <button type="button" className="primary" onClick={() => void create()}>
          New key
        </button>
      </div>

      {revealed ? (
        <div className="banner banner-reveal">
          <div>
            <strong>Copy this now — it is not shown again.</strong>
            <code className="secret">{revealed.key}</code>
          </div>
          <div className="reveal-actions">
            <button type="button" className="primary" onClick={() => void copy(revealed.key)}>
              {copied ? 'Copied' : 'Copy'}
            </button>
            <button type="button" className="link" onClick={() => setRevealed(null)}>
              Done
            </button>
          </div>
        </div>
      ) : null}

      {keys === null ? (
        <p className="hint">Loading…</p>
      ) : keys.length === 0 ? (
        <p className="empty">
          No API keys yet. Create one to connect the VS Code extension, the CLI or a browser client.
        </p>
      ) : (
        <table className="keys">
          <thead>
            <tr>
              <th>Description</th>
              <th>Key</th>
              <th>Created</th>
              <th>Status</th>
              <th aria-label="Actions" />
            </tr>
          </thead>
          <tbody>
            {keys.map((key) => (
              <tr key={key.id} className={key.status === 'active' ? undefined : 'inactive'}>
                <td>{key.description ?? <span className="muted">—</span>}</td>
                <td>
                  <code>{key.hint}</code>
                </td>
                <td>{formatDate(key.creationDate)}</td>
                <td>
                  <span className={`pill pill-${key.status}`}>{key.status}</span>
                </td>
                <td className="right">
                  {key.status === 'active' ? (
                    <button
                      type="button"
                      className="link"
                      onClick={() => api.revokeApiKey(key.id).then(reload).catch((e) => onError(String(e)))}
                    >
                      Revoke
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="link danger"
                      onClick={() => api.deleteApiKey(key.id).then(reload).catch((e) => onError(String(e)))}
                    >
                      Delete
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

function SettingsPanel({ onError }: { onError: (message: string | null) => void }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    api.getSettings().then(setSettings).catch((e) => onError(String(e)));
  }, [onError]);

  if (!settings) return <p className="hint">Loading…</p>;

  const update = <K extends keyof Settings>(field: K, value: Settings[K]) => {
    setSettings({ ...settings, [field]: value });
    setSaved(false);
  };

  const save = async () => {
    onError(null);
    try {
      setSettings(await api.saveSettings(settings));
      setSaved(true);
    } catch (e) {
      onError(String(e));
    }
  };

  return (
    <section className="settings">
      <label>
        <span>Host</span>
        <input value={settings.host} onChange={(event) => update('host', event.target.value)} />
        <small>127.0.0.1 keeps the server off the network. Use 0.0.0.0 only deliberately.</small>
      </label>

      <label>
        <span>Port</span>
        <input
          type="number"
          min={1}
          max={65535}
          value={settings.port}
          onChange={(event) => update('port', Number(event.target.value))}
        />
        <small>4040 is what the VS Code extension and the desktop app look for.</small>
      </label>

      <label>
        <span>Workspace folder</span>
        <input
          placeholder="Auto-detect from where this app was launched"
          value={settings.workspaceRoot ?? ''}
          onChange={(event) => update('workspaceRoot', event.target.value.trim() || null)}
        />
        <small>The Syndatis checkout to run the built server from.</small>
      </label>

      <label>
        <span>Node binary</span>
        <input value={settings.nodeBin} onChange={(event) => update('nodeBin', event.target.value)} />
        <small>An absolute path if your Node lives in a version manager the desktop session cannot see.</small>
      </label>

      <label className="checkbox">
        <input
          type="checkbox"
          checked={settings.startOnLaunch}
          onChange={(event) => update('startOnLaunch', event.target.checked)}
        />
        <span>Start the server when this app launches</span>
      </label>

      <label className="checkbox">
        <input
          type="checkbox"
          checked={settings.autostart}
          onChange={(event) => update('autostart', event.target.checked)}
        />
        <span>Launch this app at login</span>
      </label>

      <div className="row">
        <button type="button" className="primary" onClick={() => void save()}>
          Save
        </button>
        {saved ? <span className="hint">Saved. Restart the server to apply host and port.</span> : null}
      </div>
    </section>
  );
}
