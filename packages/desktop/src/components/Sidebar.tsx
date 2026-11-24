import Add from '@mui/icons-material/Add';
import AddComment from '@mui/icons-material/AddComment';
import AutoAwesome from '@mui/icons-material/AutoAwesome';
import Build from '@mui/icons-material/Build';
import ChevronRight from '@mui/icons-material/ChevronRight';
import Dashboard from '@mui/icons-material/Dashboard';
import Edit from '@mui/icons-material/Edit';
import ExpandLess from '@mui/icons-material/ExpandLess';
import ExpandMore from '@mui/icons-material/ExpandMore';
import Forum from '@mui/icons-material/Forum';
import People from '@mui/icons-material/People';
import PlayArrow from '@mui/icons-material/PlayArrow';
import Schema from '@mui/icons-material/Schema';
import SettingsEthernet from '@mui/icons-material/SettingsEthernet';
import Storage from '@mui/icons-material/Storage';
import VpnKey from '@mui/icons-material/VpnKey';
import React, { useEffect, useState } from 'react';

import {
  createProject,
  generateChatTitle,
  getRecentChatTrees,
  listProjects,
  setChatTitle,
  type ProjectWithTasks,
  type RecentChatSummary,
  type WorkspaceScope,
} from '../lib/api';
import {
  buildSessionTree,
  countDescendants,
  type SessionTreeNode,
} from '../lib/session-tree';
import {
  GENERAL_PROJECT_ID,
  defaultTaskId,
  normalizeScopeName,
  scopeLabel,
} from '../lib/workspace-scope';

import CompletionBell from './CompletionBell';
import DiskSpaceAlert from './DiskSpaceAlert';
import DiskSpacePanel from './DiskSpacePanel';
import { ReflectionMark } from './Reflection';
import ServerRestartButton from './ServerRestartButton';
import styles from './Sidebar.module.css';

type RecentChat = RecentChatSummary;

/** Top-level chats fetched (each with its sub-sessions), and shown collapsed. */
const RECENT_CHATS = 20;
const RECENT_CHATS_COLLAPSED = 5;

export interface SidebarProps {
  openSessionId?: string;
  /** Open the workspace overview. `''` = All projects; `undefined` keeps the current selection. */
  onOpenOverview?: (projectId?: string) => void;
  /** Open the dashboard: every task across the projects, its timeline, and the dashboard's chat. */
  onOpenDashboard?: () => void;
  onSelfImprovement?: () => void;
  /** Open a new chat pre-filed under a scope (general / project / project+task). */
  onScopedChat?: (scope: WorkspaceScope) => void;
  /** The project currently shown in the overview, so its row reads as selected. */
  activeProjectId?: string;
  onNewChat?: () => void;
  onLoadChat?: (sessionId: string) => void;
  onOpenWorkflowEditor?: () => void;
  onOpenConnectionEditor?: () => void;
  onOpenPersonaEditor?: () => void;
  onOpenMcpEditor?: () => void;
  onOpenApiKeyManager?: () => void;
  onOpenWorkflowRunner?: () => void;
  chatListVersion?: number;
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
 *     `getRecentChatTrees`) which returns `sessionId`/`createdAt` (camelCase)
 *     — updated from the snake_case Electron shape.
 *   - Projects live here now (they used to sit in the WorkspaceHub main pane):
 *     picking one focuses the overview, and each row carries a "chat about
 *     this project" shortcut.
 */
