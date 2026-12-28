/**
 * The mobile shell, for the phone's browser and the Android app alike: five
 * tabs — Now (what is running, what needs the user, the timeline), Projects,
 * Sessions, Ask (the dashboard's chat) and Settings — with a session, the
 * launcher, a project's page or one of the desktop's editors opened over
 * them. Each opened screen is a history entry: Android's back gesture and the
 * screens' own back buttons both return to what was open before (a project's
 * page after one of its sessions). Detects the speech engine and hands it to
 * every composer.
 */
import React, { useCallback, useEffect, useState } from 'react';

import { usePermissionApprovals } from '../components/PermissionApprovals';
import WorkspaceHub from '../components/WorkspaceHub';
import type { WorkspaceScope } from '../lib/api';
import { readSetting, writeSetting } from '../lib/local-setting';
import { knownServerUrl } from '../lib/server-address';
import { readDashboardLink, readProjectLink, readSessionLink, updateProjectLink, updateSessionLink } from '../lib/session-links';
import { detectSpeechBackend, type SpeechBackend } from '../lib/speech';
import { useCompletionNotifications } from '../lib/useCompletionNotifications';
import { useDashboard } from '../lib/useDashboard';
import { useDashboardChat } from '../lib/useDashboardChat';

import { AskIcon, BackIcon, FolderIcon, NowIcon, SessionsIcon, SettingsIcon } from './icons';
import styles from './mobile.module.css';
import { needYouCount } from './MobileApprovals';
import { MobileLauncher } from './MobileLauncher';
import { MobileManage, type ManageKind } from './MobileManage';
import { MobileNow } from './MobileNow';
import { MobileProject, MobileProjects } from './MobileProjects';
import { MobileSessions } from './MobileSessions';
import { MobileSessionView } from './MobileSessionView';
import { MobileSettings, SPEECH_LANGUAGE_KEY, WEB_DICTATION_KEY, readSpeechLanguage, readWebDictation } from './MobileSettings';
import now from './now.module.css';

type Tab = 'now' | 'projects' | 'sessions' | 'ask' | 'settings';
type Opened =
  | { name: 'session'; id: string }
  /** A project's page, its sessions by task; `taskId` shows that task's alone. */
  | { name: 'project'; projectId: string; taskId?: string }
  /** The desktop's overview of a project (status updates); '' for every project's. */
  | { name: 'workspace'; projectId: string }
  /** The launcher; `connectionId` is the connection a project page's ">" asked a new chat to start on. */
  | { name: 'new'; scope?: WorkspaceScope; connectionId?: string }
  | { name: 'manage'; what: ManageKind };

const OPENED_NAMES = new Set<string>(['session', 'project', 'workspace', 'new', 'manage']);

/** A history entry's state that this shell pushed, i.e. a screen it opened. */
function isOpened(state: unknown): state is Opened {
  return !!state && typeof state === 'object' && OPENED_NAMES.has(String((state as { name?: unknown }).name));
}

/** The entry of something laid over a screen (useBackClose). */
function isOverlay(state: unknown): boolean {
  return !!state && typeof state === 'object' && (state as { overlay?: unknown }).overlay === true;
}

const REASONING_KEY = 'syndatis.mobile.showReasoning';
function openedFromLinks(): Opened | null {
  const id = readSessionLink();
  const projectId = readProjectLink();
  return id ? { name: 'session', id } : projectId && !readDashboardLink() ? { name: 'project', projectId } : null;
}

const TABS: Array<{ id: Tab; label: string; icon: React.ReactNode }> = [
  { id: 'now', label: 'Now', icon: <NowIcon /> },
  { id: 'projects', label: 'Projects', icon: <FolderIcon /> },
  { id: 'sessions', label: 'Sessions', icon: <SessionsIcon /> },
  { id: 'ask', label: 'Ask', icon: <AskIcon /> },
  { id: 'settings', label: 'Settings', icon: <SettingsIcon /> },
];

