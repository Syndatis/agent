import React, { useState } from 'react';

import { setApiKey, setServerUrl } from '../lib/api';

import styles from './FirstRunSetup.module.css';

interface FirstRunSetupProps {
  /** Called after the user successfully saves a server URL. */
  onComplete: () => void;
  /** Default value to prefill — typically `window.location.origin`. */
  defaultUrl?: string;
}

/**
 * Minimal one-shot setup screen for the webapp build.
 *
 * Rendered by App.tsx only when the browser-runtime heuristic decides
 * we need to ask (no Tauri, no stored URL, same-origin probe failed).
 * Not used in the Tauri shell.
 *
 * Keeps the surface intentionally tiny: URL + optional API key, save to
 * localStorage via api.ts, and hand off to App.tsx. No multi-step
 * wizard, no persona creation, no routing — App.tsx conditionally
 * renders this INSTEAD of the main shell until `onComplete` fires.
 */
export const FirstRunSetup: React.FC<FirstRunSetupProps> = ({ onComplete, defaultUrl }) => {
  const [url, setUrl] = useState<string>(defaultUrl ?? '');
  const [key, setKey] = useState<string>('');
  const [error, setError] = useState<string>('');
  const [saving, setSaving] = useState<boolean>(false);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = url.trim().replace(/\/+$/, '');
    if (!trimmed) {
      setError('Server URL is required.');
      return;
    }
    try {
      // Basic sanity check: must parse as an absolute URL.
      new URL(trimmed);
    } catch {
      setError('Please enter a full URL, e.g. http://localhost:4040');
      return;
    }

    setSaving(true);
    setError('');
    try {
      setServerUrl(trimmed);
      if (key.trim()) {
        setApiKey(key.trim());
        try {
          localStorage.setItem('syndatis.apiKey', key.trim());
        } catch {
          // non-fatal
        }
      }
      onComplete();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setSaving(false);
    }
  };

  return (
    <div className={styles.overlay}>
      <form className={styles.card} onSubmit={handleSubmit}>
        <h2 className={styles.title}>Connect to a Syndatis server</h2>
        <p className={styles.subtitle}>
          Point this webapp at a running @syndatis-agent/server instance. You can change this
          later from the API Key manager.
        </p>

        {error && <div className={styles.error}>{error}</div>}

        <div className={styles.formGroup}>
          <label htmlFor="first-run-url">Server URL</label>
          <input
            id="first-run-url"
            className={styles.input}
            type="url"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="http://localhost:4040"
            autoFocus
          />
        </div>

        <div className={styles.formGroup}>
          <label htmlFor="first-run-key">API key (optional)</label>
          <input
            id="first-run-key"
            className={styles.input}
            type="password"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="Leave blank to set later"
          />
        </div>

        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={saving}>
            {saving ? 'Saving…' : 'Continue'}
          </button>
        </div>
      </form>
    </div>
  );
};

export default FirstRunSetup;
