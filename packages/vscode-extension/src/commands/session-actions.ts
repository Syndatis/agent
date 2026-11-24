/**
 * What can be done to one session beyond sending it a message: its goal, its
 * connection, the model and effort of a Claude Code / Codex chat, its working
 * directory, its files, its deliverables, resuming a workflow run.
 *
 * Each action is a command taking the session's id (or its Sessions row), so
 * the webview's header, its "Actions" menu, the Sessions view and the command
 * palette all run the same code. Without an argument a command acts on the
 * session on screen (the active editor tab, else the side panel).
 *
 * The decisions (what a session offers, which goal moves are open, what a
 * model change sends) are pure functions below the commands, for testing.
 */
import { goalDescription, goalMoves, type ChatGoal, type CodingProvider, type ExecutorModelCatalog, type GoalMove, type GoalState } from '@syndatis-agent/session-view';
import * as vscode from 'vscode';

import type { ReflectionSummary, SyndatisClient } from '../api/client';
import type { SessionSnapshot } from '../api/types';
import { logInfo } from '../log';
import { SessionRuntime } from '../panels/session-runtime';
import type { ServerLink } from '../server-link';
import { isTextProvider } from '../views/config-trees';

import { pickSort, rememberedSort, rememberSort, sortDeliverables, sortRow } from './deliverable-sort';
import { browseSessionFiles, pickDirectory } from './server-files';

// ---- what a session offers -------------------------------------------------

