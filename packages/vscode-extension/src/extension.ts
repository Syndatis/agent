/**
 * Extension entry point: creates the server link, the four tree views and
 * every command, then keeps them in sync.
 *
 * Nothing here talks to the network directly — the ServerLink owns the
 * client and the panels/trees ask it for one.
 */
import * as vscode from 'vscode';

import type { ConnectionConfig, McpServerConfig, PersonaConfig } from './api/types';
import { showAgentStatus } from './commands/agent-login';
import { showArtifacts, showRecentDeliverables } from './commands/artifacts';
import {
  deleteEntry as deleteKnowledgeEntry,
  openEntry as openKnowledgeEntry,
  refileEntry as refileKnowledgeEntry,
  retireEntry as retireKnowledgeEntry,
  searchKnowledge,
  showConflicts as showKnowledgeConflicts,
  type KnowledgeCommandDeps,
} from './commands/knowledge';
import { newChat, runWorkflow } from './commands/launch';
import { restartServer } from './commands/server-restart';
import {
  browseFiles,
  changeConnection,
  changeModel,
  compactNow,
  editGoal,
  followupOn,
  reflectOn,
  resumeWorkflow,
  setWorkingDirectory,
  showDeliverables,
  showSessionActions,
  type SessionActionDeps,
  type SessionArg,
} from './commands/session-actions';
import {
  ScopeMemory,
  createProject,
  createTask,
  moveSession,
  remove as removeScope,
  rename as renameScope,
  setArchived,
  setProjectDirectory,
  type WorkspaceCommandDeps,
} from './commands/workspace';
import { DiskWatch, editDiskSettings, showDiskSpace, startCleanup } from './disk/disk-watch';
import { initLog, logError, logInfo, showError } from './log';
import { CompletionNotifier } from './notifications/completions';
import { FormPanel, type FormKind } from './panels/form-panel';
import { KnowledgePanel } from './panels/knowledge-panel';
import { SESSION_PANEL_VIEW_TYPE, SessionPanel } from './panels/session-panel';
import { SESSION_VIEW_ID, SessionViewProvider, setMode } from './panels/session-view';
import { ServerLink } from './server-link';
import {
  createConnectionsTree,
  createMcpServersTree,
  createPersonasTree,
  type ConfigItem,
} from './views/config-trees';
import {
  DashboardTreeProvider,
  openDashboardChat,
  pauseTask,
  resumeTask,
  taskStatusReport,
  type DashboardRow,
  type DashboardTaskItem,
} from './views/dashboard-tree';
import {
  KnowledgeTreeProvider,
  type KnowledgeEntryItem,
  type KnowledgeTreeRow,
} from './views/knowledge-tree';
import { SessionDragAndDropController } from './views/session-drag-drop';
import {
  ProjectItem,
  SessionsTreeProvider,
  TaskItem,
  type SessionItem,
} from './views/sessions-tree';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  initLog(context);
  // Opens on the lists; a session replaces them only once one is opened.
  await setMode('config');
  logInfo('Syndatis extension activating.');

  const link = new ServerLink(context);
  context.subscriptions.push(link);

  // `globalState`, not `workspaceState`: projects are not directories, so the
  // task a user is working through follows them between windows rather than
  // belonging to whichever folder happens to be open.
  const sessions = new SessionsTreeProvider(link, context.globalState);
  const scopeMemory = new ScopeMemory(context.globalState);
  const connections = createConnectionsTree(link);
  const personas = createPersonasTree(link);
  const mcpServers = createMcpServersTree(link);
  // Also globalState: the knowledge base is shared across every window, so the
  // history toggle belongs to the user rather than to the open folder.
  const knowledge = new KnowledgeTreeProvider(link, context.globalState);
  const dashboard = new DashboardTreeProvider(link);
  context.subscriptions.push(sessions, connections, personas, mcpServers, knowledge, dashboard);

  // The session surface in the side panel. Sessions open here by default;
  // the editor-area panel is the opt-in "give it its own window" surface.
  const sessionView = new SessionViewProvider(link, context.extensionUri);
  context.subscriptions.push(
    sessionView,
    vscode.window.registerWebviewViewProvider(SESSION_VIEW_ID, sessionView, {
      // The transcript is expensive to rebuild and keeps streaming while
      // the view is collapsed, so hold its DOM.
      webviewOptions: { retainContextWhenHidden: true },
    }),
    sessionView.onDidChangeStatus(() => sessions.refresh()),
  );

  const sessionsView = vscode.window.createTreeView('syndatis.sessions', {
    treeDataProvider: sessions,
    // Both are for dragging sessions between tasks: many, because the point of
    // the gesture is filing a handful at once.
    canSelectMany: true,
    dragAndDropController: new SessionDragAndDropController({
      client: () => link.client,
      placementOf: (id) => sessions.placementOf(id),
      refresh: () => sessions.refresh(),
    }),
  });
  sessions.attach(sessionsView);
  const knowledgeView = vscode.window.createTreeView<KnowledgeTreeRow>('syndatis.knowledge', {
    treeDataProvider: knowledge,
  });
  knowledge.attach(knowledgeView);
  const dashboardView = vscode.window.createTreeView<DashboardRow>('syndatis.dashboard', {
    treeDataProvider: dashboard,
  });
  dashboard.attach(dashboardView);

  /** The session on screen: the focused editor tab's, else the side panel's. */
  const currentSessionId = (): string | undefined => SessionPanel.activeSessionId() ?? sessionView.sessionId;

  // A warning in the status bar while a disk is low; "finished" notifications.
  const diskWatch = new DiskWatch(link);
  const completions = new CompletionNotifier(link, currentSessionId);
  context.subscriptions.push(
    sessionsView,
    knowledgeView,
    dashboardView,
    diskWatch,
    completions,
    vscode.window.createTreeView('syndatis.connections', { treeDataProvider: connections }),
    vscode.window.createTreeView('syndatis.personas', { treeDataProvider: personas }),
    vscode.window.createTreeView('syndatis.mcpServers', { treeDataProvider: mcpServers }),
  );

  // A panel that observes a status change knows before any poll would.
  context.subscriptions.push(SessionPanel.onDidChangeSessions(() => sessions.refresh()));

  const refreshAll = (): void => {
    sessions.refresh();
    connections.refresh();
    personas.refresh();
    mcpServers.refresh();
    knowledge.refresh();
    dashboard.refresh();
  };

  const register = (id: string, handler: (...args: never[]) => unknown): void => {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  };

  // ---- connection / setup ----

  register('syndatis.configureServer', () => link.configure());
  register('syndatis.setApiKey', () => link.setApiKey());
  register('syndatis.clearApiKey', () => link.clearApiKey());
  register('syndatis.refresh', refreshAll);

  // ---- sessions ----

  register('syndatis.newChat', () => newChat(link, scopeMemory));
  register('syndatis.runWorkflow', () => runWorkflow(link, { iterative: false }));
  register('syndatis.runIteratedWorkflow', () => runWorkflow(link, { iterative: true }));

  // ---- projects and tasks ----

  const workspace: WorkspaceCommandDeps = {
    link,
    refresh: () => sessions.refresh(),
    memory: scopeMemory,
  };

  register('syndatis.project.create', () => createProject(workspace));
  register('syndatis.project.rename', (item: ProjectItem) => renameScope(workspace, item));
  register('syndatis.project.archive', (item: ProjectItem) => setArchived(workspace, item, true));
  register('syndatis.project.unarchive', (item: ProjectItem) => setArchived(workspace, item, false));
  register('syndatis.project.delete', (item: ProjectItem) => removeScope(workspace, item));
  register('syndatis.project.setDirectory', (item: ProjectItem) => setProjectDirectory(workspace, item));
  register('syndatis.project.deliverables', (item?: ProjectItem) =>
    showRecentDeliverables(link, item ? { id: item.projectId, name: item.node.project.name } : undefined, context.globalState),
  );
  register('syndatis.scope.artifacts', (item?: ProjectItem | TaskItem) =>
    showArtifacts(
      link,
      item instanceof ProjectItem
        ? { projectId: item.projectId, title: item.node.project.name }
        : item instanceof TaskItem
          ? { taskId: item.taskId, title: `${item.projectName} / ${item.node.task.name}` }
          : { title: 'every project' },
    ),
  );

  register('syndatis.task.create', (item?: ProjectItem | TaskItem) => createTask(workspace, item));
  register('syndatis.task.rename', (item: TaskItem) => renameScope(workspace, item));
  register('syndatis.task.archive', (item: TaskItem) => setArchived(workspace, item, true));
  register('syndatis.task.unarchive', (item: TaskItem) => setArchived(workspace, item, false));
  register('syndatis.task.delete', (item: TaskItem) => removeScope(workspace, item));

  register('syndatis.session.move', (item: SessionItem) => moveSession(workspace, item));

  // ---- one session: from the webview header, its Actions menu, a Sessions row or the palette ----

  const sessionActions: SessionActionDeps = {
    link,
    currentSessionId,
    refreshSessions: () => sessions.refresh(),
  };
  type Extra = { goal?: unknown } | undefined;
  register('syndatis.session.actions', (arg: SessionArg, extra: Extra) => showSessionActions(sessionActions, arg, extra));
  register('syndatis.session.goal', (arg: SessionArg, extra: Extra) => editGoal(sessionActions, arg, extra));
  register('syndatis.session.changeConnection', (arg: SessionArg) => changeConnection(sessionActions, arg));
  register('syndatis.session.changeModel', (arg: SessionArg) => changeModel(sessionActions, arg));
  register('syndatis.session.setWorkingDirectory', (arg: SessionArg) => setWorkingDirectory(sessionActions, arg));
  register('syndatis.session.browseFiles', (arg: SessionArg) => browseFiles(sessionActions, arg));
  register('syndatis.session.resume', (arg: SessionArg) => resumeWorkflow(sessionActions, arg));
  register('syndatis.session.compact', (arg: SessionArg) => compactNow(sessionActions, arg));
  register('syndatis.session.reflect', (arg: SessionArg) => reflectOn(sessionActions, arg));
  register('syndatis.session.followup', (arg: SessionArg) => followupOn(sessionActions, arg));

  // ---- dashboard ----

  register('syndatis.dashboard.refresh', () => dashboard.refresh());
  register('syndatis.dashboard.openChat', () => openDashboardChat(link));
  register('syndatis.dashboard.pause', (item: DashboardTaskItem) => pauseTask(link, item, () => dashboard.refresh()));
  register('syndatis.dashboard.resume', (item: DashboardTaskItem) => resumeTask(link, item, () => dashboard.refresh(), { askNote: false }));
  register('syndatis.dashboard.resumeWithNote', (item: DashboardTaskItem) => resumeTask(link, item, () => dashboard.refresh(), { askNote: true }));
  register('syndatis.dashboard.status', (item: DashboardTaskItem) => taskStatusReport(link, item, () => dashboard.refresh()));

  // ---- disk space and the server ----

  register('syndatis.disk.show', () => showDiskSpace(link, diskWatch));
  register('syndatis.disk.cleanup', () => startCleanup(link, diskWatch));
  register('syndatis.disk.settings', () => editDiskSettings(link, diskWatch));
  register('syndatis.restartServer', () => restartServer(link, refreshAll));
  register('syndatis.artifacts', () => showArtifacts(link, { title: 'every project' }));

  // ---- knowledge base ----

  const knowledgeDeps: KnowledgeCommandDeps = {
    link,
    refresh: () => knowledge.refresh(),
    extensionUri: context.extensionUri,
  };

  register('syndatis.knowledge.refresh', () => knowledge.refresh());
  register('syndatis.knowledge.search', () => searchKnowledge(knowledgeDeps));
  register('syndatis.knowledge.conflicts', () => showKnowledgeConflicts(knowledgeDeps));
  register('syndatis.knowledge.openEntry', (arg: KnowledgeEntryItem | string) =>
    openKnowledgeEntry(knowledgeDeps, arg),
  );
  register('syndatis.knowledge.refile', (item: KnowledgeEntryItem) =>
    refileKnowledgeEntry(knowledgeDeps, item),
  );
  register('syndatis.knowledge.retire', (item: KnowledgeEntryItem) =>
    retireKnowledgeEntry(knowledgeDeps, item),
  );
  register('syndatis.knowledge.delete', (item: KnowledgeEntryItem) =>
    deleteKnowledgeEntry(knowledgeDeps, item),
  );

  register('syndatis.knowledge.toggleSuperseded', async () => {
    const on = await knowledge.toggleSuperseded();
    vscode.window.setStatusBarMessage(
      on
        ? 'Showing superseded entries — history, not current claims.'
        : 'Hiding superseded entries.',
      4_000,
    );
  });

  register('syndatis.workspace.toggleArchived', async () => {
    const on = await sessions.toggleArchived();
    vscode.window.setStatusBarMessage(
      on ? 'Showing archived projects and tasks.' : 'Hiding archived projects and tasks.',
      4_000,
    );
  });

  const sessionIdOf = (arg: SessionItem | string | undefined): string | undefined =>
    typeof arg === 'string' ? arg : arg?.snapshot?.id;

  register('syndatis.openSession', async (arg: SessionItem | string) => {
    const sessionId = sessionIdOf(arg);
    logInfo(`Opening session ${sessionId ?? '(none given)'}.`);
    if (!sessionId) return;
    if (!(await link.requireClient())) return;
    const where = vscode.workspace
      .getConfiguration('syndatis')
      .get<'sidebar' | 'editor'>('openSessionsIn', 'sidebar');
    if (where === 'editor') {
      // One live surface per session, as in Open in Editor below.
      if (sessionView.sessionId === sessionId) sessionView.clear();
      await SessionPanel.show(link, context.extensionUri, sessionId);
      return;
    }
    // Follow the setting even when an editor tab for this session exists.
    // Letting a stray tab win meant a click could land the transcript in a
    // surface the user wasn't looking at while the Chat tab sat empty —
    // and tabs outlive reloads, so one detach poisoned every later click.
    // A session lives on exactly one surface; this moves it back.
    SessionPanel.get(sessionId)?.dispose();
    await sessionView.show(sessionId);
  });

  // The two halves of the container each carry a button to the other; a
  // one-way switch would strand whichever half you are not looking at.
  register('syndatis.showConfig', async () => {
    await setMode('config');
    await vscode.commands.executeCommand('syndatis.sessions.focus');
  });

  register('syndatis.showSession', async () => {
    await sessionView.reveal();
  });

  register('syndatis.openSessionInEditor', async (arg: SessionItem | string) => {
    const sessionId = sessionIdOf(arg) ?? sessionView.sessionId;
    if (!sessionId) return;
    if (!(await link.requireClient())) return;
    // Moving, not copying: two live surfaces on one session would mean two
    // SSE subscriptions and two composers for the same run.
    if (sessionView.sessionId === sessionId) sessionView.clear();
    await SessionPanel.show(link, context.extensionUri, sessionId);
  });

  // From a running row, or from the palette: then the session on screen.
  register('syndatis.interruptSession', async (item?: SessionItem) => {
    const sessionId = item?.snapshot?.id ?? currentSessionId();
    if (!sessionId) {
      vscode.window.showInformationMessage('Open a session first: this stops the session on screen.');
      return;
    }
    const client = await link.requireClient();
    if (!client) return;
    try {
      await client.interruptSession(sessionId, 'Interrupted from the editor');
      sessions.refresh();
    } catch (err) {
      showError('interrupt the session', err);
    }
  });

  register('syndatis.renameSession', async (item: SessionItem) => {
    const client = link.client;
    if (!client || !item?.snapshot) return;
    const current = item.snapshot.title ?? '';
    const title = await vscode.window.showInputBox({
      title: 'Rename session',
      prompt: 'A name for this session',
      value: current,
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? undefined : 'A name is required.'),
    });
    if (title === undefined || title.trim() === current) return;
    try {
      await client.setChatTitle(item.snapshot.id, title.trim());
      sessions.refresh();
    } catch (err) {
      showError('rename the session', err);
    }
  });

  // A file the session's runs published (deliverable_publish), opened in the
  // browser: HTML rendered, PDF in its viewer, markdown as a page. The link
  // carries its own token; asExternalUri maps a loopback server onto an
  // address the browser can reach (code-server's port proxy).
  register('syndatis.openDeliverable', (arg: SessionArg) => showDeliverables(sessionActions, arg, context.globalState));

  register('syndatis.generateSessionTitle', async (item: SessionItem) => {
    const client = link.client;
    if (!client || !item?.snapshot) return;
    try {
      const title = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Generating a title…' },
        () => client.generateChatTitle(item.snapshot.id),
      );
      vscode.window.showInformationMessage(`Renamed to “${title}”.`);
      sessions.refresh();
    } catch (err) {
      showError('generate a title', err);
    }
  });

  register('syndatis.deleteSession', async (item: SessionItem) => {
    const client = link.client;
    if (!client || !item?.snapshot) return;
    const confirmed = await confirm(`Delete session “${item.label}”?`, 'Delete');
    if (!confirmed) return;
    try {
      await client.deleteSession(item.snapshot.id);
      SessionPanel.get(item.snapshot.id)?.dispose();
      // Deleted from its own Actions menu: the side panel must not keep showing it.
      if (sessionView.sessionId === item.snapshot.id) sessionView.clear();
      sessions.refresh();
    } catch (err) {
      showError('delete the session', err);
    }
  });

  // ---- config CRUD ----

  const openForm = (kind: FormKind, value?: ConnectionConfig | PersonaConfig | McpServerConfig) =>
    FormPanel.show({ link, extensionUri: context.extensionUri, kind, value, onSaved: refreshAll });

  register('syndatis.connection.create', () => openForm('connection'));
  register('syndatis.connection.edit', (item: ConfigItem<ConnectionConfig>) =>
    openForm('connection', item?.value),
  );
  register('syndatis.persona.create', () => openForm('persona'));
  register('syndatis.persona.edit', (item: ConfigItem<PersonaConfig>) =>
    openForm('persona', item?.value),
  );
  register('syndatis.mcpServer.create', () => openForm('mcpServer'));
  register('syndatis.mcpServer.edit', (item: ConfigItem<McpServerConfig>) =>
    openForm('mcpServer', item?.value),
  );

  for (const [command, active] of [['syndatis.connection.activate', true], ['syndatis.connection.deactivate', false]] as const) {
    register(command, async (item: ConfigItem<ConnectionConfig>) => {
      const client = link.client;
      if (!client || !item) return;
      try {
        await client.setConnectionActive(item.key, active);
        connections.refresh();
      } catch (err) {
        showError(`${active ? 'activate' : 'deactivate'} the connection`, err);
      }
    });
  }

  register('syndatis.connection.setDefault', async (item: ConfigItem<ConnectionConfig>) => {
    const client = link.client;
    if (!client || !item) return;
    try {
      await client.setDefaultConnectionId(item.key);
      connections.refresh();
    } catch (err) {
      showError('set the default connection', err);
    }
  });

  register('syndatis.connection.setDefaultNative', async (item: ConfigItem<ConnectionConfig>) => {
    const client = link.client;
    if (!client || !item) return;
    try {
      await client.setDefaultNativeConnectionId(item.key);
      connections.refresh();
    } catch (err) {
      showError('set the default native connection', err);
    }
  });

  register('syndatis.connection.unsetDefaultNative', async () => {
    const client = link.client;
    if (!client) return;
    try {
      await client.setDefaultNativeConnectionId(null);
      connections.refresh();
    } catch (err) {
      showError('clear the default native connection', err);
    }
  });

  register('syndatis.connection.duplicate', (item: ConfigItem<ConnectionConfig>) =>
    duplicate(item, 'connection', (id, name) => link.client!.duplicateConnection(id, name), refreshAll),
  );
  register('syndatis.connection.agentStatus', (item: ConfigItem<ConnectionConfig>) => showAgentStatus(link, item?.value));
  register('syndatis.persona.duplicate', (item: ConfigItem<PersonaConfig>) =>
    duplicate(item, 'persona', (id, name) => link.client!.duplicatePersona(id, name), refreshAll),
  );
  register('syndatis.mcpServer.duplicate', (item: ConfigItem<McpServerConfig>) =>
    duplicate(item, 'MCP server', (id, name) => link.client!.duplicateMcpServer(id, name), refreshAll),
  );

  register('syndatis.connection.delete', (item: ConfigItem<ConnectionConfig>) =>
    remove(item, 'connection', (id) => link.client!.deleteConnection(id), refreshAll),
  );
  register('syndatis.persona.delete', (item: ConfigItem<PersonaConfig>) =>
    remove(item, 'persona', (id) => link.client!.deletePersona(id), refreshAll),
  );
  register('syndatis.mcpServer.delete', (item: ConfigItem<McpServerConfig>) =>
    remove(item, 'MCP server', (id) => link.client!.deleteMcpServer(id), refreshAll),
  );

  // ---- panel restoration ----

  context.subscriptions.push(
    vscode.window.registerWebviewPanelSerializer(SESSION_PANEL_VIEW_TYPE, {
      async deserializeWebviewPanel(
        panel: vscode.WebviewPanel,
        state: { sessionId?: string },
      ): Promise<void> {
        // The link may not be up yet on a cold reload; wait for it before
        // reviving so the panel can immediately fetch its snapshot.
        if (!link.client) await link.connect();
        SessionPanel.revive(panel, link, context.extensionUri, {
          sessionId: state?.sessionId ?? '',
        });
      },
    }),
  );

  context.subscriptions.push(
    new vscode.Disposable(() => {
      SessionPanel.disposeAll();
      FormPanel.disposeAll();
      KnowledgePanel.disposeAll();
    }),
  );

  // Deliberately NOT awaited. A stalled connect (a wedged SecretStorage RPC, an
  // unreachable server) would otherwise hang activation itself, leaving the
  // extension stuck on "Activating …" with no views, no commands and no way to
  // recover. The trees bring the link up lazily via ensureClient(), so nothing
  // below activation needs it to be established first.
  const connectStartedAt = Date.now();
  void link
    .connect()
    .then((state) => {
      logInfo(`Initial connect settled after ${Date.now() - connectStartedAt}ms: ${state.status}`);
      if (state.status === 'unconfigured') void promptFirstRun(link);
    })
    .catch((err) => logError(`Initial connect threw after ${Date.now() - connectStartedAt}ms`, err));

  logInfo('Activation complete (initial connect continues in the background).');
}

