/**
 * What can be done to one session, as functions from arguments to the text
 * to print. The interactive session's slash commands (`/goal`, `/todo`,
 * `/connection`, …) and the scriptable `session <verb> <id>` subcommands
 * both call these, so the two never drift apart.
 */
import { resolve } from 'node:path';

import { agentName, codingAgentHasGoal, goalAgentOf, goalMoves, isCodingProvider, type GoalMove, type GoalState, type SessionSnapshot, type TaskExecutor, type ViewState } from '@syndatis-agent/session-view';
import chalk from 'chalk';

import type { ServerClient } from './server-client.js';
import { formatTodo, loadTodoScope, parseTodoScope, todoCountsLine } from './todo-view.js';
import { formatArtifacts, formatDeliverables, formatGoal, formatModelCatalog } from './views.js';

export type SessionActionClient = Pick<
  ServerClient,
  | 'compactSession'
  | 'generateTitle'
  | 'getDefaultConnectionId'
  | 'getExecutorModels'
  | 'getSession'
  | 'getTodoList'
  | 'getTodoSnapshot'
  | 'listArtifacts'
  | 'listConnections'
  | 'listDeliverables'
  | 'setGoal'
  | 'setTitle'
  | 'setWorkingDirectory'
  | 'switchConnection'
>;

/** The parts of a snapshot's `metadata` the terminal reads. */
export interface SessionMeta {
  connectionId?: string;
  model?: string;
  effort?: string;
  executor: TaskExecutor;
  projectDirectory?: string;
  projectId?: string;
  taskId?: string;
  parentSessionId?: string;
  coordinator?: boolean;
  goal?: { text: string; state: GoalState; outcome?: string; stoppedAt?: string; reminders?: number; failedTurns?: number } | null;
}

export function sessionMeta(snapshot: Pick<SessionSnapshot, 'metadata'> | undefined): SessionMeta {
  const m = (snapshot?.metadata ?? {}) as Record<string, unknown>;
  const text = (key: string) => (typeof m[key] === 'string' && m[key] ? (m[key] as string) : undefined);
  // The coding agent behind the chat, read as every client reads it (not through its goal: two of them have none).
  const executor: TaskExecutor = isCodingProvider(m.externalProvider) ? m.externalProvider : 'syndatis';
  return {
    connectionId: text('connectionId'),
    model: text('model'),
    effort: text('effort'),
    executor,
    projectDirectory: text('projectDirectory'),
    projectId: text('projectId'),
    taskId: text('taskId'),
    parentSessionId: text('parentSessionId'),
    coordinator: m.coordinator === true,
    goal: (m.goal as SessionMeta['goal']) ?? null,
  };
}

/** Split `a b --flag "c d"` into words, keeping quoted runs together. */
export function splitArgs(raw: string): string[] {
  const words: string[] = [];
  const pattern = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(raw)) !== null) words.push(match[1] ?? match[2] ?? match[3]);
  return words;
}

// ---- goal ----

export type GoalCommand =
  | { kind: 'show' }
  | { kind: 'change'; change: { state: GoalState | 'off'; text?: string } };

const GOAL_WORDS: Record<string, GoalState | 'off'> = {
  pause: 'paused',
  resume: 'on',
  on: 'on',
  off: 'off',
  clear: 'off',
  done: 'realized',
  met: 'realized',
  abort: 'aborted',
};

/**
 * `/goal` shows it; `/goal pause|resume|off|done|abort` changes its state;
 * `/goal set <text>` or `/goal <text>` sets it (and turns it on). A goal
 * that is one of those words needs `set`.
 */
export function parseGoalArgs(raw: string): GoalCommand {
  const text = raw.trim();
  if (!text) return { kind: 'show' };
  const [first, ...rest] = text.split(/\s+/);
  const word = first.toLowerCase();
  if (word === 'set') {
    const goal = text.slice(first.length).trim();
    if (!goal) throw new Error('Usage: /goal set <what the chat should achieve>');
    return { kind: 'change', change: { state: 'on', text: goal } };
  }
  if (rest.length === 0 && GOAL_WORDS[word]) return { kind: 'change', change: { state: GOAL_WORDS[word] } };
  return { kind: 'change', change: { state: 'on', text } };
}

