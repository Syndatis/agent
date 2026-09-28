import Add from '@mui/icons-material/Add';
import AddComment from '@mui/icons-material/AddComment';
import AutoAwesome from '@mui/icons-material/AutoAwesome';
import Build from '@mui/icons-material/Build';
import Dashboard from '@mui/icons-material/Dashboard';
import Delete from '@mui/icons-material/Delete';
import ExpandLess from '@mui/icons-material/ExpandLess';
import ExpandMore from '@mui/icons-material/ExpandMore';
import Forum from '@mui/icons-material/Forum';
import People from '@mui/icons-material/People';
import PlayArrow from '@mui/icons-material/PlayArrow';
import Schema from '@mui/icons-material/Schema';
import SettingsEthernet from '@mui/icons-material/SettingsEthernet';
import VpnKey from '@mui/icons-material/VpnKey';
import React, { useEffect, useState } from 'react';

import {
  createProject,
  deleteWorkflowHistory,
  generateChatTitle,
  getRecentChats,
  getRecentWorkflows,
  listProjects,
  type ProjectWithTasks,
  type RecentChatSummary,
  type RecentWorkflowSummary,
  type WorkspaceScope,
} from '../lib/api';
import {
  GENERAL_PROJECT_ID,
  defaultTaskId,
  normalizeScopeName,
  scopeLabel,
} from '../lib/workspace-scope';

import styles from './Sidebar.module.css';

type RecentChat = RecentChatSummary;
type RecentWorkflow = RecentWorkflowSummary;

export interface SidebarProps {
  /** Open the workspace overview. `''` = All projects; `undefined` keeps the current selection. */
  onOpenOverview?: (projectId?: string) => void;
  /** Open a new chat pre-filed under a scope (general / project / project+task). */
  onScopedChat?: (scope: WorkspaceScope) => void;
  /** The project currently shown in the overview, so its row reads as selected. */
  activeProjectId?: string;
  onNewChat?: () => void;
  onLoadChat?: (sessionId: string) => void;
  /**
   * Open a persisted workflow run. Same session opener used by chats;
   * the server's `getOrResumeSession` revives the in-memory session
   * (rehydrating from agent_snapshot for interrupted runs).
   */
  onLoadWorkflow?: (executionId: string) => void;
  onOpenWorkflowEditor?: () => void;
  onOpenConnectionEditor?: () => void;
  onOpenPersonaEditor?: () => void;
  onOpenMcpEditor?: () => void;
  onOpenApiKeyManager?: () => void;
  onOpenWorkflowRunner?: () => void;
  chatListVersion?: number;
  /** Bumped by the parent whenever a workflow lifecycle event lands, so the section refetches. */
  workflowListVersion?: number;
}

/**
 * Sidebar (ported from electron-app).
 *
 * Behavior changes vs Electron:
 *   - "Dump Chat" removed; it relied on `window.electronAPI.getAgentMessages()`
 *     which has no server-side equivalent. If needed, Phase 3d's
 *     unified `AgentSessionView` can expose its own dump action.
 *   - "New Chat" now surfaces as a simple callback (`onNewChat`) — the old
 *     `resetAgent` IPC step is replaced by session creation in 3d.
 *   - Chat list is sourced from /api/chat-history/sessions (via
 *     `getRecentChats`) which returns `sessionId`/`createdAt` (camelCase)
 *     — updated from the snake_case Electron shape.
 *   - Projects live here now (they used to sit in the WorkspaceHub main pane):
 *     picking one focuses the overview, and each row carries a "chat about
 *     this project" shortcut.
 */