export function deactivate(): void {
  SessionPanel.disposeAll();
  FormPanel.disposeAll();
  KnowledgePanel.disposeAll();
}

// ---- helpers ----

async function promptFirstRun(link: ServerLink): Promise<void> {
  const pick = await vscode.window.showInformationMessage(
    'Syndatis is not connected to a server yet.',
    'Configure now',
    'Later',
  );
  if (pick === 'Configure now') await link.configure();
}

async function duplicate<T>(
  item: ConfigItem<T> | undefined,
  noun: string,
  run: (id: string, newName?: string) => Promise<unknown>,
  onDone: () => void,
): Promise<void> {
  if (!item) return;
  const newName = await vscode.window.showInputBox({
    title: `Duplicate ${noun}`,
    prompt: 'Name for the copy',
    value: `${String(item.label ?? item.key)} copy`,
    ignoreFocusOut: true,
  });
  if (newName === undefined) return;
  try {
    await run(item.key, newName.trim() || undefined);
    onDone();
  } catch (err) {
    showError(`duplicate the ${noun}`, err);
  }
}

async function remove<T>(
  item: ConfigItem<T> | undefined,
  noun: string,
  run: (id: string) => Promise<void>,
  onDone: () => void,
): Promise<void> {
  if (!item) return;
  const confirmed = await confirm(`Delete ${noun} “${String(item.label ?? item.key)}”?`, 'Delete');
  if (!confirmed) return;
  try {
    await run(item.key);
    onDone();
  } catch (err) {
    showError(`delete the ${noun}`, err);
  }
}

async function confirm(message: string, action: string): Promise<boolean> {
  const pick = await vscode.window.showWarningMessage(
    message,
    { modal: true, detail: 'This cannot be undone.' },
    action,
  );
  return pick === action;
}
