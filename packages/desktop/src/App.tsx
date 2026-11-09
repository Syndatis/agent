
import type { PersonaConfig } from '@syndatis-agent/core/services/PersonaService';
import type { ConnectionConfig } from '@syndatis-agent/core/types';
import React, { useCallback, useEffect, useState, lazy, Suspense } from 'react';

import './App.css';
import AgentSessionLauncher, { type LauncherMode } from './components/AgentSessionLauncher';
import AgentSessionView from './components/AgentSessionView';
import ApiKeyManager from './components/ApiKeyManager';
import FirstRunSetup from './components/FirstRunSetup';
import SelfImprovementForm from './components/SelfImprovementForm';
import Sidebar from './components/Sidebar';
import WorkspaceHub from './components/WorkspaceHub';
import {
  createAgentSession,
  deletePersona,
  duplicatePersona,
  ensureLoggedIn,
  getConnections,
  getDefaultConnectionId,
  getLastLoginError,
  getPersonas,
  getProjectRoot,
  hasStoredServerUrl,
  isTauriDesktop,
  listProjects,
  probeServer,
  savePersona,
  updatePersona,
  type WorkspaceScope,
} from './lib/api';
import { initialViewFromLinks, readProjectLink, readSessionLink, updateDashboardLink, updateProjectLink, updateSessionLink } from './lib/session-links';
import { isTauriMobile, resolveSurface } from './lib/surface';
import MobileApp from './mobile/MobileApp';

const ConnectionEditor = lazy(() => import('./components/ConnectionEditor'));
const MCPServerEditor = lazy(() => import('./components/MCPServerEditor'));
const PersonaEditor = lazy(() => import('./components/PersonaEditor'));
const SystemPromptGenerator = lazy(() => import('./components/SystemPromptGenerator'));
const TaskDashboard = lazy(() => import('./components/TaskDashboard'));
const WorkflowEditor = lazy(() => import('./components/WorkflowEditor'));

// ViewMode: which root view the main panel is showing. 'session' is
// the unified AgentSessionView (Phase 3d); 'launcher' is the creation
// wizard. The pre-3d AgentSelector → ServerClientInterface flow was
// retired during Phase 5 when electron-app was deleted. 'workspace' is a
// project's overview (or all projects'); 'dashboard' is every task's.
type ViewMode = 'launcher' | 'session' | 'workspace' | 'dashboard';

interface PersonaEditorWrapperProps {
  onClose: () => void;
  onPromptReceived?: (prompt: string) => void;
}

const PersonaEditorWrapper: React.FC<PersonaEditorWrapperProps> = ({ onClose, onPromptReceived }) => {
  const [personas, setPersonas] = useState<PersonaConfig[]>([]);
  const [connections, setConnections] = useState<ConnectionConfig[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showPromptGenerator, setShowPromptGenerator] = useState(false);
  const [selectedMcpServersForGeneration, setSelectedMcpServersForGeneration] = useState<string[]>(
    [],
  );
  const [generatedPrompt, setGeneratedPrompt] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const [personaList, connectionList] = await Promise.all([getPersonas(), getConnections()]);
      setPersonas(personaList);
      setConnections(connectionList);
    } catch (err) {
      console.error('Error loading data:', err);
      setError('Failed to load personas and connections');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const generatePersonaId = (name: string): string => {
    if (!name || name.trim() === '') {
      throw new Error('Persona name is required for ID generation');
    }
    const baseId = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const hash = Math.random().toString(36).substring(2, 8);
    return `${baseId}-${hash}`;
  };

  const handleSavePersona = async (persona: PersonaConfig) => {
    const personaToSave: PersonaConfig = { ...persona };
    if (!personaToSave.id) {
      personaToSave.id = generatePersonaId(persona.name || 'persona');
    }

    if (personas.find((p) => p.id === personaToSave.id)) {
      await updatePersona(personaToSave.id, personaToSave);
    } else {
      await savePersona(personaToSave);
    }

    await loadData();
    setGeneratedPrompt(null);
    window.dispatchEvent(new CustomEvent('personasUpdated'));
  };

  const handleDeletePersona = async (personaId: string) => {
    await deletePersona(personaId);
    await loadData();
    window.dispatchEvent(new CustomEvent('personasUpdated'));
  };

  const handleDuplicatePersona = async (personaId: string) => {
    await duplicatePersona(personaId);
    await loadData();
    window.dispatchEvent(new CustomEvent('personasUpdated'));
  };

  const handleGeneratePrompt = (mcpServers: string[]) => {
    setSelectedMcpServersForGeneration(mcpServers);
    setShowPromptGenerator(true);
  };

  const handlePromptGenerated = (prompt: string) => {
    setGeneratedPrompt(prompt);
    setShowPromptGenerator(false);
  };

  return (
    <>
      <PersonaEditor
        personas={personas}
        connections={connections}
        onSavePersona={handleSavePersona}
        onDeletePersona={handleDeletePersona}
        onDuplicatePersona={handleDuplicatePersona}
        onClose={onClose}
        isLoading={isLoading}
        error={error}
        onGeneratePrompt={handleGeneratePrompt}
        onPromptReceived={onPromptReceived}
        generatedPrompt={generatedPrompt}
      />

      {showPromptGenerator && (
        <div className="modal-backdrop" onClick={() => setShowPromptGenerator(false)}>
          <div className="prompt-generator-modal" onClick={(e) => e.stopPropagation()}>
            <SystemPromptGenerator
              connections={connections}
              selectedMcpServers={selectedMcpServersForGeneration}
              onPromptGenerated={(prompt) => {
                handlePromptGenerated(prompt);
              }}
              isLoading={isLoading}
            />
            <button
              className="editor-close-button"
              onClick={() => setShowPromptGenerator(false)}
              title="Close"
            >
              ×
            </button>
          </div>
        </div>
      )}
    </>
  );
};