/** Which of `goalMoves` a change is, given the goal it changes. */
export function goalMoveOf(change: { state: GoalState | 'off'; text?: string }, current: { state: GoalState } | null | undefined): GoalMove {
  if (change.state === 'on' && change.text) return current ? 'edit' : 'start';
  return change.state;
}

const MOVE_WORDS: Record<GoalMove, string> = {
  start: 'set', edit: 'set', on: 'resume', paused: 'pause', realized: 'done', aborted: 'abort', off: 'off',
};

export async function goalAction(client: SessionActionClient, sessionId: string, raw: string): Promise<string> {
  const command = parseGoalArgs(raw);
  const snapshot = await client.getSession(sessionId);
  const meta = sessionMeta(snapshot);
  // Antigravity and Mistral Agents have no goal: say so for every /goal form.
  if (meta.executor !== 'syndatis' && !codingAgentHasGoal(meta.executor)) {
    throw new Error(`${agentName(meta.executor)} chats have no goal.`);
  }
  if (command.kind === 'show') return formatGoal(meta.goal);
  // Refused here, as the other clients refuse it: a move the chat's goal does
  // not have (Claude Code's has no pause, Codex's no abort, none yet has no state).
  const agent = goalAgentOf(snapshot?.metadata as Record<string, unknown> | undefined);
  const allowed = goalMoves(meta.goal ?? null, agent);
  const move = goalMoveOf(command.change, meta.goal);
  // Clearing is always open, a goal or none.
  if (move !== 'off' && !allowed.includes(move)) {
    const where = agent ? `A ${agentName(agent)}` : 'This';
    const words = [...new Set(allowed.map((m) => MOVE_WORDS[m]))].join(', ');
    throw new Error(
      meta.goal
        ? `${where} chat's goal, ${meta.goal.state}, cannot take '/goal ${MOVE_WORDS[move]}'. It can: ${words}.`
        : `the chat has no goal to ${MOVE_WORDS[move]}; set one with /goal <text>.`,
    );
  }
  const goal = await client.setGoal(sessionId, command.change);
  return goal ? formatGoal(goal) : 'Goal cleared.\n';
}

// ---- TODO ----

export interface TodoArgs {
  scope: 'session' | 'task' | 'project';
  notes: boolean;
  all: boolean;
}

export function parseTodoArgs(raw: string): TodoArgs {
  const args: TodoArgs = { scope: 'session', notes: false, all: false };
  for (const word of splitArgs(raw)) {
    if (word === '--notes' || word === '-n' || word === 'notes') args.notes = true;
    else if (word === '--all' || word === '-a' || word === 'all') args.all = true;
    else {
      const scope = parseTodoScope(word);
      if (!scope) throw new Error(`Unknown /todo argument '${word}'. Usage: /todo [session|task|project] [--notes] [--all]`);
      args.scope = scope;
    }
  }
  return args;
}

export async function todoAction(
  client: SessionActionClient,
  sessionId: string,
  args: TodoArgs,
  howToShow: (scope: string) => string = (scope) => `/todo ${scope}`,
): Promise<string> {
  const { snapshot, scopes } = await loadTodoScope(client, sessionId, args.scope);
  return formatTodo(snapshot, { notes: args.notes, all: args.all, selected: args.scope, scopes, howToShow });
}

// ---- connection, model, effort ----

interface ConnectionRow { id: string; name?: string; provider?: string; model?: string; active?: boolean }

/** A connection named by id, name (any case) or a unique id prefix. */
export function resolveConnectionRef<T extends ConnectionRow>(connections: T[], needle: string): T {
  const wanted = needle.trim().toLowerCase();
  const byId = connections.filter((c) => c.id.toLowerCase() === wanted);
  if (byId.length === 1) return byId[0];
  const byName = connections.filter((c) => (c.name ?? '').trim().toLowerCase() === wanted);
  if (byName.length === 1) return byName[0];
  const byPrefix = connections.filter((c) => c.id.toLowerCase().startsWith(wanted));
  if (byPrefix.length === 1) return byPrefix[0];
  const hits = byName.length > 1 ? byName : byPrefix;
  if (hits.length > 1) throw new Error(`'${needle}' matches more than one connection: ${hits.map((c) => c.id).join(', ')}.`);
  throw new Error(`unknown connection '${needle}'. Connections: ${connections.map((c) => c.id).join(', ') || '(none)'}`);
}

