import Add from '@mui/icons-material/Add';
import AddComment from '@mui/icons-material/AddComment';
import AutoAwesome from '@mui/icons-material/AutoAwesome';
import BubbleChart from '@mui/icons-material/BubbleChart';
import Build from '@mui/icons-material/Build';
import ChevronRight from '@mui/icons-material/ChevronRight';
import Dashboard from '@mui/icons-material/Dashboard';
import Edit from '@mui/icons-material/Edit';
import ExpandLess from '@mui/icons-material/ExpandLess';
import ExpandMore from '@mui/icons-material/ExpandMore';
import Forum from '@mui/icons-material/Forum';
import Hub from '@mui/icons-material/Hub';
import Palette from '@mui/icons-material/Palette';
import People from '@mui/icons-material/People';
import PlayArrow from '@mui/icons-material/PlayArrow';
import Schedule from '@mui/icons-material/Schedule';
import Schema from '@mui/icons-material/Schema';
import Security from '@mui/icons-material/Security';
import SettingsEthernet from '@mui/icons-material/SettingsEthernet';
import Storage from '@mui/icons-material/Storage';
import SystemUpdateAlt from '@mui/icons-material/SystemUpdateAlt';
import VpnKey from '@mui/icons-material/VpnKey';
import { serverDate } from '@syndatis-agent/session-view';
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
import { useAppearance } from '../lib/appearance';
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

import ActionButton from './ActionButton';
import AppearancePanel from './AppearancePanel';
import CompletionBell from './CompletionBell';
import DiskSpaceAlert from './DiskSpaceAlert';
import DiskSpacePanel from './DiskSpacePanel';
import JobsPanel from './JobsPanel';
import KnowledgeAlert from './KnowledgeAlert';
import MeshPanel from './MeshPanel';
import { ReflectionMark } from './Reflection';
import ServerRestartButton from './ServerRestartButton';
import styles from './Sidebar.module.css';
import UpdateNotice from './UpdateNotice';
import UpdatesPanel from './UpdatesPanel';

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
  /** Open the research map: the areas worked on, and a chat across several. */
  onOpenMap?: () => void;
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
  onOpenPermissions?: () => void;
  onOpenApiKeyManager?: () => void;
  onOpenWorkflowRunner?: () => void;
  chatListVersion?: number;
}

/**
 * The desktop's left rail: New Chat, the navigation commands, the projects
 * (picking one focuses the overview; each row has a "chat about this
 * project" shortcut), the recent chats with the sessions they spawned, and
 * the settings toolbar.
 */
