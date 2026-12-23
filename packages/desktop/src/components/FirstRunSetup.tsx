import React, { useState } from 'react';

import { checkServer, describeLoginFailure, login, setApiKey, setServerUrl } from '../lib/api';
import { activateServer, readSavedServers, saveServer, serverLabel, tryServer, type SavedServer } from '../lib/saved-servers';

import styles from './FirstRunSetup.module.css';

interface FirstRunSetupProps {
  /** Called after the server answered and the key (if any) was accepted. */
  onComplete: () => void;
  /** Address to prefill: the one the user gave last time, or same-origin on the web. */
  defaultUrl?: string;
  /** Why the app is back here — a sign-in with the stored credentials failed. */
  error?: string;
  /** Offer the servers saved on this device, and save the one connected to (the phone). */
  savedServers?: boolean;
}

/**
 * The connect screen: where the server is and the key it takes.
 *
 * Shown by the webapp when same-origin serves no Syndatis backend, by the
 * Android app on every fresh install, and again by either whenever a
 * sign-in with the stored credentials fails. It verifies before it hands
 * off: the address must answer on `/api/health`, and the key must be
 * accepted by `POST /api/sessions`. A blank key is tried too, since a
 * server may not require one; when it does, this screen says so.
 */
export const FirstRunSetup: React.FC<FirstRunSetupProps> = ({ onComplete, defaultUrl, error: initialError, savedServers = false }) => {
  const [url, setUrl] = useState<string>(defaultUrl ?? '');
  const [key, setKey] = useState<string>('');
  const [error, setError] = useState<string>(initialError ?? '');
  const [status, setStatus] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);

  // Read once, before a new address replaces the one in use.
  const [servers] = useState<SavedServer[]>(() => (savedServers ? readSavedServers().filter((s) => s.key) : []));

  const handleChoose = async (server: SavedServer) => {
    setBusy(true);
    setError('');
    setUrl(server.url);
    setStatus(`Connecting to ${serverLabel(server)}…`);
    const problem = await tryServer(server);
    setStatus('');
    setBusy(false);
    if (problem) {
      setError(problem);
      return;
    }
    saveServer(servers, server);
    activateServer(server);
    onComplete();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = url.trim().replace(/\/+$/, '');
    if (!trimmed) {
      setError('Server URL is required.');
      return;
    }
    try {
      new URL(trimmed);
    } catch {
      setError('Please enter a full URL, e.g. http://192.0.2.10:4040');
      return;
    }

    setBusy(true);
    setError('');
    try {
      setStatus(`Looking for a server at ${trimmed}…`);
      const reachable = await checkServer(trimmed);
      if (!reachable.ok) {
        setError(reachable.reason);
        return;
      }

      setServerUrl(trimmed);
      const presented = key.trim();
      setStatus(presented ? 'Checking the API key…' : 'Signing in…');
      try {
        await login(presented);
      } catch (err) {
        setError(
          presented
            ? describeLoginFailure(err, trimmed)
            : 'This server requires an API key. Create one in the server manager and enter it here.',
        );
        return;
      }
      if (presented) {
        setApiKey(presented);
        try {
          localStorage.setItem('syndatis.apiKey', presented);
        } catch {
          // non-fatal: the key still works for this run
        }
        if (savedServers) {
          saveServer(servers, { url: trimmed, key: presented, name: servers.find((s) => s.url === trimmed)?.name ?? '' });
        }
      }
      onComplete();
    } finally {
      setStatus('');
      setBusy(false);
    }
  };

  return (
    <div className={styles.overlay}>
      <form className={styles.card} onSubmit={handleSubmit} data-testid="first-run">
        <h2 className={styles.title}>Connect to a Syndatis server</h2>
        <p className={styles.subtitle}>
          The address of a running @syndatis-agent/server and, if it requires one, an API key from
          the server manager.
        </p>

        {error && (
          <div className={styles.error} role="alert" data-testid="first-run-error">
            {error}
          </div>
        )}
        {status && (
          <div className={styles.subtitle} role="status">
            {status}
          </div>
        )}

        {servers.length > 0 && (
          <div className={styles.saved} role="group" aria-label="Saved servers">
            {servers.map((server) => (
              <button key={server.url} type="button" className={styles.savedServer} disabled={busy} onClick={() => void handleChoose(server)}>
                <strong>{serverLabel(server)}</strong>
                <span>{server.url}</span>
              </button>
            ))}
          </div>
        )}

        <div className={styles.formGroup}>
          <label htmlFor="first-run-url">Server URL</label>
          <input
            id="first-run-url"
            className={styles.input}
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="http://192.0.2.10:4040"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            inputMode="url"
            autoFocus
          />
        </div>

        <div className={styles.formGroup}>
          <label htmlFor="first-run-key">API key</label>
          <input
            id="first-run-key"
            className={styles.input}
            type="password"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="Leave blank if the server needs none"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
          />
        </div>

        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={busy}>
            {busy ? 'Checking…' : 'Connect'}
          </button>
        </div>
      </form>
    </div>
  );
};

export default FirstRunSetup;