export interface SessionFacts {
  id: string;
  type: SessionSnapshot['type'];
  status: string;
  title: string;
  /** `claude-code` or `codex` for a chat that drives a CLI. */
  external?: string;
  /** No session started it. Only a top-level chat can carry a goal. */
  topLevel: boolean;
  connectionId?: string;
  model?: string;
  effort?: string;
  projectDirectory?: string;
  goal: ChatGoal | null;
  /** A reflection chat: the session it reflects on. */
  reflectionOf?: { id: string; title: string };
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export function sessionFacts(snapshot: SessionSnapshot): SessionFacts {
  const meta = (snapshot.metadata ?? {}) as Record<string, unknown>;
  const goal = meta.goal && typeof meta.goal === 'object' ? (meta.goal as ChatGoal) : null;
  const reflection = meta.reflectionOf as { id?: unknown; title?: unknown } | undefined;
  const reflectionOf = reflection && str(reflection.id) ? { id: str(reflection.id)!, title: str(reflection.title) ?? '' } : undefined;
  return {
    id: snapshot.id,
    type: snapshot.type,
    status: snapshot.status,
    title: snapshot.title?.trim() || snapshot.id,
    external: str(meta.externalProvider),
    topLevel: !str(meta.parentSessionId),
    connectionId: str(meta.connectionId),
    model: str(meta.model),
    effort: str(meta.effort),
    projectDirectory: str(meta.projectDirectory),
    goal,
    ...(reflectionOf ? { reflectionOf } : {}),
  };
}

export interface SessionCapabilities {
  goal: boolean;
  changeConnection: boolean;
  changeModel: boolean;
  workingDirectory: boolean;
  browseFiles: boolean;
  deliverables: boolean;
  resume: boolean;
  compact: boolean;
  /** Open a reflection chat on it: any session but a reflection itself (a run can be read, not nudged). */
  reflect: boolean;
}

const LIVE = new Set(['running', 'waiting-input']);

export function sessionCapabilities(facts: SessionFacts): SessionCapabilities {
  const chat = facts.type === 'chat';
  const native = chat && !facts.external;
  return {
    // On a Claude Code or Codex chat the goal is the CLI's own /goal.
    goal: chat && facts.topLevel && (native || !!goalAgent(facts)),
    // A chat with history of its own cannot move onto a CLI, nor off one.
    changeConnection: native,
    changeModel: chat && (facts.external === 'claude-code' || facts.external === 'codex'),
    workingDirectory: native,
    browseFiles: !!facts.projectDirectory,
    deliverables: chat,
    // The server refuses a completed or a running run; the button says so rather than failing.
    resume: facts.type === 'workflow' && !LIVE.has(facts.status) && facts.status !== 'completed',
    compact: native,
    reflect: !facts.reflectionOf,
  };
}

export interface SessionActionItem {
  command: string;
  label: string;
  description?: string;
}

/** The "Actions" menu of a session, in the order it is offered. */
export function sessionActionItems(facts: SessionFacts, caps: SessionCapabilities = sessionCapabilities(facts)): SessionActionItem[] {
  const items: SessionActionItem[] = [];
  if (caps.resume) items.push({ command: 'syndatis.session.resume', label: '$(debug-continue) Resume Workflow', description: `from where it stopped (${facts.status})` });
  if (caps.goal) {
    items.push({
      command: 'syndatis.session.goal',
      label: facts.goal ? '$(target) Goal…' : '$(target) Set a Goal…',
      description: facts.goal ? `${goalStateLabel(facts.goal)}: ${facts.goal.text}` : 'something the chat keeps working toward',
    });
  }
  if (caps.changeConnection) items.push({ command: 'syndatis.session.changeConnection', label: '$(plug) Change Connection…', description: facts.connectionId ? `on ${facts.connectionId}${facts.model ? ` · ${facts.model}` : ''}` : undefined });
  if (caps.changeModel) items.push({ command: 'syndatis.session.changeModel', label: '$(settings) Change Model and Effort…', description: [agentName(facts.external), facts.model, facts.effort].filter(Boolean).join(' · ') });
  if (caps.workingDirectory) items.push({ command: 'syndatis.session.setWorkingDirectory', label: '$(folder) Change Working Directory…', description: facts.projectDirectory });
  if (caps.browseFiles) items.push({ command: 'syndatis.session.browseFiles', label: '$(files) Browse Files…', description: facts.projectDirectory });
  if (caps.deliverables) items.push({ command: 'syndatis.openDeliverable', label: '$(file-media) Deliverables…', description: 'files its runs published for you' });
  if (caps.compact) items.push({ command: 'syndatis.session.compact', label: '$(fold) Compact Context Now' });
  if (caps.reflect) items.push({ command: 'syndatis.session.reflect', label: '$(mirror) Reflect…', description: 'a chat that reads this session and can nudge it' });
  items.push(
    { command: 'syndatis.renameSession', label: '$(edit) Rename…' },
    { command: 'syndatis.generateSessionTitle', label: '$(sparkle) Generate Title from Transcript' },
    { command: 'syndatis.session.move', label: '$(arrow-right) Move to Another Task…' },
    { command: 'syndatis.openSessionInEditor', label: '$(link-external) Open in Editor Tab' },
    { command: 'syndatis.deleteSession', label: '$(trash) Delete…' },
  );
  return items;
}

/** The CLI behind an agent connection, as the user knows it. */
export function agentName(provider: string | undefined): string {
  return provider === 'claude-code' ? 'Claude Code' : provider === 'codex' ? 'Codex' : provider ?? '';
}

/** An effort level as the pickers name it. */
export function effortLabel(effort: string): string {
  return effort === 'xhigh' ? 'Extra high' : effort.charAt(0).toUpperCase() + effort.slice(1);
}

// ---- goals -----------------------------------------------------------------

// The moves open from a goal's state are session-view's `goalMoves`, as the desktop's goal panel offers them.
export { goalMoves, type GoalMove };

/** "on hold" for a goal whose chat was stopped, else its state. */
export function goalStateLabel(goal: Pick<ChatGoal, 'state' | 'stoppedAt'>): string {
  return goal.state === 'on' && goal.stoppedAt ? 'on hold' : goal.state;
}

/** The CLI whose own /goal a chat's goal is: Claude Code or Codex; undefined for a native chat. */
export function goalAgent(facts: Pick<SessionFacts, 'external'>): CodingProvider | undefined {
  return facts.external === 'claude-code' || facts.external === 'codex' ? facts.external : undefined;
}

const GOAL_MOVE_LABELS: Record<GoalMove, string> = {
  start: '$(play) Start a goal…',
  edit: '$(edit) Change the goal text…',
  on: '$(debug-continue) Turn the goal back on',
  paused: '$(debug-pause) Pause',
  realized: '$(check) Mark realized',
  aborted: '$(circle-slash) Abort',
  off: '$(clear-all) Clear the goal',
};

// ---- CLI model and effort --------------------------------------------------

/** The efforts a model offers: its own, else the catalog's. */
export function effortsFor(catalog: ExecutorModelCatalog | null, model: string | undefined): string[] {
  const chosen = catalog?.models.find((m) => m.id === model);
  return chosen?.efforts ?? catalog?.efforts ?? [];
}

/**
 * What to send for a model or effort change: only what changed, `null` to put
 * one back to its default. A model change always names the effort, since the
 * server drops the old effort when a model changes and none is named.
 * Undefined when nothing changed.
 */
export function agentSettingsChange(
  current: { model?: string; effort?: string },
  next: { model?: string; effort?: string },
): { model?: string | null; effort?: string | null } | undefined {
  const model = next.model?.trim() || undefined;
  const effort = next.effort || undefined;
  const modelChanged = model !== current.model;
  const effortChanged = effort !== current.effort;
  if (!modelChanged && !effortChanged) return undefined;
  return {
    ...(modelChanged ? { model: model ?? null } : {}),
    ...(modelChanged || effortChanged ? { effort: effort ?? null } : {}),
  };
}

// ---- the commands ----------------------------------------------------------

export interface SessionActionDeps {
  link: ServerLink;
  /** The session on screen: the active editor tab's, else the side panel's. */
  currentSessionId: () => string | undefined;
  refreshSessions: () => void;
}

/** A command's argument: a session id, a Sessions row, or nothing (the session on screen). */
export type SessionArg = string | { snapshot?: { id: string } } | undefined;

export function sessionIdOf(arg: SessionArg): string | undefined {
  return typeof arg === 'string' ? arg : arg?.snapshot?.id;
}

interface Resolved {
  client: SyndatisClient;
  snapshot: SessionSnapshot;
  facts: SessionFacts;
  caps: SessionCapabilities;
}

async function resolve(deps: SessionActionDeps, arg: SessionArg): Promise<Resolved | undefined> {
  const id = sessionIdOf(arg) ?? deps.currentSessionId();
  if (!id) {
    vscode.window.showInformationMessage('Open a session first: this acts on the session on screen.');
    return undefined;
  }
  const client = await deps.link.requireClient();
  if (!client) return undefined;
  try {
    const snapshot = await client.getSession(id);
    const facts = sessionFacts(snapshot);
    return { client, snapshot, facts, caps: sessionCapabilities(facts) };
  } catch (err) {
    showError('read the session', err);
    return undefined;
  }
}

/** The session's actions as a menu; the pick runs its command on the session. */
export async function showSessionActions(deps: SessionActionDeps, arg: SessionArg, extra?: { goal?: unknown }): Promise<void> {
  const s = await resolve(deps, arg);
  if (!s) return;
  const facts = extra && extra.goal !== undefined ? { ...s.facts, goal: (extra.goal as ChatGoal | null) ?? null } : s.facts;
  const picked = await vscode.window.showQuickPick(sessionActionItems(facts, s.caps), {
    title: facts.title,
    placeHolder: `${facts.type}${facts.external ? ` on ${agentName(facts.external)}` : ''} · ${facts.status}`,
    matchOnDescription: true,
  });
  if (!picked) return;
  // Shaped like a Sessions row: the commands written for one read its label
  // and snapshot, and the rest take its id from it.
  const row = { snapshot: s.snapshot, label: facts.title };
  await vscode.commands.executeCommand(picked.command, row, { goal: facts.goal });
}

export async function editGoal(deps: SessionActionDeps, arg: SessionArg, extra?: { goal?: unknown }): Promise<void> {
  const s = await resolve(deps, arg);
  if (!s) return;
  if (!s.caps.goal) {
    vscode.window.showInformationMessage('Only a top-level chat can carry a goal.');
    return;
  }
  const goal = extra && extra.goal !== undefined ? ((extra.goal as ChatGoal | null) ?? null) : s.facts.goal;
  const agent = goalAgent(s.facts);
  const move = await vscode.window.showQuickPick(
    goalMoves(goal, agent).map((m) => ({ label: GOAL_MOVE_LABELS[m], move: m })),
    {
      title: goal ? `Goal · ${goalStateLabel(goal)}` : 'Goal',
      placeHolder: goal ? goal.text : goalDescription(agent),
    },
  );
  if (!move) return;
  let change: { state: GoalState | 'off'; text?: string };
  if (move.move === 'start' || move.move === 'edit' || (move.move === 'on' && goal)) {
    const text = await vscode.window.showInputBox({
      title: move.move === 'start' ? 'Start a goal' : 'Goal',
      prompt: 'What this chat should achieve, and how you will know it has',
      value: goal?.text ?? '',
      ignoreFocusOut: true,
      validateInput: (v) => (v.trim() ? (v.length > 4000 ? 'At most 4,000 characters.' : undefined) : 'A goal needs some text.'),
    });
    if (text === undefined) return;
    change = { state: 'on', ...(text.trim() !== goal?.text ? { text: text.trim() } : {}) };
  } else {
    change = { state: move.move as GoalState | 'off' };
  }
  try {
    const next = await s.client.setSessionGoal(s.facts.id, change);
    vscode.window.setStatusBarMessage(next ? `Goal ${goalStateLabel(next)}.` : 'Goal cleared.', 4000);
  } catch (err) {
    showError('change the goal', err);
  }
}

export async function changeConnection(deps: SessionActionDeps, arg: SessionArg): Promise<void> {
  const s = await resolve(deps, arg);
  if (!s) return;
  if (!s.caps.changeConnection) {
    vscode.window.showInformationMessage(
      s.caps.changeModel
        ? 'This chat runs a CLI: change its model and effort instead.'
        : 'Only a chat on a model connection can be moved to another connection.',
    );
    return;
  }
  const connections = (await s.client.getConnections()).filter((c) => c.active !== false && isTextProvider(c.provider));
  if (connections.length === 0) {
    vscode.window.showWarningMessage('No active model connection to move the chat to.');
    return;
  }
  const target = await vscode.window.showQuickPick(
    connections.map((c) => ({
      label: `$(plug) ${c.name || c.id}`,
      description: [c.provider, c.model].filter(Boolean).join(' · '),
      detail: c.id === s.facts.connectionId ? 'current' : undefined,
      connection: c,
    })),
    { title: `Move “${s.facts.title}”`, placeHolder: 'Which connection should it run on?', matchOnDescription: true },
  );
  if (!target) return;
  const model = await vscode.window.showInputBox({
    title: 'Model',
    prompt: 'Leave empty for the connection’s own model',
    placeHolder: target.connection.model ? `Connection default · ${target.connection.model}` : 'Connection default',
    ignoreFocusOut: true,
  });
  if (model === undefined) return;
  if (target.connection.id === s.facts.connectionId && !model.trim()) {
    vscode.window.setStatusBarMessage('Nothing changed: it already runs there.', 4000);
    return;
  }
  const running = LIVE.has(s.facts.status);
  let note: string | undefined;
  if (running) {
    note = await vscode.window.showInputBox({
      title: 'Note for the chat (optional)',
      prompt: 'Its running turn is stopped and it carries on on the new connection. Why it moved, or what to do next:',
      ignoreFocusOut: true,
    });
    if (note === undefined) return;
  }
  try {
    const result = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: running ? 'Stopping the turn and moving the chat…' : 'Moving the chat…' },
      () => s.client.switchSessionConnection(s.facts.id, target.connection.id, { model: model.trim() || undefined, note: note?.trim() || undefined }),
    );
    vscode.window.setStatusBarMessage(
      `Moved to ${target.connection.name || target.connection.id}${result.model ? ` · ${result.model}` : ''}${result.continued ? '; it carries on there.' : '.'}`,
      5000,
    );
    await SessionRuntime.refreshSnapshot(s.facts.id);
    deps.refreshSessions();
  } catch (err) {
    showError('move the chat', err);
  }
}