const Sidebar: React.FC<SidebarProps> = ({
  openSessionId,
  onOpenOverview,
  onOpenDashboard,
  onOpenMap,
  onSelfImprovement,
  onScopedChat,
  activeProjectId,
  onNewChat,
  onLoadChat,
  onOpenWorkflowEditor,
  onOpenConnectionEditor,
  onOpenPersonaEditor,
  onOpenMcpEditor,
  onOpenPermissions,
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
  /** A refused project creation; kept apart so it never hides the chat list. */
  const [projectError, setProjectError] = useState<string | null>(null);
  const [isHistoryCollapsed, setIsHistoryCollapsed] = useState(true);
  const [titlingId, setTitlingId] = useState<string | null>(null);
  const [diskOpen, setDiskOpen] = useState(false);
  const [jobsOpen, setJobsOpen] = useState(false);
  const [meshOpen, setMeshOpen] = useState(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const { appearance } = useAppearance();
  /** Which root/child chats are expanded to reveal their spawned sessions. */
  const [expandedChats, setExpandedChats] = useState<Set<string>>(new Set());

  useEffect(() => {
    let mounted = true;
    setLoadingChats(true);
    setError(null);
    // Counted in top-level chats, so a chat's delegates never crowd other chats out.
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
      // Shown, not only logged: otherwise the click seems to do nothing.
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

  const handleCreateProject = async () => {
    const name = normalizeScopeName(
      typeof window !== 'undefined' && typeof window.prompt === 'function'
        ? window.prompt('Name the new project')
        : null,
    );
    if (!name) return;
    setProjectError(null);
    try {
      const created = await createProject(name);
      setProjects((prev) => [...prev.filter((p) => p.id !== created.id), created]);
      onOpenOverview?.(created.id);
    } catch (err) {
      setProjectError(err instanceof Error ? err.message : 'Failed to create project');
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
    { key: 'dashboard', icon: <Dashboard fontSize="small" />, label: 'Dashboard', onClick: () => onOpenDashboard?.() },
    { key: 'map', icon: <BubbleChart fontSize="small" />, label: 'Research map', onClick: () => onOpenMap?.() },
    { key: 'general-chat', icon: <Forum fontSize="small" />, label: 'General chat', onClick: () => onScopedChat?.({ projectId: GENERAL_PROJECT_ID, taskId: defaultTaskId(GENERAL_PROJECT_ID) }) },
    { key: 'workflow-runner', icon: <PlayArrow fontSize="small" />, label: 'Run Workflow', onClick: () => onOpenWorkflowRunner?.() },
    { key: 'jobs', icon: <Schedule fontSize="small" />, label: 'Scheduled jobs', onClick: () => setJobsOpen(true) },
    { key: 'self-improvement', icon: <AutoAwesome fontSize="small" />, label: 'Self-improvement', onClick: () => onSelfImprovement?.() },
  ];
  // Configuration: an icon toolbar pinned to the foot of the rail, named by tooltips.
  const toolCommands: Command[] = [
    { key: 'workflow-editor', icon: <Schema fontSize="small" />, label: 'Workflow Editor', onClick: () => onOpenWorkflowEditor?.() },
    { key: 'connections', icon: <SettingsEthernet fontSize="small" />, label: 'Connection Editor', onClick: () => onOpenConnectionEditor?.() },
    { key: 'personas', icon: <People fontSize="small" />, label: 'Persona Editor', onClick: () => onOpenPersonaEditor?.() },
    { key: 'mcp', icon: <Build fontSize="small" />, label: 'MCP Server Editor', onClick: () => onOpenMcpEditor?.() },
    { key: 'permissions', icon: <Security fontSize="small" />, label: 'Permission settings', onClick: () => onOpenPermissions?.() },
    { key: 'api-keys', icon: <VpnKey fontSize="small" />, label: 'API Key Manager', onClick: () => onOpenApiKeyManager?.() },
    { key: 'disk', icon: <Storage fontSize="small" />, label: 'Disk space', onClick: () => setDiskOpen(true) },
    { key: 'mesh', icon: <Hub fontSize="small" />, label: 'Mesh of instances', onClick: () => setMeshOpen(true) },
    { key: 'appearance', icon: <Palette fontSize="small" />, label: 'Appearance', onClick: () => setAppearanceOpen((open) => !open) },
    { key: 'updates', icon: <SystemUpdateAlt fontSize="small" />, label: 'Server updates', onClick: () => setUpdatesOpen(true) },
  ];

  // Render a chat row and, when it is expanded, its spawned children indented
  // beneath it. Returns a flat list of <li>s so they all live in one <ul>.
  const renderChatNodes = (
    nodes: Array<SessionTreeNode<ChatTreeItem>>,
    depth: number,
  ): React.ReactNode[] =>
    nodes.flatMap((node) => {
      const chat = node.item;
      const dateLabel = serverDate(chat.createdAt).toLocaleString(undefined, {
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
      {appearance.title !== appearance.defaultTitle && <div className={styles.brand} title={appearance.title}>{appearance.title}</div>}
      <div className={styles.topActions}>
        <ActionButton className={styles.newChatBtn} icon={<AddComment fontSize="small" />} label="New Chat" onClick={() => onNewChat?.()} />
        {onLoadChat && <CompletionBell openId={openSessionId} onOpen={onLoadChat} />}
        <DiskSpaceAlert onOpen={() => setDiskOpen(true)} />
        <KnowledgeAlert />
        <UpdateNotice onOpen={() => setUpdatesOpen(true)} />
      </div>
      {appearanceOpen && <AppearancePanel onClose={() => setAppearanceOpen(false)} />}
      {meshOpen && <MeshPanel onClose={() => setMeshOpen(false)} />}
      {updatesOpen && <UpdatesPanel onClose={() => setUpdatesOpen(false)} />}
      {jobsOpen && <JobsPanel onClose={() => setJobsOpen(false)} onOpenSession={onLoadChat ? (id) => { setJobsOpen(false); onLoadChat(id); } : undefined} />}
      {diskOpen && <DiskSpacePanel onClose={() => setDiskOpen(false)} onOpenSession={onLoadChat ? (id) => { setDiskOpen(false); onLoadChat(id); } : undefined} />}

      <nav className={styles.navList} aria-label="Commands">
        {navCommands.map((c) => (
          <ActionButton key={c.key} className={styles.navRow} icon={c.icon} label={c.label} onClick={c.onClick} />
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
          {projectError && <div className={styles.historyError} role="alert">{projectError}</div>}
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
          <ActionButton key={c.key} className={styles.commandButton} icon={c.icon} label={c.label} onClick={c.onClick} />
        ))}
        <ServerRestartButton />
      </div>
    </div>
  );
};

export default Sidebar;
