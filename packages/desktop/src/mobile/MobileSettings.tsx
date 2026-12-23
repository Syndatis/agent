/**
 * The phone's settings: where the server is and the key it takes, and a
 * restart of it; dictation (always on the device: the app's own recogniser,
 * or — when the user opts in — the browser's on-device one); what the
 * desktop's editors manage (connections, personas, MCP servers, workflows,
 * disk space, self-improvement), each opened as a screen; and which shell to
 * show.
 */
import React, { useEffect, useState } from 'react';

import { useServerRestart } from '../components/ServerRestartButton';
import { checkServer, describeLoginFailure, login, setApiKey, setServerUrl } from '../lib/api';
import { errorText } from '../lib/error-text';
import { readSetting, writeSetting } from '../lib/local-setting';
import { hasWebRecognition, type SpeechAvailability, type SpeechBackend } from '../lib/speech';
import { isTauri, rememberSurface } from '../lib/surface';

import styles from './mobile.module.css';
import { MANAGE_ENTRIES, type ManageKind } from './MobileManage';
import now from './now.module.css';
import { TabTitle } from './TabTitle';

export const SPEECH_LANGUAGE_KEY = 'syndatis.mobile.speechLanguage';
export const WEB_DICTATION_KEY = 'syndatis.mobile.webDictation';

export function readSpeechLanguage(): string {
  return readSetting(SPEECH_LANGUAGE_KEY) ?? '';
}

/** Whether the user opted in to dictating in the browser (on the device only). */
export function readWebDictation(): boolean {
  return readSetting(WEB_DICTATION_KEY) === '1';
}


/** One sentence on how dictation works right now. */
export function describeSpeech(speech: SpeechBackend | null, availability: SpeechAvailability | null): { ok: boolean; text: string } {
  if (!speech || !availability) return { ok: false, text: 'Checking for a recogniser…' };
  if (speech.kind === 'none') return { ok: false, text: 'Dictation is off.' };
  if (availability.available) {
    if (availability.mode === 'offline') return { ok: true, text: 'Offline recognition: this phone has no on-device recogniser, so its own is told to stay offline.' };
    if (availability.mode === 'browser-local') return { ok: true, text: 'On-device recognition in this browser. Nothing you say leaves the device.' };
    return { ok: true, text: 'On-device recognition. Nothing you say leaves the phone.' };
  }
  if (availability.downloading) return { ok: false, text: 'The speech model is downloading…' };
  return { ok: false, text: availability.reason ?? 'No speech recogniser is available.' };
}

