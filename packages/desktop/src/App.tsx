import { isAgentProvider } from '@syndatis-agent/core/types/connection';
import React, { useCallback, useEffect, useState, lazy, Suspense } from 'react';

import './App.css';
import AgentSessionLauncher, { type LauncherMode } from './components/AgentSessionLauncher';
import AgentSessionView from './components/AgentSessionView';
import ApiKeyManager from './components/ApiKeyManager';
import FirstRunSetup from './components/FirstRunSetup';
import ModalBackdrop from './components/ModalBackdrop';
import { PermissionApprovalsProvider } from './components/PermissionApprovals';
import SelfImprovementForm from './components/SelfImprovementForm';
import Sidebar from './components/Sidebar';
import WorkspaceHub from './components/WorkspaceHub';
import { useDiscardGuard } from './hooks/useDiscardGuard';
import {
  createAgentSession,
  ensureLoggedIn,
  getDefaultConnectionId,
  getLastLoginError,
  getProjectRoot,
  hasStoredServerUrl,
  isTauriDesktop,
  listProjects,
  probeServer,
  type ConnectionConfig,
  type WorkspaceScope,
} from './lib/api';
import { loadAppearance, startAppearance } from './lib/appearance';
import { initialViewFromLinks, readProjectLink, readSessionLink, updateDashboardLink, updateProjectLink, updateSessionLink } from './lib/session-links';
import { isTauriMobile, resolveSurface } from './lib/surface';
import MobileApp from './mobile/MobileApp';

const PermissionSettings = lazy(() => import('./components/PermissionSettings'));
const ConnectionEditor = lazy(() => import('./components/ConnectionEditor'));
const MCPServerEditor = lazy(() => import('./components/MCPServerEditor'));
const PersonaEditorWrapper = lazy(() => import('./components/PersonaEditorWrapper'));
const ResearchMap = lazy(() => import('./components/ResearchMap'));
const TaskDashboard = lazy(() => import('./components/TaskDashboard'));
const WorkflowEditor = lazy(() => import('./components/WorkflowEditor'));

// ViewMode: which root view the main panel is showing. 'session' is the
// unified AgentSessionView; 'launcher' is the creation wizard; 'workspace'
// is a project's overview (or all projects'); 'dashboard' is every task's;
// 'map' is the research map.
type ViewMode = 'launcher' | 'session' | 'workspace' | 'dashboard' | 'map';

// FirstRunState describes whether the webapp still needs the user to
// provide a server URL. 'checking' is the brief async probe window;
// 'needed' shows FirstRunSetup; 'ready' unlocks the main shell. In
// the Tauri **desktop** shell the state skips straight to 'ready' on
// mount because the sidecar is always reachable. In the Tauri Android
// shell (no sidecar) the normal probe/FirstRunSetup path runs.
type FirstRunState = 'checking' | 'needed' | 'ready';