export const MobileApp: React.FC<{ detectSpeech?: typeof detectSpeechBackend }> = ({
  detectSpeech = detectSpeechBackend,
}) => {
  const approvals = usePermissionApprovals();
  const [tab, setTab] = useState<Tab>('now');
  const [opened, setOpened] = useState<Opened | null>(openedFromLinks);
  useEffect(() => {
    if (opened?.name === 'project' || opened?.name === 'workspace') updateProjectLink(opened.projectId || null);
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
  const { chatId: askId, error: askError, restarting, restart, retry: retryAsk } = useDashboardChat(tab === 'ask');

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

  const selectTab = useCallback((next: Tab) => {
    setTab(next);
    if (next === 'sessions' || next === 'projects') setRefreshToken((t) => t + 1);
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

  const refreshTabs = dashboard.refresh;
  // Android's back gesture pops history; what was opened over the tabs is in
  // it, so "back" returns to the screen opened before (its entry's state), or
  // to the tabs, instead of leaving the app. An entry this shell did not push
  // (the page as loaded, a screen's own overlay) is read from its URL.
  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      const next = isOpened(event.state) ? event.state : openedFromLinks();
      setOpened(next);
      if (!next) {
        setRefreshToken((t) => t + 1);
        void refreshTabs();
      }
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [refreshTabs]);
  const open = useCallback((next: Opened) => {
    try {
      // What was laid over this screen (useBackClose) closes as it goes: its
      // entry becomes the new screen's, so back returns to this screen itself.
      if (isOverlay(window.history.state)) window.history.replaceState(next, '');
      else window.history.pushState(next, '');
    } catch {
      // history may be unavailable in some webviews; navigation still works
    }
    setOpened(next);
  }, []);
  /** Show another screen in place of this one (the launcher's new session): back skips it. */
  const replace = useCallback((next: Opened) => {
    try {
      if (isOpened(window.history.state)) window.history.replaceState(next, '');
    } catch {
      // as above
    }
    setOpened(next);
  }, []);
  // A screen's back button is the back gesture when the screen has an entry
  // of its own; a screen opened from a link has none and closes to the tabs.
  const close = useCallback(() => {
    if (isOpened(window.history.state) || isOverlay(window.history.state)) {
      try {
        window.history.back();
        return;
      } catch {
        // fall through
      }
    }
    setOpened(null);
    setRefreshToken((t) => t + 1);
    void refreshTabs();
  }, [refreshTabs]);
  const openProject = useCallback((projectId: string, taskId?: string) => open({ name: 'project', projectId, ...(taskId ? { taskId } : {}) }), [open]);

  const openSession = useCallback((id: string) => open({ name: 'session', id }), [open]);
  const usableSpeech = speechReady ? speech : null;
  // A pending approval waits on the user like a question; it has not finished.
  const needs = needYouCount(dashboard.data?.running ?? [], approvals.pending);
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
            onOpenProject={openProject}
            onOpenSession={openSession}
            onDeleted={close}
          />
        )}
        {opened.name === 'project' && (
          <MobileProject
            key={`${opened.projectId}/${opened.taskId ?? ''}`}
            projectId={opened.projectId}
            taskId={opened.taskId}
            live={dashboard.data}
            onBack={close}
            onOpenSession={openSession}
            onNew={(scope) => open({ name: 'new', scope })}
            onOverview={() => open({ name: 'workspace', projectId: opened.projectId })}
          />
        )}
        {opened.name === 'workspace' && (
          <div className={styles.screen}>
            <header className={styles.topBar}>
              <button type="button" className={styles.iconButton} onClick={close} aria-label="Back"><BackIcon /></button>
              <div className={styles.topTitle}>{opened.projectId ? 'Project' : 'Projects'}</div>
            </header>
            <WorkspaceHub projectId={opened.projectId || undefined} onNewChat={(scope, connection) => open({ name: 'new', scope, ...(connection ? { connectionId: connection.id } : {}) })} onOpenSession={openSession} />
          </div>
        )}
        {opened.name === 'new' && (
          <MobileLauncher initialScope={opened.scope} initialConnectionId={opened.connectionId} onCreated={(id) => replace({ name: 'session', id })} onCancel={close} />
        )}
        {opened.name === 'manage' && (
          <MobileManage
            what={opened.what}
            onClose={close}
            // A run just created takes the form's place; back from a session opened on the map or the jobs returns there.
            onOpenSession={opened.what === 'map' || opened.what === 'jobs' ? openSession : (id) => replace({ name: 'session', id })}
          />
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
          onOpenUpdates={() => open({ name: 'manage', what: 'updates' })}
          onOpenJobs={() => open({ name: 'manage', what: 'jobs' })}
          speech={usableSpeech}
          speechLanguage={speechLanguage || undefined}
        />
      )}
      {tab === 'projects' && (
        <MobileProjects
          live={dashboard.data}
          onOpenProject={openProject}
          onNew={() => open({ name: 'new' })}
          onOpenMap={() => open({ name: 'manage', what: 'map' })}
          refreshToken={refreshToken}
        />
      )}
      {tab === 'sessions' && (
        <MobileSessions
          onOpen={openSession}
          onNew={() => open({ name: 'new' })}
          onOpenProject={openProject}
          refreshToken={refreshToken}
        />
      )}
      {tab === 'ask' && (askId ? (
        <MobileSessionView
          key={askId}
          sessionId={askId}
          titleOverride="Ask"
          dashboardChat={{ restart, restarting, error: askError }}
          speech={usableSpeech}
          speechLanguage={speechLanguage || undefined}
          showReasoning={showReasoning}
          onToggleReasoning={toggleReasoning}
          onOpenSession={openSession}
        />
      ) : (
        <div className={styles.screen}>
          {askError ? (
            <div className={styles.banner} role="alert">
              <span>Could not open the chat. {askError}</span>
              <button type="button" className={styles.secondary} onClick={retryAsk}>Retry</button>
            </div>
          ) : <div className={styles.empty}>Starting the chat…</div>}
        </div>
      ))}
      {tab === 'settings' && (
        <MobileSettings
          serverUrl={knownServerUrl()}
          speech={speech}
          speechReady={speechReady}
          speechLanguage={speechLanguage}
          onSpeechLanguage={changeLanguage}
          webDictation={webDictation}
          onWebDictation={changeWebDictation}
          onSpeechPrepared={() => setSpeechEpoch((n) => n + 1)}
          // Everything on screen, streams included, belongs to the old server.
          onServerChanged={() => window.location.reload()}
          onManage={(what) => open({ name: 'manage', what })}
        />
      )}
      <nav className={now.tabbar} aria-label="Sections" style={{ gridTemplateColumns: `repeat(${TABS.length}, 1fr)` }}>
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