/**
 * `/connection <id|name> [note…]` as typed: the connection (quoted if it
 * holds a space) and the rest of the line, as written, for the note.
 */
export function splitConnectionArgs(raw: string): { ref: string; note: string } {
  const match = /^\s*(?:"([^"]*)"|'([^']*)'|(\S+))\s*([\s\S]*)$/.exec(raw);
  if (!match) return { ref: '', note: '' };
  return { ref: match[1] ?? match[2] ?? match[3] ?? '', note: match[4].trim() };
}

/**
 * No `ref` lists the connections, marking the chat's; a `ref` (id or name)
 * moves the chat there. A running turn is stopped and the chat carries on
 * there, given the note.
 */
export async function connectionAction(client: SessionActionClient, sessionId: string, ref: string, noteText = ''): Promise<string> {
  const [connections, snapshot, starred] = await Promise.all([
    client.listConnections(),
    client.getSession(sessionId),
    client.getDefaultConnectionId().catch(() => undefined),
  ]);
  const meta = sessionMeta(snapshot);
  if (!ref) {
    const lines = [`Connection: ${meta.connectionId ?? chalk.dim('(server default)')}${meta.model ? ` · model ${meta.model}` : ''}${meta.effort ? ` · effort ${meta.effort}` : ''}`];
    for (const c of connections) {
      if (c.active === false) continue;
      const mark = c.id === meta.connectionId ? chalk.green('●') : ' ';
      const tags = [c.id === starred ? 'default' : ''].filter(Boolean);
      lines.push(`  ${mark} ${c.id}  ${chalk.dim([c.name, [c.provider, c.model].filter(Boolean).join('/')].filter(Boolean).join(' — '))}${tags.length ? chalk.yellow(` [${tags.join(', ')}]`) : ''}`);
    }
    lines.push(chalk.dim('Move the chat with /connection <id|name> [note for the chat]. Inactive connections are not listed.'));
    return `${lines.join('\n')}\n`;
  }
  const target = resolveConnectionRef(connections, ref);
  if (target.active === false) throw new Error(`Connection '${target.id}' is deactivated; activate it first (connections activate ${target.id}).`);
  const note = noteText.trim() || undefined;
  const result = await client.switchConnection(sessionId, { connectionId: target.id, ...(note ? { note } : {}) });
  return `Moved to ${result.connectionId ?? target.id}${result.model ? ` (model ${result.model})` : ''}.` +
    `${result.continued ? ' The running turn was stopped; the chat carries on there.' : ' It applies from the next turn.'}\n`;
}

/**
 * `/model` shows the executor's catalog (a coding agent) or the chat's
 * model; `/model <id> [effort]` changes it; `/model default` goes back to the
 * default.
 */
export async function modelAction(client: SessionActionClient, sessionId: string, raw: string): Promise<string> {
  const [model, effort] = splitArgs(raw);
  const meta = sessionMeta(await client.getSession(sessionId));
  if (!model) {
    if (meta.executor === 'syndatis') {
      return `Model: ${meta.model ?? "the connection's"}${meta.effort ? ` · effort ${meta.effort}` : ''}\n` +
        chalk.dim('Change it with /model <id> [effort], or move the chat with /connection.\n');
    }
    const catalog = await client.getExecutorModels(meta.executor, meta.connectionId);
    return formatModelCatalog(catalog, { model: meta.model, effort: meta.effort });
  }
  const result = await client.switchConnection(sessionId, {
    model: model === 'default' ? null : model,
    ...(effort ? { effort: effort === 'default' ? null : effort } : {}),
  });
  return `Model: ${result.model ?? 'the default'}${result.effort ? ` · effort ${result.effort}` : ''}. It applies from the next turn.\n`;
}