const Sidebar: React.FC<SidebarProps> = ({
  onOpenOverview,
  onScopedChat,
  activeProjectId,
  onNewChat,
  onLoadChat,
  onLoadWorkflow,
  onOpenWorkflowEditor,
  onOpenConnectionEditor,
  onOpenPersonaEditor,
  onOpenMcpEditor,
  onOpenApiKeyManager,
  onOpenWorkflowRunner,
  chatListVersion,
  workflowListVersion,
}) => {
  const [recentChats, setRecentChats] = useState<RecentChat[]>([]);
  /**
   * Drives both the Projects list and the project/task names on the chat
   * rows. Archived rows are fetched so a chat filed under an archived project
   * still names it rather than showing a bare slug; the Projects list hides
   * them unless "Include archived" is on.
   */
  const [projects, setProjects] = useState<ProjectWithTasks[]>([]);
  const [includeArchivedProjects, setIncludeArchivedProjects] = useState(false);
  const [loadingChats, setLoadingChats] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isHistoryCollapsed, setIsHistoryCollapsed] = useState(true);
  const [titlingId, setTitlingId] = useState<string | null>(null);
  const [recentWorkflows, setRecentWorkflows] = useState<RecentWorkflow[]>([]);
  const [loadingWorkflows, setLoadingWorkflows] = useState(true);
  const [workflowError, setWorkflowError] = useState<string | null>(null);
  /** Recent workflows start hidden — the section is opened on demand to keep the rail compact. */
  const [workflowsHidden, setWorkflowsHidden] = useState(true);
  const [deletingWorkflowId, setDeletingWorkflowId] = useState<string | null>(null);

  useEffect(() => {
    let mounted = true;
    setLoadingChats(true);
    setError(null);
    getRecentChats(10)
      .then((chats) => {
        if (!mounted) return;
        setRecentChats(chats);
        setLoadingChats(false);
      })
      .catch((err: unknown) => {
        if (!mounted) return;
        setError(err instanceof Error ? err.message : 'Failed to load recent chats');
        setLoadingChats(false);
      });
    listProjects(true)
      .then((rows) => {
        if (mounted) setProjects(rows);
      })
      .catch(() => {
        if (mounted) setProjects([]);
      });
    return () => {
      mounted = false;
    };
  }, [chatListVersion]);

  useEffect(() => {
    let mounted = true;
    setLoadingWorkflows(true);
    setWorkflowError(null);
    getRecentWorkflows(50)
      .then((rows) => {
        if (!mounted) return;
        setRecentWorkflows(rows);
        setLoadingWorkflows(false);
      })
      .catch((err: unknown) => {
        if (!mounted) return;
        setWorkflowError(err instanceof Error ? err.message : 'Failed to load workflows');
        setLoadingWorkflows(false);
      });
    return () => {
      mounted = false;
    };
  }, [workflowListVersion]);

  const handleNewChat = () => {
    if (onNewChat) onNewChat();
    else alert('Chat coming in Phase 3d');
  };

  const handleGenerateTitle = async (sessionId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (titlingId) return;
    setTitlingId(sessionId);
    try {
      const title = await generateChatTitle(sessionId);
      setRecentChats((prev) =>
        prev.map((c) => (c.sessionId === sessionId ? { ...c, title } : c)),
      );
    } catch (err) {
      console.warn('[Sidebar] generateChatTitle failed:', err);
    } finally {
      setTitlingId(null);
    }
  };

  const handleOpen = (cb?: () => void, label?: string) => {
    if (cb) cb();
    else if (label) alert(`${label} coming in Phase 3d`);
  };

  const handleCreateProject = async () => {
    const name = normalizeScopeName(
      typeof window !== 'undefined' && typeof window.prompt === 'function'
        ? window.prompt('Name the new project')
        : null,
    );
    if (!name) return;
    try {
      const created = await createProject(name);
      setProjects((prev) => [...prev.filter((p) => p.id !== created.id), created]);
      onOpenOverview?.(created.id);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to create project');
    }
  };

  const handleDeleteWorkflow = async (executionId: string, e: React.MouseEvent) => {
    // stopPropagation so the trash click doesn't also open the run.
    e.stopPropagation();
    if (deletingWorkflowId) return;
    if (typeof window !== 'undefined' && !window.confirm('Delete this workflow run? This cannot be undone.')) {
      return;
    }
    setDeletingWorkflowId(executionId);
    try {
      await deleteWorkflowHistory(executionId);
      setRecentWorkflows((prev) => prev.filter((w) => w.executionId !== executionId));
    } catch (err) {
      console.warn('[Sidebar] deleteWorkflowHistory failed:', err);
      setWorkflowError(err instanceof Error ? err.message : 'Failed to delete workflow run');
    } finally {
      setDeletingWorkflowId(null);
    }
  };

  const chatsToShow = isHistoryCollapsed ? recentChats.slice(0, 5) : recentChats;
  const workflowsToShow = recentWorkflows.slice(0, 5);
  const projectList = projects
    .filter((p) => includeArchivedProjects || !p.archived)
    .sort(
      (a, b) =>
        Number(b.id === GENERAL_PROJECT_ID) - Number(a.id === GENERAL_PROJECT_ID) ||
        a.name.localeCompare(b.name),
    );

  const commands: Array<{ key: string; icon: React.ReactNode; label: string; onClick: () => void }> = [
    { key: 'overview', icon: <Dashboard fontSize="small" />, label: 'Project overview', onClick: () => handleOpen(() => onOpenOverview?.(), 'Project overview') },
    { key: 'general-chat', icon: <Forum fontSize="small" />, label: 'General chat', onClick: () => handleOpen(() => onScopedChat?.({ projectId: GENERAL_PROJECT_ID, taskId: defaultTaskId(GENERAL_PROJECT_ID) }), 'General chat') },
    { key: 'new-chat', icon: <AddComment fontSize="small" />, label: 'New Chat', onClick: handleNewChat },
    { key: 'workflow-runner', icon: <PlayArrow fontSize="small" />, label: 'Run Workflow', onClick: () => handleOpen(onOpenWorkflowRunner, 'Workflow Runner') },
    { key: 'workflow-editor', icon: <Schema fontSize="small" />, label: 'Workflow Editor', onClick: () => handleOpen(onOpenWorkflowEditor, 'Workflow Editor') },
    { key: 'connections', icon: <SettingsEthernet fontSize="small" />, label: 'Connection Editor', onClick: () => handleOpen(onOpenConnectionEditor, 'Connection Editor') },
    { key: 'personas', icon: <People fontSize="small" />, label: 'Persona Editor', onClick: () => handleOpen(onOpenPersonaEditor, 'Persona Editor') },
    { key: 'mcp', icon: <Build fontSize="small" />, label: 'MCP Server Editor', onClick: () => handleOpen(onOpenMcpEditor, 'MCP Server Editor') },
    { key: 'api-keys', icon: <VpnKey fontSize="small" />, label: 'API Key Manager', onClick: () => handleOpen(onOpenApiKeyManager, 'API Key Manager') },
  ];

  const formatStatusBadge = (status: RecentWorkflow['status']): { label: string; color: string } => {
    switch (status) {
      case 'running':       return { label: 'running',     color: '#2f855a' };
      case 'waiting-input' as never: return { label: 'waiting',  color: '#b7791f' };
      case 'paused':        return { label: 'paused',      color: '#b7791f' };
      case 'completed':     return { label: 'completed',   color: '#2c5282' };
      case 'error':         return { label: 'error',       color: '#c53030' };
      case 'interrupted':   return { label: 'interrupted', color: '#718096' };
      default:              return { label: status,        color: '#4a5568' };
    }
  };

  return (
    <div className={styles.sidebar}>
      <div className={styles.commandGrid} aria-label="Commands">
        {commands.map((c) => (
          <button key={c.key} className={styles.commandButton} onClick={c.onClick} title={c.label}>
            {c.icon}
            <span>{c.label}</span>
          </button>
        ))}
      </div>

      <div className={styles.projectsSection}>
        <div className={styles.historyHeader}>
          <h3>Projects</h3>
          <button
            className={styles.historyToggle}
            onClick={() => void handleCreateProject()}
            aria-label="Create project"
            title="Create project"
          >
            <Add fontSize="small" />
          </button>
        </div>
        <ul className={styles.projectList}>
          <li className={styles.projectRow}>
            <button
              type="button"
              className={`${styles.projectButton} ${activeProjectId === '' ? styles.projectActive : ''}`}
              onClick={() => onOpenOverview?.('')}
              title="All projects"
            >
              <span className={styles.projectName}>All projects</span>
            </button>
          </li>
          {projectList.map((p) => (
            <li key={p.id} className={styles.projectRow}>
              <button
                type="button"
                className={`${styles.projectButton} ${activeProjectId === p.id ? styles.projectActive : ''}`}
                onClick={() => onOpenOverview?.(p.id)}
                title={p.name}
              >
                <span className={styles.projectName}>{p.name}</span>
                {p.archived && <span className={styles.projectArchived}>archived</span>}
              </button>
              <button
                type="button"
                className={styles.historyAction}
                onClick={() => onScopedChat?.({ projectId: p.id, taskId: defaultTaskId(p.id) })}
                title={`New chat about ${p.name}`}
                aria-label={`New chat about ${p.name}`}
              >
                <AddComment fontSize="small" />
              </button>
            </li>
          ))}
        </ul>
        <label className={styles.projectsArchiveToggle}>
          <input
            type="checkbox"
            checked={includeArchivedProjects}
            onChange={(e) => setIncludeArchivedProjects(e.target.checked)}
          />
          Include archived
        </label>
      </div>

      <div className={styles.historySection}>
        <div className={styles.historyHeader}>
          <h3>Recent Chats</h3>
          <button
            className={styles.historyToggle}
            onClick={() => setIsHistoryCollapsed(!isHistoryCollapsed)}
            aria-label={isHistoryCollapsed ? 'Show all chats' : 'Collapse chat list'}
            title={isHistoryCollapsed ? 'Show all chats' : 'Collapse chat list'}
          >
            {isHistoryCollapsed ? <ExpandMore /> : <ExpandLess />}
          </button>
        </div>
        {loadingChats ? (
          <div className={styles.historyEmpty}>Loading…</div>
        ) : error ? (
          <div className={styles.historyError}>{error}</div>
        ) : (
          <ul className={styles.historyList}>
            {chatsToShow.length === 0 ? (
              <li key="no-chats" className={styles.historyEmpty}>
                No recent chats
              </li>
            ) : (
              chatsToShow.map((chat) => {
                const dateLabel = new Date(chat.createdAt).toLocaleString(undefined, {
                  year: 'numeric',
                  month: 'short',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                });
                const isTitling = titlingId === chat.sessionId;
                const scope = scopeLabel(projects, chat);
                return (
                  <li key={chat.sessionId} className={styles.historyRow}>
                    <button
                      type="button"
                      className={styles.historyRowButton}
                      onClick={() => onLoadChat?.(chat.sessionId)}
                      title={`${chat.title ? `${chat.title} — ` : ''}${dateLabel} — ${scope}`}
                    >
                      <span className={styles.historyTitle}>
                        {chat.title || dateLabel}
                      </span>
                      {chat.title && (
                        <span className={styles.historySubtitle}>{dateLabel}</span>
                      )}
                      <span className={styles.historyScope}>{scope}</span>
                    </button>
                    {!chat.title && (
                      <button
                        type="button"
                        className={styles.historyAction}
                        onClick={(e) => handleGenerateTitle(chat.sessionId, e)}
                        disabled={isTitling}
                        title="Generate a title for this chat"
                        aria-label="Generate title"
                      >
                        <AutoAwesome
                          fontSize="small"
                          className={isTitling ? styles.historyTitlingPulse : ''}
                        />
                      </button>
                    )}
                  </li>
                );
              })
            )}
          </ul>
        )}
      </div>

      <div className={styles.historySection}>
        <div className={styles.historyHeader}>
          <h3>Recent Workflows</h3>
          <button
            className={styles.historyToggle}
            onClick={() => setWorkflowsHidden(!workflowsHidden)}
            aria-label={workflowsHidden ? 'Show recent workflows' : 'Hide recent workflows'}
            title={workflowsHidden ? 'Show recent workflows' : 'Hide recent workflows'}
          >
            {workflowsHidden ? <ExpandMore /> : <ExpandLess />}
          </button>
        </div>
        {!workflowsHidden && (loadingWorkflows ? (
          <div className={styles.historyEmpty}>Loading…</div>
        ) : workflowError ? (
          <div className={styles.historyError}>{workflowError}</div>
        ) : (
          <ul className={styles.historyList}>
            {workflowsToShow.length === 0 ? (
              <li key="no-workflows" className={styles.historyEmpty}>
                No recent workflows
              </li>
            ) : (
              workflowsToShow.map((wf) => {
                const dateLabel = new Date(wf.updatedAt ?? wf.startTime).toLocaleString(undefined, {
                  year: 'numeric',
                  month: 'short',
                  day: 'numeric',
                  hour: '2-digit',
                  minute: '2-digit',
                });
                const badge = formatStatusBadge(wf.status);
                const titleText = wf.title || wf.workflowPath.split('/').pop() || wf.executionId;
                return (
                  <li key={wf.executionId} className={styles.historyRow}>
                    <button
                      type="button"
                      className={styles.historyRowButton}
                      onClick={() => onLoadWorkflow?.(wf.executionId)}
                      title={`${titleText} — ${dateLabel} (${badge.label})`}
                    >
                      <span className={styles.historyTitle}>
                        {titleText}
                      </span>
                      <span className={styles.historySubtitle}>
                        <span
                          style={{
                            display: 'inline-block',
                            padding: '0 6px',
                            borderRadius: 8,
                            fontSize: 9,
                            marginRight: 6,
                            background: badge.color,
                            color: '#fff',
                          }}
                        >
                          {badge.label}
                        </span>
                        {wf.currentState ? `${wf.currentState} · ` : ''}{dateLabel}
                      </span>
                    </button>
                    <button
                      type="button"
                      className={styles.historyAction}
                      onClick={(e) => handleDeleteWorkflow(wf.executionId, e)}
                      disabled={deletingWorkflowId === wf.executionId}
                      title="Delete this workflow run"
                      aria-label="Delete workflow run"
                    >
                      <Delete fontSize="small" />
                    </button>
                  </li>
                );
              })
            )}
          </ul>
        ))}
      </div>
    </div>
  );
};

export default Sidebar;
