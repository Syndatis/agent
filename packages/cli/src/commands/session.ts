/**
 * `session` — run a chat (optionally as a persona) or a workflow against a
 * running `@syndatis-agent/server`, rendered in the terminal.
 *
 * This is the TUI half of the "one model, three renderers" split: the command
 * drives the SAME server sessions the desktop GUI and the VS Code plugin drive,
 * folds the resulting SSE stream through the SAME `@syndatis-agent/session-view`
 * reducer, and paints it with the terminal renderer. Subagents and delegated
 * sub-workflows therefore display here exactly as they do in the GUI — which is
 * the point: a display bug is now reproducible from a shell.
 *
 * Headless mode (`--headless`) never prompts: everything comes from flags, so a
 * run is scriptable and exits non-zero when the session fails. That makes it
 * usable both in CI and as the fastest way to reproduce a workflow bug.
 */
import type { RecentWorkflowSummary } from '@syndatis-agent/api-client';
import {
  applyEvent,
  initialState,
  type SessionEventLike,
  type ViewState,
} from '@syndatis-agent/session-view';
import chalk from 'chalk';
import { Command } from 'commander';
import inquirer from 'inquirer';

import { loadAttachments, toWireAttachments, type LoadedAttachment } from '../lib/attachments.js';
import { askHumanChoices, askHumanInput, parseParamValue, promptForParam, type ConnectionChoice } from '../lib/prompts.js';
import {
  type ServerClient,
  type CreateSessionParams,
  type ProjectWithTasks,
  type RecentChatSummary,
  type StateGraphConfig,
} from '../lib/server-client.js';
import { clientFor, confirmed, print, reportFailure, runAction, withServerOptions, type ServerOptions } from '../lib/server-command.js';
import {
  compactAction,
  connectionAction,
  cwdAction,
  effortAction,
  goalAction,
  modelAction,
  statusText,
  titleAction,
} from '../lib/session-actions.js';
import { SessionRepl, createTerminalIO, reconcileStatus } from '../lib/session-repl.js';
import { terminalSafe } from '../lib/terminal-safe.js';
import { todoCountsLine } from '../lib/todo-view.js';
import { TranscriptRenderer } from '../lib/transcript-renderer.js';
import { ago } from '../lib/views.js';
import { resolveScopeFlags, type ResolvedScope } from '../lib/workspace-scope.js';

export interface SessionCommandOptions {
  server?: string;
  apiKey?: string;
  persona?: string;
  workflow?: string;
  connection?: string;
  projectFolder?: string;
  project?: string;
  task?: string;
  message?: string;
  param?: string[];
  params?: string;
  headless?: boolean;
  reasoning?: boolean;
  verbose?: boolean;
  descriptive?: boolean;
  timeout?: string;
  attach?: string[];
  start?: boolean;
}

/** Statuses that mean the run has settled and the stream can be left. */
const TERMINAL = new Set(['completed', 'error', 'idle', 'interrupted']);

export function createSessionCommand(): Command {
  const cmd = new Command('session');
  cmd
    .description('Run a chat or workflow on the Syndatis server and render it in the terminal')
    .option('--server <url>', 'server base URL (default: $SYNDATIS_SERVER_URL, the running server manager\'s, or http://127.0.0.1:4040)')
    .option('--api-key <key>', 'server API key (default: $SYNDATIS_API_KEY, the server manager\'s token, or ~/.synagent/.env)')
    .option('--no-start', 'do not start a server when none answers')
    .option('-p, --persona <id>', 'run a chat as this persona')
    .option('-w, --workflow <id>', 'run this workflow instead of a chat')
    .option('-c, --connection <id>', 'connection to use (default: the server’s starred one)')
    .option('--project-folder <path>', 'project directory for the session')
    .option(
      '--project <id|name>',
      'file the session under this project (a body of work, NOT a directory — see --project-folder)',
    )
    .option('--task <id|name>', 'file the session under this task; names the project on its own')
    .option('-m, --message <text>', 'first message to send (chat sessions)')
    .option(
      '--param <name=value...>',
      'workflow input parameter; repeatable',
      (value: string, previous: string[] = []) => [...previous, value],
    )
    .option('--params <json>', 'workflow input parameters as a JSON object')
    .option('--headless', 'never prompt; take everything from flags and exit when the run settles')
    .option('--reasoning', 'show reasoning / thinking segments')
    .option('-v, --verbose', 'show tool-call arguments and results')
    .option('--descriptive', 'ask the workflow for per-call descriptions (wfDescription)')
    .option('--timeout <seconds>', 'give up after this long with no completion')
    .option('--attach <file...>', 'images or audio to attach to the first message')
    .addHelpText(
      'after',
      '\nA chat (and an iterated workflow) opens an interactive prompt unless --headless: type to talk,\n' +
        '/help for the slash commands (/todo, /goal, /compact, /connection, /attach, …), /quit to leave.\n' +
        'The session stays on the server; "session attach <id>" opens it again.',
    )
    .action(async (options: SessionCommandOptions) => {
      try {
        await runSession(options);
      } catch (err) {
        reportFailure(err);
      }
    });
  // `session attach <id> -m …` must give -m to attach, not to session itself.
  cmd.enablePositionalOptions();
  cmd.addCommand(createSessionListCommand());
  for (const sub of createSessionSubcommands()) cmd.addCommand(sub);
  return cmd;
}

