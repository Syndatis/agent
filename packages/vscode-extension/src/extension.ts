/**
 * Extension entry point: creates the server link, the four tree views and
 * every command, then keeps them in sync.
 *
 * Nothing here talks to the network directly — the ServerLink owns the
 * client and the panels/trees ask it for one.
 */
import * as vscode from 'vscode';

import type { ConnectionConfig, McpServerConfig, PersonaConfig } from './api/types';
import { newChat, runWorkflow } from './commands/launch';
import { initLog, logError, logInfo } from './log';
import { FormPanel, type FormKind } from './panels/form-panel';
import { SESSION_PANEL_VIEW_TYPE, SessionPanel } from './panels/session-panel';
import { SESSION_VIEW_ID, SessionViewProvider, setMode } from './panels/session-view';
import { ServerLink } from './server-link';
import {
  createConnectionsTree,
  createMcpServersTree,
  createPersonasTree,
  type ConfigItem,
} from './views/config-trees';
import { SessionsTreeProvider, type SessionItem } from './views/sessions-tree';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  initLog(context);
  // Opens on the lists; a session replaces them only once one is opened.
  await setMode('config');
  logInfo('Syndatis extension activating.');

  const link = new ServerLink(context);
  context.subscriptions.push(link);

  const sessions = new SessionsTreeProvider(link);
  const connections = createConnectionsTree(link);
  const personas = createPersonasTree(link);
  const mcpServers = createMcpServersTree(link);
  context.subscriptions.push(sessions, connections, personas, mcpServers);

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
  });
  sessions.attach(sessionsView);
  context.subscriptions.push(
    sessionsView,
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
  };

  const register = (id: string, handler: (...args: never[]) => unknown): void => {
    context.subscriptions.push(vscode.commands.registerCommand(id, handler));
  };

  // ---- connection / setup ----

  register('syndatis.configureServer', () => link.configure());
  register('syndatis.setApiKey', () => link.setApiKey());
  register('syndatis.refresh', refreshAll);

  // ---- sessions ----

  register('syndatis.newChat', () => newChat(link));
  register('syndatis.runWorkflow', () => runWorkflow(link, { iterative: false }));
  register('syndatis.runIteratedWorkflow', () => runWorkflow(link, { iterative: true }));

  const sessionIdOf = (arg: SessionItem | string | undefined): string | undefined =>
    typeof arg === 'string' ? arg : arg?.snapshot?.id;

  register('syndatis.openSession', async (arg: SessionItem | string) => {
    const sessionId = sessionIdOf(arg);
    // Session rows carry `arguments`, so Theia rewrites their click command to
    // `theia_safe_cmd_<n>` and re-dispatches here. If a resume click reports
    // "no active handlers" for that id, this line never appears — which tells
    // us the failure is in Theia's safe-command indirection, not in us.
    logInfo(`openSession invoked (arg=${typeof arg}, sessionId=${sessionId ?? 'none'}).`);
    if (!sessionId) return;
    if (!(await link.requireClient())) return;
    const where = vscode.workspace
      .getConfiguration('syndatis')
      .get<'sidebar' | 'editor'>('openSessionsIn', 'sidebar');
    if (where === 'editor') {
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

  register('syndatis.interruptSession', async (item: SessionItem) => {
    const client = link.client;
    if (!client || !item?.snapshot) return;
    try {
      await client.interruptSession(item.snapshot.id, 'Interrupted from the editor');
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
      await client.renameChat(item.snapshot.id, title.trim());
      sessions.refresh();
    } catch (err) {
      showError('rename the session', err);
    }
  });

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

  register('syndatis.connection.duplicate', (item: ConfigItem<ConnectionConfig>) =>
    duplicate(item, 'connection', (id, name) => link.client!.duplicateConnection(id, name), refreshAll),
  );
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

function showError(action: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  vscode.window.showErrorMessage(`Syndatis: could not ${action} — ${detail}`);
}