export function App() {
  // Decided once per load: the phone shell or the desktop one.
  const [surface] = useState(() => {
    const resolved = resolveSurface();
    startAppearance(resolved);
    return resolved;
  });
  const [firstRun, setFirstRun] = useState<FirstRunState>(() => {
    if (isTauriDesktop() || hasStoredServerUrl()) return 'ready';
    // The phone has no same-origin server to probe: the shell answers every
    // path with the app's own page, so the probe "succeeded", the sign-in
    // then failed for want of a key, and a fresh install opened on that error.
    if (isTauriMobile()) return 'needed';
    return 'checking';
  });
  // Auth handshake gate. The Tauri desktop shell skips FirstRunSetup
  // (no human URL/key needed — it owns the sidecar), but the server
  // still requires POST /api/sessions before any other call. We block
  // the main shell until that round-trip completes so the first
  // request out of every component is already authenticated.
  const [authReady, setAuthReady] = useState(false);
  const [initialSessionId] = useState(readSessionLink);
  const [viewMode, setViewMode] = useState<ViewMode>(() => initialViewFromLinks(initialSessionId));
  const [workspaceProjectId, setWorkspaceProjectId] = useState(() => readProjectLink() ?? '');
  const [launcherMode, setLauncherMode] = useState<LauncherMode>('chat');
  // When set, the launcher opens pre-filed under this scope (a project/task
  // "chat" button). Cleared for the generic New Chat, which restores the
  // launcher's remembered scope instead.
  const [launcherScope, setLauncherScope] = useState<WorkspaceScope | undefined>(undefined);
  // The connection a scoped chat asked for (the ">" next to New chat), which
  // the launcher starts on when the chat could not be created outright.
  const [launcherConnectionId, setLauncherConnectionId] = useState<string | undefined>(undefined);
  // Bumped by every request to open the launcher, which remounts it: "New
  // chat" while it shows the Workflow tab opens a fresh launcher on Chat.
  const [launcherOpenings, setLauncherOpenings] = useState(0);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(initialSessionId);
  useEffect(() => {
    if (surface !== 'desktop') return;
    if (viewMode === 'workspace') updateProjectLink(workspaceProjectId || null);
    else if (viewMode === 'dashboard' || viewMode === 'map') updateDashboardLink(viewMode);
    else updateSessionLink(viewMode === 'session' ? activeSessionId : null);
  }, [surface, viewMode, activeSessionId, workspaceProjectId]);
  const [showWorkflowEditor, setShowWorkflowEditor] = useState(false);
  const [showSelfImprovement, setShowSelfImprovement] = useState(false);
  const [showConnectionEditor, setShowConnectionEditor] = useState(false);
  const [showPersonaEditor, setShowPersonaEditor] = useState(false);
  const [showMcpEditor, setShowMcpEditor] = useState(false);
  const [showPermissions, setShowPermissions] = useState(false);
  const [showApiKeyManager, setShowApiKeyManager] = useState(false);
  const [chatListVersion, setChatListVersion] = useState(0);
  // Bumped when the Connection Editor closes so the (persistently mounted)
  // launcher re-loads its connection list instead of showing a stale one.
  const [connectionsVersion, setConnectionsVersion] = useState(0);

  // Probe same-origin on first render when we don't already know where
  // the server lives. If the probe succeeds, we skip FirstRunSetup —
  // most common path when Express is serving this bundle itself.
  useEffect(() => {
    if (firstRun !== 'checking') return;
    let cancelled = false;
    (async () => {
      const ok = await probeServer();
      if (cancelled) return;
      setFirstRun(ok ? 'ready' : 'needed');
    })();
    return () => {
      cancelled = true;
    };
  }, [firstRun]);

  // Once the URL is settled, run the auth handshake. On Tauri desktop
  // this picks up the per-launch sidecar token; on webapp it picks up
  // the key the user typed into FirstRunSetup. Either way, paint the
  // main shell only after the cookie is set.
  useEffect(() => {
    if (firstRun !== 'ready') return;
    let cancelled = false;
    (async () => {
      const ok = await ensureLoggedIn();
      if (cancelled) return;
      if (ok) {
        setAuthReady(true);
      } else {
        // No usable credential (no sidecar token, no stored key, no dev
        // env token). The same-origin probe hit a *public* route so it
        // can't tell an authed server from an anonymous one — falling
        // through here would paint a shell that 401s on every protected
        // call. Route to FirstRunSetup so the user supplies a key.
        setFirstRun('needed');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [firstRun]);

  // The title and colors belong to the instance: another window may have changed them.
  useEffect(() => {
    if (!authReady) return undefined;
    void loadAppearance();
    const onVisible = () => { if (document.visibilityState === 'visible') void loadAppearance(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [authReady]);

  const handleOpenSession = useCallback((sessionId: string) => {
    setActiveSessionId(sessionId);
    setViewMode('session');
  }, []);

  const handleOpenProject = useCallback((projectId: string) => {
    setWorkspaceProjectId(projectId);
    setViewMode('workspace');
  }, []);

  // Open the workspace overview, optionally focusing a project. `''` means
  // "All projects"; `undefined` keeps whatever project is already selected.
  const handleOpenOverview = useCallback((projectId?: string) => {
    if (projectId !== undefined) setWorkspaceProjectId(projectId);
    setViewMode('workspace');
  }, []);

  const handleSessionClosed = useCallback(
    (sessionId: string) => {
      if (activeSessionId === sessionId) {
        setActiveSessionId(null);
        setViewMode('launcher');
      }
      // Force the sidebar to refresh its recent-chats list.
      setChatListVersion((v) => v + 1);
    },
    [activeSessionId],
  );

  const openLauncher = useCallback((mode: LauncherMode) => {
    setLauncherScope(undefined);
    setLauncherConnectionId(undefined);
    setLauncherMode(mode);
    setLauncherOpenings((n) => n + 1);
    setActiveSessionId(null);
    setViewMode('launcher');
  }, []);

  // Fallback for the quick-chat buttons: open the launcher in chat mode
  // already filed under the requested scope, so the user can pick a
  // connection/directory when we can't create one with defaults. A connection
  // the user picked stays picked.
  const openScopedChat = useCallback((scope: WorkspaceScope, connectionId?: string) => {
    setLauncherScope(scope);
    setLauncherConnectionId(connectionId);
    setLauncherMode('chat');
    setLauncherOpenings((n) => n + 1);
    setActiveSessionId(null);
    setViewMode('launcher');
  }, []);

  // Quick "chat about this" from a project/task/general button: create a chat
  // straight away with sensible defaults (the connection the user starred as
  // default, the default project directory, knowledge + filesystem + code-nav
  // tools, and subagent/orchestrator spawning), filed under the requested
  // scope, and open it. A connection given alongside (the ">" next to New
  // chat) is used instead of the starred one. If no connection is available
  // or there is no default directory, fall back to the launcher so the user
  // can choose.
  const startScopedChat = useCallback(
    async (scope: WorkspaceScope, connection?: ConnectionConfig) => {
      try {
        const [starredConnectionId, globalRoot, projects] = await Promise.all([
          connection ? Promise.resolve(null) : getDefaultConnectionId().catch(() => null),
          getProjectRoot().catch(() => null),
          listProjects(true).catch(() => []),
        ]);
        const connectionId = connection?.id ?? starredConnectionId;
        // A chat on a CLI connection runs that CLI, which brings its own tools.
        const agent = connection && isAgentProvider(connection.provider) ? connection : undefined;
        // A project tied to a repository opens its chats there; a CLI connection's own directory comes next, as the launcher orders them; then the global PROJECT_ROOT.
        const projectDir = projects.find((p) => p.id === scope.projectId)?.defaultDirectory;
        const root = projectDir || agent?.metadata?.directory || globalRoot;
        if (!connectionId || !root) {
          openScopedChat(scope, connection?.id);
          return;
        }
        const sessionId = await createAgentSession({
          type: 'chat',
          connectionId,
          projectDirectory: root,
          projectId: scope.projectId,
          taskId: scope.taskId,
          // A CLI chat brings its own tools.
          ...(agent ? {} : {
            // The project's main chat: the server gives it the full tool set
            // and its prompt (services/main-chat.ts), and any persona to
            // delegate to.
            allowAllSubagents: true,
          }),
        });
        setChatListVersion((v) => v + 1);
        handleOpenSession(sessionId);
      } catch {
        // Creation failed (e.g. server rejected the defaults) — let the user
        // adjust and retry in the launcher rather than dropping the click.
        openScopedChat(scope, connection?.id);
      }
    },
    [openScopedChat, handleOpenSession],
  );

  // A registry editor with unsaved edits in its form asks before the
  // backdrop, Escape or its × throws them away.
  const connectionGuard = useDiscardGuard('Close the connection editor and discard your unsaved changes?');
  const personaGuard = useDiscardGuard('Close the persona editor and discard your unsaved changes?');
  const mcpGuard = useDiscardGuard('Close the MCP server editor and discard your unsaved changes?');
  const { confirmDiscard: mayCloseConnections } = connectionGuard;
  const { confirmDiscard: mayClosePersonas } = personaGuard;
  const { confirmDiscard: mayCloseMcp } = mcpGuard;

  // Closing the Connection Editor may have added/edited/removed connections;
  // bump the version so the launcher (mounted behind the modal) re-fetches.
  const closeConnectionEditor = useCallback(() => {
    if (!mayCloseConnections()) return;
    setShowConnectionEditor(false);
    setConnectionsVersion((v) => v + 1);
  }, [mayCloseConnections]);
  const closePersonaEditor = useCallback(() => {
    if (mayClosePersonas()) setShowPersonaEditor(false);
  }, [mayClosePersonas]);
  const closeMcpEditor = useCallback(() => {
    if (mayCloseMcp()) setShowMcpEditor(false);
  }, [mayCloseMcp]);

  // Before the main shell paints, settle the server-URL question. In
  // Tauri this resolves synchronously to 'ready' so nothing below runs.
  if (firstRun === 'checking') {
    return <div className="App" />;
  }
  if (firstRun === 'needed') {
    // Prefer the address the user already gave: after a failed sign-in the
    // screen must come back with it, not with the webview's own origin
    // (`http://tauri.localhost` on Android, which is nowhere).
    const stored = hasStoredServerUrl() ? localStorage.getItem('syndatis.serverUrl') : null;
    const defaultUrl =
      stored ??
      (typeof window !== 'undefined' && !isTauriMobile()
        ? `${window.location.protocol}//${window.location.host}`
        : '');
    return (
      <FirstRunSetup
        defaultUrl={defaultUrl}
        error={getLastLoginError() ?? undefined}
        savedServers={surface === 'mobile'}
        onComplete={() => setFirstRun('ready')}
      />
    );
  }
  if (!authReady) {
    return <div className="App" />;
  }
  if (surface === 'mobile') {
    return <PermissionApprovalsProvider><MobileApp /></PermissionApprovalsProvider>;
  }

  return (
    <PermissionApprovalsProvider><div className="App">
      <div className="ContentContainer">
        <div className="SidebarContainer">
          <Sidebar
            onOpenOverview={handleOpenOverview}
            onOpenDashboard={() => setViewMode('dashboard')}
            onOpenMap={() => setViewMode('map')}
            onSelfImprovement={() => setShowSelfImprovement(true)}
            openSessionId={viewMode === 'session' ? activeSessionId ?? undefined : undefined}
            onScopedChat={(scope) => void startScopedChat(scope)}
            activeProjectId={viewMode === 'workspace' ? workspaceProjectId : undefined}
            onNewChat={() => openLauncher('chat')}
            onLoadChat={handleOpenSession}
            onOpenWorkflowEditor={() => setShowWorkflowEditor(true)}
            onOpenConnectionEditor={() => setShowConnectionEditor(true)}
            onOpenPersonaEditor={() => setShowPersonaEditor(true)}
            onOpenMcpEditor={() => setShowMcpEditor(true)}
            onOpenApiKeyManager={() => setShowApiKeyManager(true)}
            onOpenPermissions={() => setShowPermissions(true)}
            onOpenWorkflowRunner={() => openLauncher('workflow')}
            chatListVersion={chatListVersion}
          />
        </div>
        <div className="MainContentContainer">
          <Suspense fallback={<div role="status">Loading view…</div>}>
          {viewMode === 'dashboard' && <TaskDashboard onOpenSession={handleOpenSession} onOpenProject={handleOpenProject} onSelfImprovement={() => setShowSelfImprovement(true)} />}
          {viewMode === 'map' && <ResearchMap onOpenSession={(id) => { setChatListVersion((version) => version + 1); handleOpenSession(id); }} />}
          {showSelfImprovement && <SelfImprovementForm onClose={() => setShowSelfImprovement(false)} onCreated={(id) => {
            setShowSelfImprovement(false); setChatListVersion((version) => version + 1); handleOpenSession(id);
          }} />}
          {viewMode === 'workspace' && <WorkspaceHub onOpenSession={handleOpenSession} projectId={workspaceProjectId} onNewChat={(scope, connection) => void startScopedChat(scope, connection)} onScopesChanged={() => setChatListVersion((v) => v + 1)} />}
          {viewMode === 'launcher' && (
            <AgentSessionLauncher
              key={launcherOpenings}
              initialMode={launcherMode}
              initialScope={launcherScope}
              initialConnectionId={launcherConnectionId}
              connectionsVersion={connectionsVersion}
              onCreated={(sid) => {
                setChatListVersion((v) => v + 1);
                handleOpenSession(sid);
              }}
            />
          )}
          {viewMode === 'session' && activeSessionId && (
            <AgentSessionView
              key={activeSessionId}
              sessionId={activeSessionId}
              onOpenSession={handleOpenSession}
              onOpenProject={handleOpenProject}
              onClosed={handleSessionClosed}
            />
          )}

          {/* The editor draws its own backdrop, so every way out ends its server session. */}
          {showWorkflowEditor && <WorkflowEditor onClose={() => setShowWorkflowEditor(false)} />}

          {showConnectionEditor && (
            <ModalBackdrop onDismiss={closeConnectionEditor}>
              <div className="connection-editor-modal">
                <ConnectionEditor
                  onClose={closeConnectionEditor}
                  initialMode="list"
                  onDirtyChange={connectionGuard.setDirty}
                />
                <button
                  className="editor-close-button"
                  onClick={closeConnectionEditor}
                  title="Close"
                  aria-label="Close"
                >
                  ×
                </button>
              </div>
            </ModalBackdrop>
          )}

          {showPersonaEditor && (
            <ModalBackdrop onDismiss={closePersonaEditor}>
              <div className="persona-editor-modal">
                <PersonaEditorWrapper onClose={closePersonaEditor} onDirtyChange={personaGuard.setDirty} />
                <button
                  className="editor-close-button"
                  onClick={closePersonaEditor}
                  title="Close"
                  aria-label="Close"
                >
                  ×
                </button>
              </div>
            </ModalBackdrop>
          )}

          {showMcpEditor && (
            <ModalBackdrop onDismiss={closeMcpEditor}>
              <div className="mcp-editor-modal">
                <MCPServerEditor onClose={closeMcpEditor} initialMode="list" onDirtyChange={mcpGuard.setDirty} />
                <button
                  className="editor-close-button"
                  onClick={closeMcpEditor}
                  title="Close"
                  aria-label="Close"
                >
                  ×
                </button>
              </div>
            </ModalBackdrop>
          )}

          {showPermissions && <ModalBackdrop onDismiss={() => setShowPermissions(false)}>
            <div className="connection-editor-modal" role="dialog" aria-label="Permission settings">
              <PermissionSettings onClose={() => setShowPermissions(false)} />
              <button className="editor-close-button" onClick={() => setShowPermissions(false)} title="Close" aria-label="Close">
                ×
              </button>
            </div>
          </ModalBackdrop>}
          {showApiKeyManager && (
            <ModalBackdrop onDismiss={() => setShowApiKeyManager(false)}>
              <div className="connection-editor-modal api-key-modal">
                <ApiKeyManager />
                <button
                  className="editor-close-button"
                  onClick={() => setShowApiKeyManager(false)}
                  title="Close"
                  aria-label="Close"
                >
                  ×
                </button>
              </div>
            </ModalBackdrop>
          )}
          </Suspense>
        </div>
      </div>
    </div></PermissionApprovalsProvider>
  );
}