/**
 * `session list` — the recent chats, grouped the way they are filed.
 *
 * Project/task and working directory are all printed, because they answer
 * different questions and a terminal that showed only one of them would make
 * them look like the same thing: two projects can share a checkout, and one
 * project can span several.
 */
function createSessionListCommand(): Command {
  return withServerOptions(
    new Command('list')
      .alias('ls')
      .description('List recent sessions grouped by the project and task they are filed under')
      .option('-n, --limit <n>', 'how many recent sessions to fetch', '20')
      .option('-w, --workflows', 'list recent workflow runs as well'),
  ).action(async (options: ServerOptions & { limit?: string; workflows?: boolean }) => {
    await runAction(async () => {
      const client = clientFor(options);
      const parsed = Number.parseInt(options.limit ?? '20', 10);
      const limit = Number.isFinite(parsed) && parsed > 0 ? parsed : 20;
      const [sessions, projects, runs] = await Promise.all([
        client.listRecentChats(limit),
        client.listProjects({ includeArchived: true }),
        options.workflows ? client.listRecentWorkflows(limit) : Promise.resolve([]),
      ]);
      printSessions(sessions, projects);
      if (options.workflows) printWorkflowRuns(runs);
    });
  });
}

function printWorkflowRuns(runs: RecentWorkflowSummary[]): void {
  if (runs.length === 0) {
    print(chalk.yellow('No workflow runs found.\n'));
    return;
  }
  print(chalk.cyan(`⚙ ${runs.length} recent workflow run(s)\n\n`));
  for (const run of runs) {
    const state = run.currentState ? ` · state ${run.currentState}` : '';
    print(`  ${run.title ?? run.workflowPath}  ${chalk.dim(`${run.workflowPath} · ${run.status}${state}`)}\n`);
    print(`    ID: ${chalk.yellow(run.executionId)}  ${chalk.dim(`started ${ago(run.startTime)}`)}\n`);
  }
  print('\n');
}

function printSessions(sessions: RecentChatSummary[], projects: ProjectWithTasks[]): void {
  if (sessions.length === 0) {
    print(chalk.yellow('No sessions found.\n'));
    return;
  }

  // Rows written before the project/task columns existed carry neither, and
  // the server reads them as General / Default — so group them there rather
  // than inventing an "unfiled" bucket the registry does not have.
  const fallback = projects.find((project) => project.builtin) ?? projects[0];
  const grouped = new Map<string, RecentChatSummary[]>();
  for (const session of sessions) {
    const key = `${session.projectId ?? fallback?.id ?? 'general'}\0${session.taskId ?? ''}`;
    const bucket = grouped.get(key);
    if (bucket) bucket.push(session);
    else grouped.set(key, [session]);
  }

  print(chalk.cyan(`\n💬 ${sessions.length} recent session(s)\n\n`));
  for (const [key, rows] of grouped) {
    const [projectId, rawTaskId] = key.split('\0');
    const taskId = rawTaskId || undefined;
    const project = projects.find((candidate) => candidate.id === projectId);
    const task = project?.tasks.find((candidate) => candidate.id === taskId);
    // A row with no task id falls back to its project's built-in Default, the
    // same place the server resolves it to.
    const taskName = task?.name ?? (taskId ? taskId : project?.tasks.find((t) => t.builtin)?.name);
    const heading = `${project?.name ?? projectId} · ${taskName ?? 'Default'}`;
    print(`${chalk.bold(`  ${heading}`)}  ${chalk.yellow(`(${projectId})`)}\n`);
    for (const row of rows) {
      print(`    ${row.title ?? chalk.dim('(untitled)')}\n`);
      print(`      ID: ${chalk.yellow(row.sessionId)}\n`);
      print(`      Directory: ${row.projectDirectory ?? chalk.dim('(unset)')}\n`);
      print(`      Updated: ${row.updatedAt ?? row.createdAt}\n`);
    }
    print('\n');
  }
}

