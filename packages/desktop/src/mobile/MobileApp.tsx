/**
 * The mobile shell, for the phone's browser and the Android app alike: four
 * tabs — Now (what is running, what needs the user, the timeline), Sessions,
 * Ask (the dashboard's chat) and Settings — with a session, the launcher, a
 * project's page (or every project's) or one of the desktop's editors opened
 * over them. Android's back gesture closes what was opened. Detects the
 * speech engine and hands it to every composer.
 */
import React, { useCallback, useEffect, useState } from 'react';

import WorkspaceHub from '../components/WorkspaceHub';
import { getDashboardChat, type WorkspaceScope } from '../lib/api';
import { errorText } from '../lib/error-text';
import { readDashboardLink, readProjectLink, readSessionLink, updateProjectLink, updateSessionLink } from '../lib/session-links';
import { detectSpeechBackend, type SpeechBackend } from '../lib/speech';
import { useCompletionNotifications } from '../lib/useCompletionNotifications';
import { useDashboard } from '../lib/useDashboard';

import { AskIcon, BackIcon, NowIcon, SessionsIcon, SettingsIcon } from './icons';
import styles from './mobile.module.css';
import { MobileLauncher } from './MobileLauncher';
import { MobileManage, type ManageKind } from './MobileManage';
import { MobileNow } from './MobileNow';
import { MobileSessions } from './MobileSessions';
import { MobileSessionView } from './MobileSessionView';
import { MobileSettings, SPEECH_LANGUAGE_KEY, WEB_DICTATION_KEY, readSpeechLanguage, readWebDictation } from './MobileSettings';
import now from './now.module.css';

type Tab = 'now' | 'sessions' | 'ask' | 'settings';
type Opened =
  | { name: 'session'; id: string }
  /** A project's overview; '' for every project's. */
  | { name: 'workspace'; projectId: string }
  | { name: 'new'; scope?: WorkspaceScope }
  | { name: 'manage'; what: ManageKind };

const REASONING_KEY = 'syndatis.mobile.showReasoning';
const TAB_KEY = 'syndatis.mobile.tab';

function readSetting(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function writeSetting(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // remembered only when storage allows
  }
}

function currentServerUrl(): string {
  return readSetting('syndatis.serverUrl') ?? window.location.origin;
}

function openedFromLinks(): Opened | null {
  const id = readSessionLink();
  const projectId = readProjectLink();
  return id ? { name: 'session', id } : projectId && !readDashboardLink() ? { name: 'workspace', projectId } : null;
}

const TABS: Array<{ id: Tab; label: string; icon: React.ReactNode }> = [
  { id: 'now', label: 'Now', icon: <NowIcon /> },
  { id: 'sessions', label: 'Sessions', icon: <SessionsIcon /> },
  { id: 'ask', label: 'Ask', icon: <AskIcon /> },
  { id: 'settings', label: 'Settings', icon: <SettingsIcon /> },
];

