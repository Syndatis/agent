/**
 * The mobile shell: one screen at a time — the sessions list, a session,
 * the launcher, settings — over the same server API the desktop uses.
 * Detects the speech engine once and hands it to every composer.
 */
import React, { useCallback, useEffect, useState } from 'react';

import WorkspaceHub from '../components/WorkspaceHub';
import { readProjectLink, readSessionLink, updateProjectLink, updateSessionLink } from '../lib/session-links';
import { detectSpeechBackend, type SpeechBackend } from '../lib/speech';

import styles from './mobile.module.css';
import { MobileLauncher } from './MobileLauncher';
import { MobileSessions } from './MobileSessions';
import { MobileSessionView } from './MobileSessionView';
import { MobileSettings, SPEECH_LANGUAGE_KEY, readSpeechLanguage } from './MobileSettings';

type Screen = { name: 'sessions' } | { name: 'session'; id: string } | { name: 'workspace'; projectId: string } | { name: 'new' } | { name: 'settings' };

const REASONING_KEY = 'syndatis.mobile.showReasoning';

function readFlag(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return false;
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
  try {
    return localStorage.getItem('syndatis.serverUrl') ?? window.location.origin;
  } catch {
    return window.location.origin;
  }
}

export const MobileApp: React.FC<{ detectSpeech?: () => Promise<SpeechBackend> }> = ({
  detectSpeech = detectSpeechBackend,
}) => {
  const [screen, setScreen] = useState<Screen>(() => {
    const id = readSessionLink();
    const projectId = readProjectLink();
    return id ? { name: 'session', id } : projectId ? { name: 'workspace', projectId } : { name: 'sessions' };
  });
  useEffect(() => {
    if (screen.name === 'workspace') updateProjectLink(screen.projectId || null);
    else updateSessionLink(screen.name === 'session' ? screen.id : null);
  }, [screen]);
  const [speech, setSpeech] = useState<SpeechBackend | null>(null);
  const [speechLanguage, setSpeechLanguage] = useState(readSpeechLanguage);
  const [showReasoning, setShowReasoning] = useState(() => readFlag(REASONING_KEY));
  const [refreshToken, setRefreshToken] = useState(0);

  useEffect(() => {
    let alive = true;
    detectSpeech()
      .then((b) => {
        if (alive) setSpeech(b);
      })
      .catch(() => {
        if (alive) setSpeech(null);
      });
    return () => {
      alive = false;
    };
  }, [detectSpeech]);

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

  const goSessions = useCallback(() => {
    setRefreshToken((t) => t + 1);
    setScreen({ name: 'sessions' });
  }, []);

  // Android's back gesture pops history; keep the screen stack in it so
  // "back" leaves a session instead of closing the app.
  useEffect(() => {
    const onPop = () => {
      const id = readSessionLink();
      const projectId = readProjectLink();
      setScreen(id ? { name: 'session', id } : projectId ? { name: 'workspace', projectId } : { name: 'sessions' });
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);
  const push = useCallback((next: Screen) => {
    try {
      window.history.pushState(next, '');
    } catch {
      // history may be unavailable in some webviews; navigation still works
    }
    setScreen(next);
  }, []);

  const usableSpeech = speech && speech.kind !== 'none' ? speech : null;

  return (
    <div className={styles.shell} data-testid="mobile-shell">
      {screen.name === 'sessions' && (
        <MobileSessions
          onOpen={(id) => push({ name: 'session', id })}
          onNew={() => push({ name: 'new' })}
          onSettings={() => push({ name: 'settings' })}
          refreshToken={refreshToken}
        />
      )}
      {screen.name === 'session' && (
        <MobileSessionView
          sessionId={screen.id}
          speech={usableSpeech}
          speechLanguage={speechLanguage || undefined}
          showReasoning={showReasoning}
          onToggleReasoning={toggleReasoning}
          onBack={goSessions}
          onOpenProject={(projectId) => { push({ name: 'workspace', projectId }); }}
        />
      )}
      {screen.name === 'workspace' && <div className={styles.screen}>
        <header className={styles.topBar}><button type="button" className={styles.iconButton} onClick={goSessions} aria-label="Back to sessions">‹</button><div className={styles.topTitle}>Project dashboard</div></header>
        <WorkspaceHub projectId={screen.projectId}
          onNewChat={() => push({ name: 'new' })}
          onOpenSession={(id) => push({ name: 'session', id })} />
      </div>}
      {screen.name === 'new' && (
        <MobileLauncher onCreated={(id) => setScreen({ name: 'session', id })} onCancel={goSessions} />
      )}
      {screen.name === 'settings' && (
        <MobileSettings
          serverUrl={currentServerUrl()}
          speech={speech}
          speechLanguage={speechLanguage}
          onSpeechLanguage={changeLanguage}
          onBack={goSessions}
          onServerChanged={() => setRefreshToken((t) => t + 1)}
        />
      )}
    </div>
  );
};

export default MobileApp;