export async function runSession(options: SessionCommandOptions): Promise<void> {
  const client = clientFor(options);

  const params = options.workflow
    ? await buildWorkflowParams(client, options)
    : await buildChatParams(client, options);
  // Read before the session exists: a file that cannot be attached should not leave an empty chat behind.
  const attachments = options.attach?.length ? await loadAttachments(options.attach) : [];
  if (attachments.length && params.type !== 'chat') throw new Error('--attach goes with a chat message, not a workflow.');

  const sessionId = await client.createSession(params);
  process.stderr.write(chalk.dim(`session ${sessionId}\n`));

  // A chat, or an iterated workflow, is a conversation: open the prompt.
  const conversational = params.type === 'chat' || (params.type === 'workflow' && params.iterative === true);
  if (conversational && !options.headless) {
    await openRepl(client, sessionId, {
      message: options.message,
      attachments,
      reasoning: options.reasoning,
      verbose: options.verbose,
      history: false,
    });
    return;
  }

  const renderer = new TranscriptRenderer({
    showReasoning: options.reasoning,
    verbose: options.verbose,
  });

  // A headless chat needs its first message from the flags.
  const firstMessage = params.type === 'chat' ? options.message : undefined;
  if (params.type === 'chat' && !firstMessage && attachments.length === 0) {
    throw new Error('a headless chat needs --message (or --attach).');
  }

  const controller = new AbortController();
  const timeoutMs = options.timeout ? Number(options.timeout) * 1000 : undefined;
  const timer = timeoutMs
    ? setTimeout(() => {
        process.stderr.write(chalk.yellow(`\ntimed out after ${options.timeout}s\n`));
        void client.interrupt(sessionId, `CLI timed out after ${options.timeout}s`).catch(() => {});
        controller.abort();
      }, timeoutMs)
    : undefined;

  const onSigint = () => {
    process.stderr.write(chalk.yellow('\ninterrupting session…\n'));
    process.exitCode = 130;
    void client.interrupt(sessionId, 'Interrupted from the CLI').catch(() => {});
    controller.abort();
  };
  process.once('SIGINT', onSigint);

  let state: ViewState = initialState();
  state.sessionId = sessionId;

  const streaming = (async () => {
    // A fresh session reports `idle` before it starts, so waiting for a terminal
    // status alone would leave immediately, before the agent ever replied. Only
    // treat a settled status as "finished" once the run has actually been seen
    // working (or the server said `done`).
    let started = false;
    let done = false;
    const answeredInputs = new Set<string>();
    for await (const event of client.streamSession(sessionId, controller.signal)) {
      state = applyEvent(state, event as SessionEventLike);
      renderer.render(state);
      if (state.status === 'running' || state.status === 'waiting-input') started = true;
      if (event.type === 'done' || event.type === 'workflow_completed' || event.type === 'workflow_failed') {
        done = true;
      }
      if (state.awaitingInput) {
        const key = `${state.awaitingInput.executionId}\0${state.awaitingInput.prompt}`;
        if (!answeredInputs.has(key)) {
          answeredInputs.add(key);
          if (options.headless) {
            await client.interrupt(sessionId, 'Human input required in headless mode');
            throw new Error(
              `workflow requires human input: ${state.awaitingInput.prompt}. ` +
                `Run without --headless to answer it interactively.`,
            );
          }
          if (state.awaitingInput.multiple) {
            await client.provideInput(sessionId, await askHumanChoices(state.awaitingInput));
          } else {
            const answer = await askHumanInput(state.awaitingInput);
            await client.provideInput(sessionId, answer.option, answer.params);
          }
        }
      }
      // Chats stay open for the next turn, so only leave when we were not asked
      // to chat on.
      const settled = (started || done) && TERMINAL.has(state.status);
      if (settled && shouldStop(state, params.type, options)) break;
    }
  })();

  try {
    // Inside the try: a refused first message must still end the stream, or
    // the process would wait on an idle session for ever.
    if (firstMessage || attachments.length) {
      await client.sendMessage(sessionId, firstMessage ?? '', toWireAttachments(attachments));
    }
    await streaming;
  } catch (err) {
    if (!controller.signal.aborted) throw err;
  } finally {
    if (timer) clearTimeout(timer);
    process.removeListener('SIGINT', onSigint);
    controller.abort();
  }

  renderer.renderFooter(state);
  if (state.status === 'error' || state.error) process.exitCode = 1;
}