export const MobileSettings: React.FC<{
  serverUrl: string;
  speech: SpeechBackend | null;
  speechReady: boolean;
  speechLanguage: string;
  onSpeechLanguage: (lang: string) => void;
  webDictation: boolean;
  onWebDictation: (on: boolean) => void;
  /** A speech model was downloaded: look at the engine again. */
  onSpeechPrepared: () => void;
  onServerChanged: () => void;
  /** Open one of the desktop's editors as a screen. Without it, Settings lists none. */
  onManage?: (what: ManageKind) => void;
}> = ({ serverUrl, speech, speechReady, speechLanguage, onSpeechLanguage, webDictation, onWebDictation, onSpeechPrepared, onServerChanged, onManage }) => {
  const restart = useServerRestart();
  const [url, setUrl] = useState(serverUrl);
  const [key, setKey] = useState('');
  const [probe, setProbe] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [availability, setAvailability] = useState<SpeechAvailability | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [downloadNote, setDownloadNote] = useState('');

  useEffect(() => {
    let alive = true;
    setAvailability(null);
    speech?.availability().then((a) => { if (alive) setAvailability(a); }).catch(() => { if (alive) setAvailability({ available: false }); });
    return () => { alive = false; };
  }, [speech, speechReady]);

  const save = async () => {
    const trimmed = url.trim().replace(/\/+$/, '');
    if (!trimmed) {
      setProbe('Server URL is required.');
      return;
    }
    try {
      new URL(trimmed);
    } catch {
      setProbe('Enter a full URL, e.g. http://192.0.2.10:4040');
      return;
    }
    setBusy(true);
    setProbe(null);
    // Through Rust on the phone, like every other request: the webview may
    // refuse a LAN address the app itself reaches.
    const reachable = await checkServer(trimmed);
    if (!reachable.ok) {
      setProbe(reachable.reason);
      setBusy(false);
      return;
    }
    setServerUrl(trimmed);
    const typed = key.trim();
    if (typed) {
      try {
        await login(typed);
      } catch (err) {
        // Keep what worked: the previous address and key.
        if (serverUrl) setServerUrl(serverUrl);
        const stored = readSetting('syndatis.apiKey');
        if (stored) setApiKey(stored);
        setProbe(describeLoginFailure(err, trimmed));
        setBusy(false);
        return;
      }
      writeSetting('syndatis.apiKey', typed);
    }
    setBusy(false);
    setProbe('Saved.');
    onServerChanged();
  };

  const download = async () => {
    if (!speech?.prepare) return;
    setDownloading(true);
    setDownloadNote('');
    try {
      const ok = await speech.prepare(speechLanguage || undefined);
      setDownloadNote(ok ? 'Downloaded.' : 'The browser did not download it.');
      onSpeechPrepared();
    } catch (err) {
      setDownloadNote(errorText(err));
    } finally {
      setDownloading(false);
    }
  };

  const status = describeSpeech(speech, availability);
  const app = isTauri();

  return (
    <div className={now.app} data-testid="mobile-settings">
      <header className={now.bar}><TabTitle>Settings</TabTitle></header>
      <div className={now.body}>
        <div className={now.settings}>
          <section className={now.panel}>
            <h2>Server</h2>
            <label className={styles.field}>
              <span className={styles.label}>Server URL</span>
              <input
                className={styles.input}
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="http://192.0.2.10:4040"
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
            {probe && <div className={styles.hint} role="status">{probe}</div>}
            <button type="button" className={styles.primary} onClick={() => void save()} disabled={busy}>
              {busy ? 'Checking…' : 'Save'}
            </button>
            <button type="button" className={styles.secondary} onClick={() => void restart.restart()} disabled={restart.busy} data-testid="m-restart-server">
              {restart.busy ? 'Restarting the server…' : 'Restart the server'}
            </button>
            {restart.error && <div className={styles.hint} role="alert">{restart.error}</div>}
          </section>

          {onManage && (
            <section className={now.panel} data-testid="m-manage">
              <h2>Manage</h2>
              {MANAGE_ENTRIES.map((entry) => (
                <button key={entry.id} type="button" className={now.manageRow} onClick={() => onManage(entry.id)}>
                  <span className={now.manageLabel}>{entry.label}</span>
                  <span className={now.manageNote}>{entry.note}</span>
                </button>
              ))}
            </section>
          )}

          <section className={now.panel}>
            <h2>Dictation</h2>
            {!app && hasWebRecognition() && (
              <label className={now.switch}>
                <input type="checkbox" checked={webDictation} onChange={(e) => onWebDictation(e.target.checked)} aria-label="Dictate in this browser" />
                <span>Dictate in this browser</span>
              </label>
            )}
            {!app && !webDictation && (
              <p className={now.panelNote}>
                Off unless you switch it on. Recognition then stays on this device; a browser that can only recognise
                speech on its vendor&apos;s servers is not used.
              </p>
            )}
            {(app || webDictation) && (
              <div className={now.speechMode} data-ok={status.ok} role="status">{status.ok ? '✓' : 'ⓘ'} {status.text}</div>
            )}
            {availability?.downloadable && speech?.prepare && (
              <button type="button" className={styles.primary} onClick={() => void download()} disabled={downloading}>
                {downloading ? 'Downloading…' : `Download the speech model${speechLanguage ? ` for ${speechLanguage}` : ''}`}
              </button>
            )}
            {downloadNote && <div className={styles.hint} role="status">{downloadNote}</div>}
            <label className={styles.field}>
              <span className={styles.label}>Language (BCP-47, blank for the device&apos;s)</span>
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
          </section>

          <section className={now.panel}>
            <h2>Layout</h2>
            <p className={now.panelNote}>The desktop layout shows everything at once; it wants a wide screen.</p>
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
          </section>
        </div>
      </div>
    </div>
  );
};

export default MobileSettings;
