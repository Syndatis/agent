/**
 * The phone's settings: where the server is, the key it takes, the language
 * to dictate in, and which shell to show.
 */
import React, { useState } from 'react';

import { probeServer, setApiKey, setServerUrl } from '../lib/api';
import type { SpeechBackend } from '../lib/speech';
import { rememberSurface } from '../lib/surface';

import styles from './mobile.module.css';

export const SPEECH_LANGUAGE_KEY = 'syndatis.mobile.speechLanguage';

export function readSpeechLanguage(): string {
  try {
    return localStorage.getItem(SPEECH_LANGUAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

export const MobileSettings: React.FC<{
  serverUrl: string;
  speech: SpeechBackend | null;
  speechLanguage: string;
  onSpeechLanguage: (lang: string) => void;
  onBack: () => void;
  onServerChanged: () => void;
}> = ({ serverUrl, speech, speechLanguage, onSpeechLanguage, onBack, onServerChanged }) => {
  const [url, setUrl] = useState(serverUrl);
  const [key, setKey] = useState('');
  const [probe, setProbe] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const trimmed = url.trim().replace(/\/+$/, '');
    if (!trimmed) {
      setProbe('Server URL is required.');
      return;
    }
    try {
      new URL(trimmed);
    } catch {
      setProbe('Enter a full URL, e.g. http://192.168.0.10:4040');
      return;
    }
    setBusy(true);
    setProbe(null);
    const ok = await probeServer(trimmed);
    if (!ok) {
      setProbe('No Syndatis server answered at that address.');
      setBusy(false);
      return;
    }
    setServerUrl(trimmed);
    if (key.trim()) {
      setApiKey(key.trim());
      try {
        localStorage.setItem('syndatis.apiKey', key.trim());
      } catch {
        // non-fatal
      }
    }
    setBusy(false);
    setProbe('Saved.');
    onServerChanged();
  };

  return (
    <div className={styles.screen} data-testid="mobile-settings">
      <header className={styles.topBar}>
        <button type="button" className={styles.iconButton} onClick={onBack} aria-label="Back">
          ‹
        </button>
        <div className={styles.topTitle}>Settings</div>
      </header>
      <div className={styles.scroll}>
        <div className={styles.form}>
          <div className={styles.groupTitle}>Server</div>
          <label className={styles.field}>
            <span className={styles.label}>Server URL</span>
            <input
              className={styles.input}
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="http://192.168.0.10:4040"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              inputMode="url"
            />
          </label>
          <label className={styles.field}>
            <span className={styles.label}>API key (leave blank to keep the current one)</span>
            <input className={styles.input} type="password" value={key} onChange={(e) => setKey(e.target.value)} />
          </label>
          {probe && (
            <div className={styles.hint} role="status">
              {probe}
            </div>
          )}
          <button type="button" className={styles.primary} onClick={() => void save()} disabled={busy}>
            {busy ? 'Checking…' : 'Save'}
          </button>

          <div className={styles.groupTitle}>Dictation</div>
          <div className={styles.hint}>
            {speech === null
              ? 'Checking for a recogniser…'
              : speech.kind === 'native'
                ? 'Using the phone’s speech recogniser.'
                : speech.kind === 'web'
                  ? 'Using the browser’s speech recogniser.'
                  : 'No speech recogniser on this device; the microphone button is hidden.'}
          </div>
          <label className={styles.field}>
            <span className={styles.label}>Language (BCP-47, blank for the device default)</span>
            <input
              className={styles.input}
              value={speechLanguage}
              onChange={(e) => onSpeechLanguage(e.target.value)}
              placeholder="en-US"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
            />
          </label>

          <div className={styles.groupTitle}>Layout</div>
          <button
            type="button"
            className={styles.secondary}
            onClick={() => {
              rememberSurface('desktop');
              window.location.reload();
            }}
          >
            Switch to the desktop layout
          </button>
        </div>
      </div>
    </div>
  );
};

export default MobileSettings;
