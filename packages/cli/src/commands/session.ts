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
import {
  applyEvent,
  initialState,
  type HumanInputRequest,
  type SessionEventLike,
  type ViewState,
} from '@syndatis-agent/session-view';
import chalk from 'chalk';
import { Command } from 'commander';
import inquirer from 'inquirer';

import {
  ApiError,
  ServerClient,
  resolveServer,
  type CreateSessionParams,
  type WorkflowConfigLike,
} from '../lib/server-client.js';
import { TranscriptRenderer } from '../lib/transcript-renderer.js';

interface SessionCommandOptions {
  server?: string;
  apiKey?: string;
  persona?: string;
  workflow?: string;
  connection?: string;
  projectFolder?: string;
  message?: string;
  param?: string[];
  params?: string;
  headless?: boolean;
  reasoning?: boolean;
  verbose?: boolean;
  descriptive?: boolean;
  timeout?: string;
}

/** Statuses that mean the run has settled and the stream can be left. */
const TERMINAL = new Set(['completed', 'error', 'idle', 'interrupted']);

export function createSessionCommand(): Command {
  const cmd = new Command('session');
  cmd
    .description('Run a chat or workflow on the Syndatis server and render it in the terminal')
    .option('--server <url>', 'server base URL (default $SYNDATIS_SERVER_URL or http://127.0.0.1:4040)')
    .option('--api-key <key>', 'API key (default $SYNDATIS_API_KEY)')
    .option('-p, --persona <id>', 'run a chat as this persona')
    .option('-w, --workflow <id>', 'run this workflow instead of a chat')
    .option('-c, --connection <id>', 'connection to use (default: the server’s starred one)')
    .option('--project-folder <path>', 'project directory for the session')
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
    .action(async (options: SessionCommandOptions) => {
      try {
        await runSession(options);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.stderr.write(`${chalk.red('error:')} ${message}\n`);
        if (err instanceof ApiError && err.status === 401) {
          process.stderr.write(
            chalk.dim('  hint: export SYNDATIS_API_KEY=<an active key> (see ~/.synagent/api_keys.sqlite)\n'),
          );
        }
        process.exitCode = 1;
      }
    });
  return cmd;
}