/**
 * Headless runs leave as soon as the session settles. Interactive chats stay on
 * the stream so the user can keep talking (a future turn re-enters `running`).
 */
function shouldStop(state: ViewState, type: string, options: SessionCommandOptions): boolean {
  if (state.awaitingInput) return false;
  if (options.headless) return true;
  return type === 'workflow';
}

/**
 * Which connection to run on, matching how `run` and `chat` behave: an explicit
 * `-c` wins, an interactive run offers a picker with the server's starred default
 * pre-selected (so Enter takes it), and a headless run sends nothing and lets the
 * server fall back to that same default — it errors clearly if none is starred.
 * Prompting in headless mode would hang a script, which is the whole point of the
 * split.
 */
async function resolveConnection(
  client: ServerClient,
  options: SessionCommandOptions,
): Promise<string | undefined> {
  if (options.connection) return options.connection;
  if (options.headless) return undefined;

  const [connections, defaultId] = await Promise.all([
    client.listConnections().catch(() => []),
    client.getDefaultConnectionId().catch(() => undefined),
  ]);
  if (connections.length === 0) return undefined;

  const { picked } = await inquirer.prompt<{ picked: string }>([
    {
      type: 'select',
      name: 'picked',
      message: 'Connection:',
      default: defaultId,
      choices: connections.map((c) => ({
        name: [
          c.name ?? c.id,
          [c.provider, c.model].filter(Boolean).join(' · '),
          c.id === defaultId ? '(default)' : '',
        ]
          .filter(Boolean)
          .join(' — '),
        value: c.id,
      })),
    },
  ]);
  return picked;
}

/**
 * Which project and task the session is filed under. No flags means no
 * round trip and no ids on the payload: the server files it under General /
 * Default, which is what this command has always done.
 */
export async function resolveSessionScope(
  client: ServerClient,
  options: SessionCommandOptions,
): Promise<ResolvedScope> {
  if (!options.project && !options.task) return {};
  const projects = await client.listProjects({ includeArchived: true });
  return resolveScopeFlags(projects, { project: options.project, task: options.task });
}

export async function buildChatParams(
  client: ServerClient,
  options: SessionCommandOptions,
): Promise<CreateSessionParams> {
  let personaId = options.persona;
  const personas = !personaId && !options.headless ? await client.listPersonas().catch(() => []) : [];

  if (!personaId && !options.headless && personas.length) {
    const { picked } = await inquirer.prompt<{ picked: string }>([
      {
        type: 'select',
        name: 'picked',
        message: 'Persona (choose the first entry for a plain chat):',
        choices: [
          { name: '(no persona — plain chat)', value: '' },
          ...personas.map((p) => ({ name: `${p.name ?? p.id} — ${p.description ?? ''}`, value: p.id })),
        ],
      },
    ]);
    personaId = picked || undefined;
  }

  // The server fills in what a persona configures (its connection, title,
  // prompt, MCP servers, plugins and workflows), so a persona chat sends the
  // id alone. Asking for a connection would override the persona's; an
  // explicit `-c` still wins, for a one-off run on a different model.
  const scope = await resolveSessionScope(client, options);
  const connectionId = options.connection
    ? options.connection
    : personaId
      ? undefined
      : await resolveConnection(client, options);

  return {
    type: 'chat',
    personaId,
    connectionId,
    projectDirectory: options.projectFolder ?? process.cwd(),
    ...scope,
  };
}