export const MobileApp: React.FC<{ detectSpeech?: typeof detectSpeechBackend }> = ({
  detectSpeech = detectSpeechBackend,
}) => {
  const [tab, setTab] = useState<Tab>('now');
  const [opened, setOpened] = useState<Opened | null>(openedFromLinks);
  useEffect(() => {
    if (opened?.name === 'workspace') updateProjectLink(opened.projectId || null);
    else updateSessionLink(opened?.name === 'session' ? opened.id : null);
  }, [opened]);

  const dashboard = useDashboard();
  // Sessions that finished unread; the one open is read as it finishes.
  const completions = useCompletionNotifications({ openId: opened?.name === 'session' ? opened.id : undefined, skipHidden: true });
  const [speech, setSpeech] = useState<SpeechBackend | null>(null);
  const [speechReady, setSpeechReady] = useState(false);
  const [speechLanguage, setSpeechLanguage] = useState(readSpeechLanguage);
  const [webDictation, setWebDictation] = useState(readWebDictation);
  /** Bumped to look at the engine again (a speech model finished downloading). */
  const [speechEpoch, setSpeechEpoch] = useState(0);
  const [showReasoning, setShowReasoning] = useState(() => readSetting(REASONING_KEY) === '1');
  const [refreshToken, setRefreshToken] = useState(0);
  const [askId, setAskId] = useState<string>();
  const [askError, setAskError] = useState('');

  // The engine, again whenever the opt-in or the language changes; the
  // microphone shows only once it can listen now (a model still to download
  // is set up in Settings).
  useEffect(() => {
    let alive = true;
    setSpeechReady(false);
    detectSpeech({ webOptIn: webDictation, language: speechLanguage || undefined })
      .then(async (b) => {
        const ok = b.kind !== 'none' && (await b.availability()).available;
        if (alive) { setSpeech(b); setSpeechReady(ok); }
      })
      .catch(() => {
        if (alive) { setSpeech(null); setSpeechReady(false); }
      });
    return () => {
      alive = false;
    };
  }, [detectSpeech, webDictation, speechLanguage, speechEpoch]);

  useEffect(() => {
    if (tab !== 'ask' || askId) return;
    setAskError('');
    getDashboardChat().then(setAskId).catch((err: unknown) => setAskError(errorText(err)));
  }, [tab, askId]);

  const selectTab = useCallback((next: Tab) => {
    setTab(next);
    writeSetting(TAB_KEY, next);
    if (next === 'sessions') setRefreshToken((t) => t + 1);
  }, []);

  const toggleReasoning = useCallback(() => {
    setShowReasoning((v) => {
      writeSetting(REASONING_KEY, v ? '0' : '1');
      return !v;
    });
  }, []);

  const changeLanguage = useCallback((lang: string) => {
    setSpeechLanguage(lang);
    writeSetting(SPEECH_LANGUAGE_KEY, lang);
  }, []);

  const changeWebDictation = useCallback((on: boolean) => {
    setWebDictation(on);
    writeSetting(WEB_DICTATION_KEY, on ? '1' : '0');
  }, []);

  // Android's back gesture pops history; what was opened over the tabs is in
  // it, so "back" closes it instead of leaving the app.
  useEffect(() => {
    const onPop = () => setOpened(openedFromLinks());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const open = useCallback((next: Opened) => {
    try {
      window.history.pushState(next, '');
    } catch {
      // history may be unavailable in some webviews; navigation still works
    }
    setOpened(next);
  }, []);
  const close = useCallback(() => {
    setOpened(null);
    setRefreshToken((t) => t + 1);
    void dashboard.refresh();
  }, [dashboard]);

  const openSession = useCallback((id: string) => open({ name: 'session', id }), [open]);
  const usableSpeech = speechReady ? speech : null;
  const needs = (dashboard.data?.running ?? []).filter((t) => t.state === 'needs-input').length;
  const finished = completions.rows.length;

  if (opened) {
    return (
      <div className={styles.shell} data-testid="mobile-shell">
        {opened.name === 'session' && (
          <MobileSessionView
            sessionId={opened.id}
            speech={usableSpeech}
            speechLanguage={speechLanguage || undefined}
            showReasoning={showReasoning}
            onToggleReasoning={toggleReasoning}
            onBack={close}
            onOpenProject={(projectId) => open({ name: 'workspace', projectId })}
            onDeleted={close}
          />
        )}
        {opened.name === 'workspace' && (
          <div className={styles.screen}>
            <header className={styles.topBar}>
              <button type="button" className={styles.iconButton} onClick={close} aria-label="Back"><BackIcon /></button>
              <div className={styles.topTitle}>{opened.projectId ? 'Project' : 'Projects'}</div>
            </header>
            <WorkspaceHub projectId={opened.projectId || undefined} onNewChat={(scope) => open({ name: 'new', scope })} onOpenSession={openSession} />
          </div>
        )}
        {opened.name === 'new' && (
          <MobileLauncher initialScope={opened.scope} onCreated={(id) => setOpened({ name: 'session', id })} onCancel={close} />
        )}
        {opened.name === 'manage' && (
          <MobileManage what={opened.what} onClose={close} onOpenSession={(id) => setOpened({ name: 'session', id })} />
        )}
      </div>
    );
  }

  return (
    <div className={styles.shell} data-testid="mobile-shell">
      {tab === 'now' && (
        <MobileNow
          dashboard={dashboard}
          completions={completions}
          onOpenSession={openSession}
          onNew={() => open({ name: 'new' })}
          onOpenDisk={() => open({ name: 'manage', what: 'disk' })}
          speech={usableSpeech}
          speechLanguage={speechLanguage || undefined}
        />
      )}
      {tab === 'sessions' && (
        <MobileSessions
          onOpen={openSession}
          onNew={() => open({ name: 'new' })}
          onOpenProject={(projectId) => open({ name: 'workspace', projectId })}
          refreshToken={refreshToken}
        />
      )}
      {tab === 'ask' && (askId ? (
        <MobileSessionView
          key={askId}
          sessionId={askId}
          titleOverride="Ask"
          speech={usableSpeech}
          speechLanguage={speechLanguage || undefined}
          showReasoning={showReasoning}
          onToggleReasoning={toggleReasoning}
        />
      ) : (
        <div className={styles.screen}><div className={styles.empty}>{askError ? `The chat could not start: ${askError}` : 'Starting the chat…'}</div></div>
      ))}
      {tab === 'settings' && (
        <MobileSettings
          serverUrl={currentServerUrl()}
          speech={speech}
          speechReady={speechReady}
          speechLanguage={speechLanguage}
          onSpeechLanguage={changeLanguage}
          webDictation={webDictation}
          onWebDictation={changeWebDictation}
          onSpeechPrepared={() => setSpeechEpoch((n) => n + 1)}
          onServerChanged={() => { setRefreshToken((t) => t + 1); void dashboard.refresh(); }}
          onManage={(what) => open({ name: 'manage', what })}
        />
      )}
      <nav className={now.tabbar} aria-label="Sections">
        {TABS.map((t) => (
          <button key={t.id} type="button" className={now.tab} aria-current={tab === t.id ? 'page' : undefined} onClick={() => selectTab(t.id)}>
            <span className={now.tabIcon}>{t.icon}</span>
            {t.label}
            {t.id === 'now' && needs > 0 && <span className={now.badge} aria-label={`${needs} need you`}>{needs}</span>}
            {t.id === 'now' && needs === 0 && finished > 0 && (
              <span className={now.badge} data-kind={completions.rows.some((r) => r.error) ? 'error' : 'finished'} aria-label={`${finished} finished`}>{finished}</span>
            )}
          </button>
        ))}
      </nav>
    </div>
  );
};

export default MobileApp;