const Sidebar: React.FC<SidebarProps> = ({
  openSessionId,
  onOpenOverview,
  onOpenDashboard,
  onSelfImprovement,
  onScopedChat,
  activeProjectId,
  onNewChat,
  onLoadChat,
  onOpenWorkflowEditor,
  onOpenConnectionEditor,
  onOpenPersonaEditor,
  onOpenMcpEditor,
  onOpenApiKeyManager,
  onOpenWorkflowRunner,
  chatListVersion,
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
  const [diskOpen, setDiskOpen] = useState(false);
  /** Which root/child chats are expanded to reveal their spawned sessions. */
  const [expandedChats, setExpandedChats] = useState<Set<string>>(new Set());

  useEffect(() => {
    let mounted = true;
    setLoadingChats(true);
    setError(null);
    // Counted in top-level chats: ten rows were once two chats and eight of
    // their delegates, so the list showed two chats however it was expanded.
    getRecentChatTrees(RECENT_CHATS)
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
      // A failure used to go to the console only, so the click seemed to do nothing.
      console.warn('[Sidebar] generateChatTitle failed:', err);
      alert(`Could not generate a title: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setTitlingId(null);
    }
  };

  const handleRename = async (chat: RecentChat, e: React.MouseEvent) => {
    e.stopPropagation();
    const entered =
      typeof window !== 'undefined' && typeof window.prompt === 'function'
        ? window.prompt('Name this chat', chat.title ?? '')
        : null;
    const title = entered?.trim();
    if (!title || title === chat.title) return;
    try {
      const saved = await setChatTitle(chat.sessionId, title);
      setRecentChats((prev) =>
        prev.map((c) => (c.sessionId === chat.sessionId ? { ...c, title: saved } : c)),
      );
    } catch (err) {
      console.warn('[Sidebar] setChatTitle failed:', err);
      alert(`Could not rename the chat: ${err instanceof Error ? err.message : String(err)}`);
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

  const toggleChatExpanded = (sessionId: string) =>
    setExpandedChats((prev) => {
      const next = new Set(prev);
      if (next.has(sessionId)) next.delete(sessionId);
      else next.add(sessionId);
      return next;
    });

  // Fold the flat list into a tree by parentSessionId. A child (a spawned
  // coding / workflow / chat session) is hidden until its parent is expanded;
  // only top-level sessions show by default. The collapse toggle caps the
  // ROOTS shown, not the whole flattened list.
  type ChatTreeItem = RecentChat & { id: string };
  const chatTree = buildSessionTree<ChatTreeItem>(
    recentChats.map((chat) => ({ ...chat, id: chat.sessionId })),
  );
  const rootsToShow = isHistoryCollapsed ? chatTree.slice(0, RECENT_CHATS_COLLAPSED) : chatTree;
  const projectList = projects
    .filter((p) => includeArchivedProjects || !p.archived)
    .sort(
      (a, b) =>
        Number(b.id === GENERAL_PROJECT_ID) - Number(a.id === GENERAL_PROJECT_ID) ||
        a.name.localeCompare(b.name),
    );

  type Command = { key: string; icon: React.ReactNode; label: string; onClick: () => void };
  // Where the work happens: compact labelled rows under New Chat.
  const navCommands: Command[] = [
    // A project's overview is its row in Projects below; this is every task's.
    { key: 'dashboard', icon: <Dashboard fontSize="small" />, label: 'Dashboard', onClick: () => handleOpen(onOpenDashboard, 'Dashboard') },
    { key: 'general-chat', icon: <Forum fontSize="small" />, label: 'General chat', onClick: () => handleOpen(() => onScopedChat?.({ projectId: GENERAL_PROJECT_ID, taskId: defaultTaskId(GENERAL_PROJECT_ID) }), 'General chat') },
    { key: 'workflow-runner', icon: <PlayArrow fontSize="small" />, label: 'Run Workflow', onClick: () => handleOpen(onOpenWorkflowRunner, 'Workflow Runner') },
    { key: 'self-improvement', icon: <AutoAwesome fontSize="small" />, label: 'Self-improvement', onClick: () => onSelfImprovement?.() },
  ];
  // Configuration: an icon toolbar pinned to the foot of the rail, named by tooltips.
  const toolCommands: Command[] = [
    { key: 'workflow-editor', icon: <Schema fontSize="small" />, label: 'Workflow Editor', onClick: () => handleOpen(onOpenWorkflowEditor, 'Workflow Editor') },
    { key: 'connections', icon: <SettingsEthernet fontSize="small" />, label: 'Connection Editor', onClick: () => handleOpen(onOpenConnectionEditor, 'Connection Editor') },
    { key: 'personas', icon: <People fontSize="small" />, label: 'Persona Editor', onClick: () => handleOpen(onOpenPersonaEditor, 'Persona Editor') },
    { key: 'mcp', icon: <Build fontSize="small" />, label: 'MCP Server Editor', onClick: () => handleOpen(onOpenMcpEditor, 'MCP Server Editor') },
    { key: 'api-keys', icon: <VpnKey fontSize="small" />, label: 'API Key Manager', onClick: () => handleOpen(onOpenApiKeyManager, 'API Key Manager') },
    { key: 'disk', icon: <Storage fontSize="small" />, label: 'Disk space', onClick: () => setDiskOpen(true) },
  ];

  // Render a chat row and, when it is expanded, its spawned children indented
  // beneath it. Returns a flat list of <li>s so they all live in one <ul>.
  const renderChatNodes = (
    nodes: Array<SessionTreeNode<ChatTreeItem>>,
    depth: number,
  ): React.ReactNode[] =>
    nodes.flatMap((node) => {
      const chat = node.item;
      const dateLabel = new Date(chat.createdAt).toLocaleString(undefined, {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      });
      const isTitling = titlingId === chat.sessionId;
      const scope = scopeLabel(projects, chat);
      const subtreeSize = countDescendants(node);
      const hasChildren = node.children.length > 0;
      const expanded = expandedChats.has(chat.sessionId);
      const rows: React.ReactNode[] = [
        <li
          key={chat.sessionId}
          className={`${styles.historyRow} ${chat.sessionId === openSessionId ? styles.historyRowActive : ''}`}
          style={{ ['--chat-depth' as string]: String(depth) } as React.CSSProperties}
        >
          {hasChildren ? (
            <button
              type="button"
              className={styles.historyCaret}
              onClick={() => toggleChatExpanded(chat.sessionId)}
              aria-expanded={expanded}
              aria-label={expanded ? 'Collapse spawned sessions' : 'Expand spawned sessions'}
              title={expanded ? 'Hide spawned sessions' : 'Show spawned sessions'}
            >
              {expanded ? <ExpandMore fontSize="small" /> : <ChevronRight fontSize="small" />}
            </button>
          ) : (
            <span className={styles.historyCaretSpacer} aria-hidden="true" />
          )}
          <button
            type="button"
            className={styles.historyRowButton}
            onClick={() => onLoadChat?.(chat.sessionId)}
            title={`${chat.title ? `${chat.title} — ` : ''}${dateLabel} — ${scope}`}
          >
            <span className={styles.historyTitle}>
              {chat.reflectionOf && <><ReflectionMark target={chat.reflectionOf} />{' '}</>}
              {chat.title || dateLabel}
            </span>
            <span className={styles.historyMeta}>
              {chat.title && <span className={styles.historySubtitle}>{dateLabel}</span>}
              <span className={styles.historyScope}>{scope}</span>
            </span>
          </button>
          {hasChildren && (
            <span
              className={styles.historySize}
              title={`${subtreeSize} session${subtreeSize === 1 ? '' : 's'} spawned from this one`}
            >
              {subtreeSize}
            </span>
          )}
          <span className={`${styles.historyActions} ${isTitling ? styles.historyActionsBusy : ''}`}>
            <button
              type="button"
              className={styles.historyAction}
              onClick={(e) => void handleRename(chat, e)}
              title="Rename this chat"
              aria-label="Rename chat"
            >
              <Edit fontSize="small" />
            </button>
            <button
              type="button"
              className={styles.historyAction}
              onClick={(e) => handleGenerateTitle(chat.sessionId, e)}
              disabled={isTitling}
              title={chat.title ? 'Generate a new title for this chat' : 'Generate a title for this chat'}
              aria-label="Generate title"
            >
              <AutoAwesome
                fontSize="small"
                className={isTitling ? styles.historyTitlingPulse : ''}
              />
            </button>
          </span>
        </li>,
      ];
      if (hasChildren && expanded) rows.push(...renderChatNodes(node.children, depth + 1));
      return rows;
    });

  return (
    <div className={styles.sidebar}>
      <div className={styles.topActions}>
        <button type="button" className={styles.newChatBtn} onClick={handleNewChat} title="New Chat">
          <AddComment fontSize="small" />
          <span>New Chat</span>
        </button>
        {onLoadChat && <CompletionBell openId={openSessionId} onOpen={onLoadChat} />}
        <DiskSpaceAlert onOpen={() => setDiskOpen(true)} />
      </div>
      {diskOpen && <DiskSpacePanel onClose={() => setDiskOpen(false)} onOpenSession={onLoadChat ? (id) => { setDiskOpen(false); onLoadChat(id); } : undefined} />}

      <nav className={styles.navList} aria-label="Commands">
        {navCommands.map((c) => (
          <button key={c.key} type="button" className={styles.navRow} onClick={c.onClick} title={c.label}>
            {c.icon}
            <span>{c.label}</span>
          </button>
        ))}
      </nav>

      <div className={styles.scrollArea}>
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
              {rootsToShow.length === 0 ? (
                <li key="no-chats" className={styles.historyEmpty}>
                  No recent chats
                </li>
              ) : (
                renderChatNodes(rootsToShow, 0)
              )}
            </ul>
          )}
        </div>
      </div>

      <div className={`${styles.commandGrid} ${styles.toolbar}`} role="toolbar" aria-label="Settings">
        {toolCommands.map((c) => (
          <button key={c.key} type="button" className={styles.commandButton} onClick={c.onClick} title={c.label}>
            {c.icon}
            <span>{c.label}</span>
          </button>
        ))}
        <ServerRestartButton />
      </div>
    </div>
  );
};

export default Sidebar;