async function runSession(options: SessionCommandOptions): Promise<void> {
  const client = new ServerClient(resolveServer({ url: options.server, apiKey: options.apiKey }));

  const params = options.workflow
    ? await buildWorkflowParams(client, options)
    : await buildChatParams(client, options);

  const sessionId = await client.createSession(params);
  process.stderr.write(chalk.dim(`session ${sessionId}\n`));

  const renderer = new TranscriptRenderer({
    showReasoning: options.reasoning,
    verbose: options.verbose,
  });

  // A chat needs a first message to do anything; a workflow starts on its own.
  const firstMessage =
    params.type === 'chat' ? options.message ?? (options.headless ? undefined : await askMessage()) : undefined;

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
          const answer = await askHumanInput(state.awaitingInput);
          await client.provideInput(sessionId, answer);
        }
      }
      // Chats stay open for the next turn, so only leave when we were not asked
      // to chat on.
      const settled = (started || done) && TERMINAL.has(state.status);
      if (settled && shouldStop(state, params.type, options)) break;
    }
  })();

  if (firstMessage) {
    await client.sendMessage(sessionId, firstMessage);
  }

  try {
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

async function buildChatParams(
  client: ServerClient,
  options: SessionCommandOptions,
): Promise<CreateSessionParams> {
  let personaId = options.persona;
  const personas = personaId || !options.headless ? await client.listPersonas().catch(() => []) : [];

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

  // A persona carries its own connection, so asking would silently override what
  // the persona was configured to run on. Mirror the desktop/plugin launch path:
  // the persona's connectionId, treating '' as "unset — use the server default".
  // An explicit `-c` still wins, for a one-off run on a different model.
  // The persona's tools do NOT come along with its id: the server attaches
  // exactly the plugins, MCP servers and workflows the caller names. Sending
  // only `personaId` produced a session with no tools at all — the model was
  // told to delegate, had no `run_subagent` schema, and improvised an XML tool
  // call into its prose. So fetch the persona in full (the LIST endpoint omits
  // nativePlugins/workflows) and pass what the desktop and plugin pass.
  const persona = personaId ? await client.getPersona(personaId).catch(() => undefined) : undefined;
  const connectionId = options.connection
    ? options.connection
    : personaId
      ? persona?.connectionId?.trim() || undefined
      : await resolveConnection(client, options);
  const workflows = (persona?.workflows ?? []).filter((w) => w?.workflowId);

  return {
    type: 'chat',
    personaId,
    connectionId,
    projectDirectory: options.projectFolder ?? process.cwd(),
    ...(persona?.name ? { title: persona.name } : {}),
    ...(persona?.mcpServers?.length ? { mcpServers: persona.mcpServers } : {}),
    ...(persona?.nativePlugins?.length ? { nativePlugins: persona.nativePlugins } : {}),
    ...(workflows.length ? { workflows } : {}),
  };
}

async function buildWorkflowParams(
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
  const values = await collectParams(config, options);
  return {
    type: 'workflow',
    workflowId: entry.id,
    params: values,
    title: config.name || entry.id,
    connectionId: await resolveConnection(client, options),
    // A workflow can ask for descriptive mode itself; `--descriptive` only adds
    // to that. Ignoring the workflow's own default would silently run it in a
    // different mode here than in the GUI.
    descriptiveMode: options.descriptive || config.descriptiveModeDefault === true,
    iterative: config.iterative,
  };
}

/**
 * Assemble a workflow's input parameters: `--params` JSON first, then `--param
 * name=value` overrides, then the workflow's own defaults. Interactive runs
 * prompt for anything still missing and required; headless runs fail loudly
 * instead, so a scripted run can never silently use a wrong default.
 */
async function collectParams(
  config: WorkflowConfigLike,
  options: SessionCommandOptions,
): Promise<Record<string, unknown>> {
  const values: Record<string, unknown> = {};

  if (options.params) {
    const parsed = JSON.parse(options.params) as Record<string, unknown>;
    Object.assign(values, parsed);
  }
  for (const pair of options.param ?? []) {
    const eq = pair.indexOf('=');
    if (eq <= 0) throw new Error(`--param expects name=value, got '${pair}'`);
    values[pair.slice(0, eq)] = coerce(pair.slice(eq + 1));
  }

  const declared = config.inputParameters ?? [];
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
    const { answer } = await inquirer.prompt<{ answer: string }>([
      {
        type: 'input',
        name: 'answer',
        message: `${p.label ?? p.name}${p.description ? ` (${p.description})` : ''}:`,
      },
    ]);
    values[name] = coerce(answer);
  }
  return values;
}

async function askMessage(): Promise<string> {
  const { text } = await inquirer.prompt<{ text: string }>([
    { type: 'input', name: 'text', message: 'Message:' },
  ]);
  return text;
}

async function askHumanInput(
  request: HumanInputRequest,
): Promise<{ option: string; params?: Record<string, unknown> }> {
  if (request.options.length === 0) {
    throw new Error(`workflow requested input without offering an option: ${request.prompt}`);
  }
  const { option } = await inquirer.prompt<{ option: string }>([
    {
      type: 'select',
      name: 'option',
      message: request.prompt || 'Workflow input required:',
      choices: request.options.map((candidate) => ({
        name: candidate.description
          ? `${candidate.label || candidate.name} — ${candidate.description}`
          : candidate.label || candidate.name,
        value: candidate.name,
      })),
    },
  ]);
  const selected = request.options.find((candidate) => candidate.name === option)!;
  const params: Record<string, unknown> = {};
  for (const parameter of selected.requiredParams ?? []) {
    const { value } = await inquirer.prompt<{ value: string }>([
      {
        type: 'input',
        name: 'value',
        message: `${parameter.label ?? parameter.name}:`,
        validate: (raw: string) => !parameter.required || raw.trim().length > 0 || 'A value is required',
      },
    ]);
    if (value !== '') params[parameter.name] = coerce(value);
  }
  return { option, ...(Object.keys(params).length ? { params } : {}) };
}

/** Turn a CLI string into the obvious JSON scalar, leaving prose alone. */
function coerce(raw: string): unknown {
  const t = raw.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  if (t !== '' && !Number.isNaN(Number(t)) && /^-?\d+(\.\d+)?$/.test(t)) return Number(t);
  return raw;
}