const CUSTOM_MODEL = '\u0000custom';

export async function changeModel(deps: SessionActionDeps, arg: SessionArg): Promise<void> {
  const s = await resolve(deps, arg);
  if (!s) return;
  if (!s.caps.changeModel || (s.facts.external !== 'claude-code' && s.facts.external !== 'codex')) {
    vscode.window.showInformationMessage('Only a Claude Code or Codex chat has a model and effort to change here.');
    return;
  }
  const provider = s.facts.external;
  const catalog = await s.client.getExecutorModels(provider, s.facts.connectionId).catch((err: unknown) => {
    logInfo(`Model catalog of ${provider} failed: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  });
  const current = { model: s.facts.model, effort: s.facts.effort };
  const listed = (id: string | undefined) => !!id && !!catalog?.models.some((m) => m.id === id);
  const modelPick = await vscode.window.showQuickPick(
    [
      { label: 'CLI default', description: catalog?.defaultModel, value: '' },
      ...(current.model && !listed(current.model) ? [{ label: current.model, description: 'current', value: current.model }] : []),
      ...(catalog?.models ?? []).map((m) => ({ label: m.name, description: [m.id !== m.name ? m.id : undefined, m.id === current.model ? 'current' : undefined].filter(Boolean).join(' · '), value: m.id })),
      { label: '$(edit) Custom model ID…', description: undefined, value: CUSTOM_MODEL },
    ],
    { title: `Model · ${agentName(provider)}`, placeHolder: catalog?.warning ?? 'The change applies from the next turn.' },
  );
  if (!modelPick) return;
  let model = modelPick.value;
  if (model === CUSTOM_MODEL) {
    const typed = await vscode.window.showInputBox({ title: 'Custom model ID', prompt: `The exact model ID ${agentName(provider)} accepts`, value: current.model ?? '', ignoreFocusOut: true });
    if (typed === undefined || !typed.trim()) return;
    model = typed.trim();
  }
  let effort = model === current.model ? current.effort : undefined;
  const efforts = effortsFor(catalog, model || undefined);
  if (efforts.length > 0) {
    const chosen = catalog?.models.find((m) => m.id === model);
    const effortPick = await vscode.window.showQuickPick(
      [
        { label: chosen?.defaultEffort ? `Model default · ${chosen.defaultEffort}` : 'Model default', value: '' },
        ...efforts.map((e) => ({ label: effortLabel(e), description: e === current.effort && model === current.model ? 'current' : undefined, value: e })),
      ],
      { title: `Effort · ${modelPick.label}` },
    );
    if (!effortPick) return;
    effort = effortPick.value || undefined;
  } else {
    effort = undefined;
  }
  const change = agentSettingsChange(current, { model, effort });
  if (!change) {
    vscode.window.setStatusBarMessage('Nothing changed.', 3000);
    return;
  }
  try {
    const result = await s.client.switchSessionConnection(s.facts.id, undefined, change);
    vscode.window.setStatusBarMessage(
      `Runs on ${[agentName(provider), result.model, result.effort].filter(Boolean).join(' · ')} from its next turn.`,
      5000,
    );
    await SessionRuntime.refreshSnapshot(s.facts.id);
  } catch (err) {
    showError('change the model', err);
  }
}

export async function setWorkingDirectory(deps: SessionActionDeps, arg: SessionArg): Promise<void> {
  const s = await resolve(deps, arg);
  if (!s) return;
  if (!s.caps.workingDirectory) {
    vscode.window.showInformationMessage('Only a chat on a model connection has a working directory to change here.');
    return;
  }
  const directory = await pickDirectory(s.client, {
    title: `Working directory of “${s.facts.title}”`,
    current: s.facts.projectDirectory,
  });
  if (!directory || directory === s.facts.projectDirectory) return;
  try {
    const saved = await s.client.setSessionWorkingDirectory(s.facts.id, directory);
    vscode.window.setStatusBarMessage(`Working directory: ${saved}. Applies from the next message.`, 5000);
    await SessionRuntime.refreshSnapshot(s.facts.id);
    deps.refreshSessions();
  } catch (err) {
    showError('change the working directory', err);
  }
}

export async function browseFiles(deps: SessionActionDeps, arg: SessionArg): Promise<void> {
  const s = await resolve(deps, arg);
  if (!s) return;
  if (!s.facts.projectDirectory) {
    vscode.window.showInformationMessage('This session has no working directory to browse.');
    return;
  }
  await browseSessionFiles(s.client, s.facts.id, s.facts.projectDirectory);
}

export async function resumeWorkflow(deps: SessionActionDeps, arg: SessionArg): Promise<void> {
  const s = await resolve(deps, arg);
  if (!s) return;
  if (!s.caps.resume) {
    vscode.window.showInformationMessage(
      s.facts.type !== 'workflow'
        ? 'Only a workflow run can be resumed.'
        : s.facts.status === 'completed'
          ? 'A completed workflow run cannot be resumed.'
          : 'The run is still going.',
    );
    return;
  }
  try {
    await s.client.resumeSession(s.facts.id);
    vscode.window.setStatusBarMessage(`Resumed “${s.facts.title}”.`, 4000);
    deps.refreshSessions();
  } catch (err) {
    showError('resume the workflow', err);
  }
}

export async function compactNow(deps: SessionActionDeps, arg: SessionArg): Promise<void> {
  const s = await resolve(deps, arg);
  if (!s) return;
  try {
    const result = await s.client.compactSession(s.facts.id);
    vscode.window.showInformationMessage(result.message);
  } catch (err) {
    showError('compact the context', err);
  }
}

/** A pick in the Reflect menu: an existing reflection to open, or a new one (no id). */
export interface ReflectionPick {
  label: string;
  description?: string;
  id?: string;
}

/** What Reflect offers on a session that has reflections: a new one first, then the latest few. */
export function reflectionPicks(reflections: ReflectionSummary[]): ReflectionPick[] {
  return [
    { label: '$(add) New Reflection', description: 'open another chat on this session' },
    ...reflections.slice(0, 5).map((r) => ({ label: `$(mirror) Open ${r.title}`, description: r.status, id: r.id })),
  ];
}

/**
 * Open a reflection chat on a session: one that reads its status and whole
 * history and can nudge it while it runs (a workflow run can be read, not
 * nudged). A session with reflections offers the latest ones first.
 */
export async function reflectOn(deps: SessionActionDeps, arg: SessionArg): Promise<void> {
  const s = await resolve(deps, arg);
  if (!s) return;
  if (!s.caps.reflect) {
    vscode.window.showInformationMessage('This is a reflection chat already: reflect on the session it reflects on instead.');
    return;
  }
  // A server without reflections lists none; creating one says why it failed.
  const existing = await s.client.listReflections(s.facts.id).catch(() => [] as ReflectionSummary[]);
  let id: string | undefined;
  if (existing.length > 0) {
    const pick = await vscode.window.showQuickPick(reflectionPicks(existing), {
      title: `Reflections on “${s.facts.title}”`,
      placeHolder: 'Open a reflection, or start a new one',
    });
    if (!pick) return;
    id = pick.id;
  }
  try {
    if (!id) {
      id = await s.client.reflectOnSession(s.facts.id);
      deps.refreshSessions();
      await SessionRuntime.refreshReflections(s.facts.id);
    }
    await vscode.commands.executeCommand('syndatis.openSessionInEditor', id);
  } catch (err) {
    showError('open a reflection', err);
  }
}

/** A file a session's runs published, opened in the browser; the link carries its own credential. */
/**
 * A session's deliverables, newest first unless the user sorted them
 * otherwise (the sort row; `memory` keeps the choice). Typing filters.
 */
export async function showDeliverables(deps: SessionActionDeps, arg: SessionArg, memory?: vscode.Memento): Promise<void> {
  const id = sessionIdOf(arg) ?? deps.currentSessionId();
  const client = await deps.link.requireClient();
  if (!client || !id) return;
  try {
    const list = await client.listDeliverables(id);
    type Pick = vscode.QuickPickItem & { href?: string };
    let sort = rememberedSort(memory, 'session');
    for (;;) {
      const picks: Pick[] = [
        { label: '$(folder-opened) All deliverables', description: list.folder, href: list.folderHref },
        ...(list.entries.length > 1 ? [sortRow(sort)] : []),
        ...sortDeliverables(list.entries, sort).map((e) => ({
          label: e.path,
          description: `${formatSize(e.size)} · ${new Date(e.modified).toLocaleString()}`,
          href: e.href,
        })),
      ];
      const choice = await vscode.window.showQuickPick(picks, {
        title: list.entries.length ? 'Open a deliverable in the browser' : 'Nothing published yet: open the (empty) folder?',
        placeHolder: list.entries.length ? 'Type to filter' : undefined,
        matchOnDescription: true,
      });
      if (!choice) return;
      if (choice.href !== undefined) {
        await openLink(client.linkUrl(choice.href));
        return;
      }
      const next = await pickSort(sort);
      if (next) {
        sort = next;
        await rememberSort(memory, 'session', sort);
      }
    }
  } catch (err) {
    showError('list the deliverables', err);
  }
}

/** Open a credential-free server link in the browser; asExternalUri maps a loopback server through a remote editor's port proxy. */
export async function openLink(url: string): Promise<void> {
  const external = await vscode.env.asExternalUri(vscode.Uri.parse(url));
  await vscode.env.openExternal(external);
}

export function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function showError(action: string, err: unknown): void {
  const detail = err instanceof Error ? err.message : String(err);
  vscode.window.showErrorMessage(`Syndatis: could not ${action} — ${detail}`);
}