export async function effortAction(client: SessionActionClient, sessionId: string, raw: string): Promise<string> {
  const effort = raw.trim();
  if (!effort) {
    const meta = sessionMeta(await client.getSession(sessionId));
    return `Effort: ${meta.effort ?? 'the model default'}\n`;
  }
  const result = await client.switchConnection(sessionId, { effort: effort === 'default' ? null : effort });
  return `Effort: ${result.effort ?? 'the model default'}. It applies from the next turn.\n`;
}

// ---- the rest ----

export async function compactAction(client: SessionActionClient, sessionId: string): Promise<string> {
  const result = await client.compactSession(sessionId);
  return result.ok ? `${result.message || 'Compacted.'}\n` : chalk.yellow(`Not compacted: ${result.message}\n`);
}

/** `/cwd` shows the working directory; `/cwd <dir>` moves it (relative to this shell's directory). */
export async function cwdAction(client: SessionActionClient, sessionId: string, raw: string, cwd = process.cwd()): Promise<string> {
  const dir = raw.trim();
  if (!dir) {
    const meta = sessionMeta(await client.getSession(sessionId));
    return `Working directory: ${meta.projectDirectory ?? chalk.dim('(unset)')}\n`;
  }
  const stored = await client.setWorkingDirectory(sessionId, resolve(cwd, dir));
  return `Working directory: ${stored}. It applies from the next turn.\n`;
}

/** `/title` has the model title the chat; `/title <text>` sets it. */
export async function titleAction(client: SessionActionClient, sessionId: string, raw: string): Promise<string> {
  const text = raw.trim();
  const title = text ? await client.setTitle(sessionId, text) : await client.generateTitle(sessionId);
  return `Title: ${title}\n`;
}

export async function deliverablesAction(client: SessionActionClient, sessionId: string): Promise<string> {
  return formatDeliverables(await client.listDeliverables(sessionId));
}

/** The artifacts of the session's task and project, and the global ones. */
export async function artifactsAction(client: SessionActionClient, sessionId: string): Promise<string> {
  const meta = sessionMeta(await client.getSession(sessionId));
  const [scoped, global] = await Promise.all([
    client.listArtifacts({ projectId: meta.projectId ?? 'general', limit: 50 }),
    client.listArtifacts({ scope: 'global', limit: 50 }),
  ]);
  const seen = new Set<string>();
  const all = [...scoped.artifacts, ...global.artifacts].filter((a) => !seen.has(a.id) && seen.add(a.id));
  return formatArtifacts(all);
}

/** What `/status` prints: the session, where it runs, its goal, tokens and TODO counts. */
export function statusText(
  snapshot: SessionSnapshot | undefined,
  state: Pick<ViewState, 'status' | 'title' | 'usage' | 'currentState' | 'goal' | 'workflowOutput' | 'error'>,
  todoLine?: string,
): string {
  const meta = sessionMeta(snapshot);
  const lines = [
    `${chalk.bold(state.title || snapshot?.title || '(untitled)')}  ${chalk.dim(snapshot?.id ?? '')}`,
    `  ${snapshot?.type ?? 'chat'} · ${state.status}${state.currentState ? ` · state ${state.currentState}` : ''}`,
    `  connection: ${meta.connectionId ?? '(server default)'}${meta.executor !== 'syndatis' ? ` (${meta.executor})` : ''}` +
      `${meta.model ? ` · model ${meta.model}` : ''}${meta.effort ? ` · effort ${meta.effort}` : ''}`,
    `  directory: ${meta.projectDirectory ?? '(unset)'}`,
    `  filed under: ${meta.projectId ?? 'general'} / ${meta.taskId ?? 'default'}`,
  ];
  const goal = state.goal === undefined ? meta.goal : state.goal;
  if (goal) lines.push(`  goal (${goal.state}): "${goal.text}"`);
  const usage = state.usage;
  if (usage?.totalTokens != null) {
    const pct = usage.usagePercent != null ? ` (${Math.round(usage.usagePercent)}% of the window)` : '';
    lines.push(`  tokens: ${usage.totalTokens}${pct}`);
  }
  if (todoLine) lines.push(`  TODO: ${todoLine}`);
  if (state.error) lines.push(chalk.red(`  error: ${state.error}`));
  return `${lines.join('\n')}\n`;
}

export { todoCountsLine };