// FirstRunState describes whether the webapp still needs the user to
// provide a server URL. 'checking' is the brief async probe window;
// 'needed' shows FirstRunSetup; 'ready' unlocks the main shell. In
// the Tauri **desktop** shell the state skips straight to 'ready' on
// mount because the sidecar is always reachable. In the Tauri Android
// shell (no sidecar) the normal probe/FirstRunSetup path runs.
type FirstRunState = 'checking' | 'needed' | 'ready';

export function App() {
  // Decided once per load: the phone shell or the desktop one.
  const [surface] = useState(resolveSurface);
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
  const [activeSessionId, setActiveSessionId] = useState<string | null>(initialSessionId);
  useEffect(() => {
    if (surface !== 'desktop') return;
    if (viewMode === 'workspace') updateProjectLink(workspaceProjectId || null);
    else if (viewMode === 'dashboard') updateDashboardLink();
    else updateSessionLink(viewMode === 'session' ? activeSessionId : null);
  }, [surface, viewMode, activeSessionId, workspaceProjectId]);
  const [showWorkflowEditor, setShowWorkflowEditor] = useState(false);
  const [showSelfImprovement, setShowSelfImprovement] = useState(false);
  const [showConnectionEditor, setShowConnectionEditor] = useState(false);
  const [showPersonaEditor, setShowPersonaEditor] = useState(false);
  const [showMcpEditor, setShowMcpEditor] = useState(false);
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
    setLauncherMode(mode);
    setActiveSessionId(null);
    setViewMode('launcher');
  }, []);

  // Fallback for the quick-chat buttons: open the launcher in chat mode
  // already filed under the requested scope, so the user can pick a
  // connection/directory when we can't create one with defaults.
  const openScopedChat = useCallback((scope: WorkspaceScope) => {
    setLauncherScope(scope);
    setLauncherMode('chat');
    setActiveSessionId(null);
    setViewMode('launcher');
  }, []);

  // Quick "chat about this" from a project/task/general button: create a chat
  // straight away with sensible defaults (the connection the user starred as
  // default, the default project directory, knowledge + filesystem + code-nav
  // tools, and subagent/orchestrator spawning), filed under the requested
  // scope, and open it. If no default connection is starred or there is no
  // default directory, fall back to the launcher so the user can choose.
  const startScopedChat = useCallback(
    async (scope: WorkspaceScope) => {
      try {
        const [connectionId, globalRoot, projects] = await Promise.all([
          getDefaultConnectionId().catch(() => null),
          getProjectRoot().catch(() => null),
          listProjects(true).catch(() => []),
        ]);
        // A project tied to a repository opens its chats there; fall back to
        // the global PROJECT_ROOT when it has no default of its own.
        const projectDir = projects.find((p) => p.id === scope.projectId)?.defaultDirectory;
        const root = projectDir || globalRoot;
        if (!connectionId || !root) {
          openScopedChat(scope);
          return;
        }
        const sessionId = await createAgentSession({
          type: 'chat',
          connectionId,
          projectDirectory: root,
          projectId: scope.projectId,
          taskId: scope.taskId,
          nativePlugins: ['knowledge-base', 'file-system', 'code-structure', 'subagents'],
          // A general/scoped chat is an orchestrator: let it delegate to any
          // persona. Without this the subagents plugin loads but fails closed
          // (no persona → empty allow-list → nothing spawnable).
          allowAllSubagents: true,
        });
        setChatListVersion((v) => v + 1);
        handleOpenSession(sessionId);
      } catch {
        // Creation failed (e.g. server rejected the defaults) — let the user
        // adjust and retry in the launcher rather than dropping the click.
        openScopedChat(scope);
      }
    },
    [openScopedChat, handleOpenSession],
  );

  // Closing the Connection Editor may have added/edited/removed connections;
  // bump the version so the launcher (mounted behind the modal) re-fetches.
  const closeConnectionEditor = useCallback(() => {
    setShowConnectionEditor(false);
    setConnectionsVersion((v) => v + 1);
  }, []);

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
        onComplete={() => setFirstRun('ready')}
      />
    );
  }
  if (!authReady) {
    return <div className="App" />;
  }
  if (surface === 'mobile') {
    return <MobileApp />;
  }

  return (
    <div className="App">
      <div className="ContentContainer">
        <div className="SidebarContainer">
          <Sidebar
            onOpenOverview={handleOpenOverview}
            onOpenDashboard={() => setViewMode('dashboard')}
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
            onOpenWorkflowRunner={() => openLauncher('workflow')}
            chatListVersion={chatListVersion}
          />
        </div>
        <div className="MainContentContainer">
          <Suspense fallback={<div role="status">Loading view…</div>}>
          {viewMode === 'dashboard' && <TaskDashboard onOpenSession={handleOpenSession} onOpenProject={handleOpenProject} onSelfImprovement={() => setShowSelfImprovement(true)} />}
          {showSelfImprovement && <SelfImprovementForm onClose={() => setShowSelfImprovement(false)} onCreated={(id) => {
            setShowSelfImprovement(false); setChatListVersion((version) => version + 1); handleOpenSession(id);
          }} />}
          {viewMode === 'workspace' && <WorkspaceHub onOpenSession={handleOpenSession} projectId={workspaceProjectId} onNewChat={(scope) => void startScopedChat(scope)} />}
          {viewMode === 'launcher' && (
            <AgentSessionLauncher
              initialMode={launcherMode}
              initialScope={launcherScope}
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

          {showWorkflowEditor && (
            <div className="modal-backdrop" onClick={() => setShowWorkflowEditor(false)}>
              <div className="state-editor-modal" onClick={(e) => e.stopPropagation()}>
                <WorkflowEditor onClose={() => setShowWorkflowEditor(false)} />
              </div>
            </div>
          )}

          {showConnectionEditor && (
            <div className="modal-backdrop" onClick={closeConnectionEditor}>
              <div className="connection-editor-modal" onClick={(e) => e.stopPropagation()}>
                <ConnectionEditor
                  onClose={closeConnectionEditor}
                  initialMode="list"
                />
                <button
                  className="editor-close-button"
                  onClick={closeConnectionEditor}
                  title="Close"
                >
                  ×
                </button>
              </div>
            </div>
          )}

          {showPersonaEditor && (
            <div className="modal-backdrop" onClick={() => setShowPersonaEditor(false)}>
              <div className="persona-editor-modal" onClick={(e) => e.stopPropagation()}>
                <PersonaEditorWrapper onClose={() => setShowPersonaEditor(false)} />
                <button
                  className="editor-close-button"
                  onClick={() => setShowPersonaEditor(false)}
                  title="Close"
                >
                  ×
                </button>
              </div>
            </div>
          )}

          {showMcpEditor && (
            <div className="modal-backdrop" onClick={() => setShowMcpEditor(false)}>
              <div className="mcp-editor-modal" onClick={(e) => e.stopPropagation()}>
                <MCPServerEditor onClose={() => setShowMcpEditor(false)} initialMode="list" />
                <button
                  className="editor-close-button"
                  onClick={() => setShowMcpEditor(false)}
                  title="Close"
                >
                  ×
                </button>
              </div>
            </div>
          )}

          {showApiKeyManager && (
            <div className="modal-backdrop" onClick={() => setShowApiKeyManager(false)}>
              <div className="connection-editor-modal api-key-modal" onClick={(e) => e.stopPropagation()}>
                <ApiKeyManager />
                <button
                  className="editor-close-button"
                  onClick={() => setShowApiKeyManager(false)}
                  title="Close"
                >
                  ×
                </button>
              </div>
            </div>
          )}
          </Suspense>
        </div>
      </div>
    </div>
  );
}