export async function buildWorkflowParams(
  client: ServerClient,
  options: SessionCommandOptions,
): Promise<CreateSessionParams> {
  const workflows = await client.listWorkflows();
  const entry = workflows.find((w) => w.id === options.workflow);
  if (!entry) {
    const known = workflows.map((w) => w.id).join(', ');
    throw new Error(`unknown workflow '${options.workflow}'. Available: ${known}`);
  }
  const config = entry.config ?? {};
  const values = await collectParams(config, options, async () => client.listConnections());
  const scope = await resolveSessionScope(client, options);
  return {
    type: 'workflow',
    workflowId: entry.id,
    params: values,
    title: config.name || entry.id,
    connectionId: await resolveConnection(client, options),
    ...scope,
    // A workflow can ask for descriptive mode itself; `--descriptive` only adds
    // to that. Ignoring the workflow's own default would silently run it in a
    // different mode here than in the GUI.
    descriptiveMode: options.descriptive || config.descriptiveModeDefault === true,
    iterative: config.iterative,
  };
}

/**
 * Assemble a workflow's input parameters: `--params` JSON first, then `--param
 * name=value` overrides, then the workflow's own defaults. A `--param` value
 * is parsed by the type the workflow declares for it (JSON for an object or
 * array), as `run` does. Interactive runs prompt for anything still missing
 * and required; headless runs fail loudly instead, so a scripted run can
 * never silently use a wrong default.
 */
export async function collectParams(
  config: Pick<StateGraphConfig, 'inputParameters' | 'defaultParams'>,
  options: Pick<SessionCommandOptions, 'params' | 'param' | 'headless' | 'projectFolder'>,
  listConnections?: () => Promise<ConnectionChoice[]>,
): Promise<Record<string, unknown>> {
  const values: Record<string, unknown> = {};
  const declared = config.inputParameters ?? [];

  if (options.params) {
    const parsed = JSON.parse(options.params) as Record<string, unknown>;
    Object.assign(values, parsed);
  }
  for (const pair of options.param ?? []) {
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new Error(`--param expects name=value, got '${pair}'`);
    const name = pair.slice(0, eq);
    try {
      values[name] = parseParamValue(declared.find((d) => d.name === name)?.type, pair.slice(eq + 1));
    } catch (error) {
      throw new Error(`--param ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  const missing: string[] = [];
  for (const p of declared) {
    if (values[p.name] !== undefined) continue;
    const fallback = config.defaultParams?.[p.name] ?? p.defaultValue;
    if (fallback !== undefined) {
      values[p.name] = fallback;
      continue;
    }
    // `projectDirectory` is a parameter every workflow wants and the shell
    // already knows the answer to.
    if (p.type === 'projectDirectory') {
      values[p.name] = options.projectFolder ?? process.cwd();
      continue;
    }
    if (p.required) missing.push(p.name);
  }

  if (missing.length && options.headless) {
    throw new Error(
      `missing required parameter(s): ${missing.join(', ')}. ` +
        `Pass --param <name>=<value> (or --params '{"…":"…"}') in headless mode.`,
    );
  }
  for (const name of missing) {
    const p = declared.find((d) => d.name === name)!;
    const value = await promptForParam({ ...p, required: true }, listConnections);
    if (value !== undefined) values[name] = value;
  }
  return values;
}

// ===============================================================================================
// THE INTERACTIVE SESSION AND ONE SESSION'S SUBCOMMANDS
// ===============================================================================================

interface ReplFlags {
  message?: string;
  attachments?: LoadedAttachment[];
  reasoning?: boolean;
  verbose?: boolean;
  /** Print the session's history first (default). */
  history?: boolean;
  /** Replay every event instead of the outline. */
  full?: boolean;
}

/** Open the prompt on a session and run it until the user leaves. */
export async function openRepl(client: ServerClient, sessionId: string, flags: ReplFlags): Promise<void> {
  const io = createTerminalIO();
  try {
    const repl = new SessionRepl({
      client,
      sessionId,
      io,
      showReasoning: flags.reasoning,
      verbose: flags.verbose,
      initialMessage: flags.message,
      initialAttachments: flags.attachments,
      outline: !flags.full,
      skipHistory: flags.history === false,
    });
    const state = await repl.run();
    if (state.status === 'error') process.exitCode = 1;
  } finally {
    io.close();
  }
}

type ViewFlags = ServerOptions & { reasoning?: boolean; verbose?: boolean; full?: boolean };

function withViewOptions(command: Command): Command {
  return command
    .option('--reasoning', 'show reasoning / thinking segments')
    .option('-v, --verbose', 'show tool-call arguments and results')
    .option('--full', 'replay every event, not the outline (finished subagent runs unfolded)');
}

/**
 * Print a session's transcript as the desktop opens it (the outline), then
 * leave; `--follow` stays until a running turn settles.
 */
export async function showSession(
  client: Pick<ServerClient, 'streamSession' | 'getSession'>,
  sessionId: string,
  flags: { reasoning?: boolean; verbose?: boolean; full?: boolean; follow?: boolean },
  write: (text: string) => void = print,
): Promise<ViewState> {
  const renderer = new TranscriptRenderer({
    showReasoning: flags.reasoning,
    verbose: flags.verbose,
    write,
    expandHint: () => `syndatis-cli session show ${sessionId} --full`,
    fullHint: (seq) => `syndatis-cli session event ${sessionId} ${seq}`,
  });
  const controller = new AbortController();
  let state = initialState();
  state.sessionId = sessionId;
  let replayed = false;
  try {
    for await (const event of client.streamSession(sessionId, controller.signal, { outline: !flags.full })) {
      state = applyEvent(state, event as SessionEventLike);
      // History is printed once it is all in (a finished call prints once, as finished).
      if (replayed || event.type === 'replay_complete') renderer.render(state);
      if (event.type === 'replay_complete' && !replayed) {
        replayed = true;
        state = reconcileStatus(state, await client.getSession(sessionId).catch(() => undefined));
      }
      const busy = state.status === 'running' || state.status === 'waiting-input';
      if (replayed && (!flags.follow || !busy)) break;
    }
  } finally {
    controller.abort();
  }
  renderer.renderFooter(state);
  return state;
}

function sessionCommand(name: string, description: string): Command {
  return withServerOptions(new Command(name).description(description));
}

function createSessionSubcommands(): Command[] {
  const attach = withViewOptions(
    sessionCommand('attach', 'Open an existing session: its transcript, then a prompt with slash commands (/help)')
      .alias('open')
      .argument('<id>', 'session id (see "session list")')
      .option('-m, --message <text>', 'send this message first')
      .option('--attach <file...>', 'images or audio to attach to that message')
      .option('--no-history', 'print only what happens from now on, not what came before'),
  ).action(async (id: string, options: ViewFlags & { message?: string; attach?: string[]; history?: boolean }) => {
    await runAction(async () => {
      const attachments = options.attach?.length ? await loadAttachments(options.attach) : [];
      await openRepl(clientFor(options), id, {
        message: options.message,
        attachments,
        reasoning: options.reasoning,
        verbose: options.verbose,
        history: options.history,
        full: options.full,
      });
    });
  });

  const show = withViewOptions(
    sessionCommand('show', "Print a session's transcript and leave")
      .argument('<id>', 'session id')
      .option('-f, --follow', 'if a turn is running, keep printing until it settles'),
  ).action(async (id: string, options: ViewFlags & { follow?: boolean }) => {
    await runAction(async () => {
      const state = await showSession(clientFor(options), id, options);
      if (state.status === 'error') process.exitCode = 1;
    });
  });

  const status = sessionCommand('status', 'Where a session runs: connection, model, directory, goal, TODO counts')
    .argument('<id>', 'session id')
    .action(async (id: string, options: ServerOptions) => {
      await runAction(async () => {
        const client = clientFor(options);
        const snapshot = await client.getSession(id);
        const todo = await client.getTodoSnapshot(id).then(todoCountsLine).catch(() => undefined);
        print(statusText(snapshot, {
          status: snapshot.status,
          title: snapshot.title ?? '',
          currentState: snapshot.currentState,
          error: snapshot.error,
        }, todo));
      });
    });

  const event = sessionCommand('event', 'Print one stored event whole (a tool result the outline cut short)')
    .argument('<id>', 'session id')
    .argument('<seq>', 'the event number the cut result names')
    .action(async (id: string, seq: string, options: ServerOptions) => {
      await runAction(async () => {
        const n = Number.parseInt(seq, 10);
        if (!Number.isInteger(n) || n < 1) throw new Error('seq must be a positive whole number.');
        const { event: stored } = await clientFor(options).getSessionEvent(id, n);
        const data = (stored.data ?? {}) as Record<string, unknown>;
        const body = data.result ?? data.error ?? data.arguments ?? data.content ?? data;
        print(`${terminalSafe(typeof body === 'string' ? body : JSON.stringify(body, null, 2))}\n`);
      });
    });

  const interrupt = sessionCommand('interrupt', 'Stop the running turn of a session')
    .alias('stop')
    .argument('<id>', 'session id')
    .argument('[reason...]', 'why, for the transcript')
    .action(async (id: string, reason: string[], options: ServerOptions) => {
      await runAction(async () => {
        await clientFor(options).interrupt(id, reason.join(' ') || 'Interrupted from the CLI');
        print('Interrupt sent.\n');
      });
    });

  const resume = sessionCommand('resume', 'Resume an interrupted workflow run from its saved snapshot')
    .argument('<id>', 'workflow session id')
    .option('--watch', 'print the run as it goes, until it settles')
    .action(async (id: string, options: ServerOptions & { watch?: boolean }) => {
      await runAction(async () => {
        const client = clientFor(options);
        await client.resumeWorkflow(id);
        print('Resuming.\n');
        if (options.watch) await showSession(client, id, { follow: true });
      });
    });

  const remove = sessionCommand('delete', 'Delete a session (a chat or a workflow run) and its TODO list')
    .alias('rm')
    .argument('<id>', 'session id')
    .option('-y, --yes', 'do not ask')
    .action(async (id: string, options: ServerOptions & { yes?: boolean }) => {
      await runAction(async () => {
        if (!(await confirmed(`Delete session ${id}? A running turn is stopped; the transcript is gone for good.`, options.yes))) {
          print('Cancelled.\n');
          return;
        }
        await clientFor(options).deleteSession(id);
        print(`Deleted ${id}.\n`);
      });
    });

  const rename = sessionCommand('rename', 'Set a session\'s title')
    .argument('<id>', 'session id')
    .argument('<title...>', 'the new title')
    .action(async (id: string, title: string[], options: ServerOptions) => {
      await runAction(async () => print(await titleAction(clientFor(options), id, title.join(' '))));
    });

  const title = sessionCommand('title', 'Have the default native connection\'s model title a chat')
    .argument('<id>', 'session id')
    .action(async (id: string, options: ServerOptions) => {
      await runAction(async () => print(await titleAction(clientFor(options), id, '')));
    });

  const cwd = sessionCommand('cwd', 'Show a chat\'s working directory, or move it (from its next turn)')
    .argument('<id>', 'session id')
    .argument('[directory]', 'the new directory (relative to this shell\'s)')
    .action(async (id: string, directory: string | undefined, options: ServerOptions) => {
      await runAction(async () => print(await cwdAction(clientFor(options), id, directory ?? '')));
    });

  const goal = sessionCommand('goal', 'Show a chat\'s goal, set it, or change its state')
    .argument('<id>', 'session id')
    .argument('[goal...]', '<text> | set <text> | pause | resume | off | done | abort (nothing: show it)')
    .action(async (id: string, words: string[], options: ServerOptions) => {
      await runAction(async () => print(await goalAction(clientFor(options), id, words.join(' '))));
    });

  const compact = sessionCommand('compact', 'Compact a chat\'s context now')
    .argument('<id>', 'session id')
    .action(async (id: string, options: ServerOptions) => {
      await runAction(async () => print(await compactAction(clientFor(options), id)));
    });

  const connection = sessionCommand('connection', 'List connections, or move a chat to one (a running turn is stopped and carries on there)')
    .argument('<id>', 'session id')
    .argument('[connection]', 'connection id or name (nothing: list them)')
    .argument('[note...]', 'a note for the chat about the move')
    .action(async (id: string, ref: string | undefined, note: string[], options: ServerOptions) => {
      await runAction(async () => {
        print(await connectionAction(clientFor(options), id, ref ?? '', note.join(' ')));
      });
    });

  const model = sessionCommand('model', 'Show the models a chat can use, or change its model (and effort)')
    .argument('<id>', 'session id')
    .argument('[model]', 'model id, or "default"')
    .argument('[effort]', 'reasoning effort, or "default"')
    .action(async (id: string, modelId: string | undefined, effortId: string | undefined, options: ServerOptions) => {
      await runAction(async () => print(await modelAction(clientFor(options), id, [modelId, effortId].filter(Boolean).join(' '))));
    });

  const effort = sessionCommand('effort', 'Show or change a chat\'s reasoning effort')
    .argument('<id>', 'session id')
    .argument('[effort]', 'the effort, or "default"')
    .action(async (id: string, value: string | undefined, options: ServerOptions) => {
      await runAction(async () => print(await effortAction(clientFor(options), id, value ?? '')));
    });

  return [attach, show, status, event, interrupt, resume, remove, rename, title, cwd, goal, compact, connection, model, effort];
}
