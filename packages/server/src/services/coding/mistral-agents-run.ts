/**
 * A Mistral Agents run: Mistral's Python SDK (`mistralai-agents`) driven through
 * a small bridge process of ours (python/mistral_agents_bridge.py, which
 * documents the line protocol).
 *
 * The SDK gives an agent no file or shell tools without a sandbox, and its
 * cloud sandbox keeps files away from the project. So the bridge declares our
 * own file and shell tools as SDK client tools: the SDK hands each call back,
 * this module runs it with core's native tools in the project directory, behind
 * the session's permission gate, and answers. The knowledge bridge is attached
 * as a remote MCP server, so knowledge, TODO and hardware-queue tools work as
 * in the other coding agents.
 *
 * One bridge process per run. SDK sessions live in memory, so a conversation
 * is kept on disk as the SDK's own history entries and replayed into a new
 * session when a later run resumes it. Between turns an interactive run stays
 * open for a while (the session shows it as finished; the next message reuses
 * the process, which costs several seconds to start), an unattended one ends.
 *
 * The line protocol (JSON objects with a `type`; the script's header has the fields):
 * - here to the bridge: `start`, `message` (a new turn, or a steer into the running
 *   one), `answer` (an SDK approval), `toolResult`, `interrupt`, `shutdown`;
 * - the bridge to here: `ready`, `started`, `turn_start`, `text`, `message`,
 *   `tool_call`, `tool_result`, `approval`, `clientTool`, `delivered`, `entry`
 *   (a history entry to save), `notice`, `turn_end`, `error`.
 * The API key and the knowledge header travel in the bridge's environment, never in a line.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv';
import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';
import { reapChild, withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';
import { runWithToolAbortSignal } from '@syndatis-agent/core/lib/tool-abort';
import { toolParametersSchema } from '@syndatis-agent/core/lib/tool-schema';
import { runWithWorkingDirectory } from '@syndatis-agent/core/lib/working-directory';
import { createFileSystemPlugin } from '@syndatis-agent/core/plugins/builtin/file-system/index';
import { createShellExecPlugin } from '@syndatis-agent/core/plugins/builtin/shell-exec/index';

import {
  KNOWLEDGE_HEADER_ENV, MISSING_KEY_MESSAGE, MISTRAL_AGENTS_EFFORTS, mistralAgentsCommand, mistralAgentsDir, mistralAgentsEnv,
  mistralAgentsMissingMessage, resolveMistralAgentsKey,
} from '../agent/mistral-agents.js';
import { capAnswer, KNOWLEDGE_MCP_NAME } from '../KnowledgeMcpBridge.js';

import { withImagesNotSent } from './attachments.js';
import { DEFAULT_CODING_MODELS } from './defaults.js';
import type { CodingInputItem, CodingLease, CodingProviderRunner, CodingRun } from './runner.js';

/** Most model calls one turn may make; the SDK's default is no limit, and each call uses the API key. */
const MAX_ITERATIONS = 500;
/** How long the first start may take: `uv` may have to fetch Python and the SDK. */
const READY_TIMEOUT_MS = 10 * 60_000;
/** How long a session takes to open once the SDK is loaded. */
const STARTED_TIMEOUT_MS = 2 * 60_000;
/** After this long without `ready`, the user is told why it takes a while. */
const SLOW_START_MS = 8_000;
/** The longest line the bridge may send. */
const MAX_LINE = 8_000_000;
/** The most history text sent to a resumed session; older entries stay on file. */
const HISTORY_MAX_CHARS = 600_000;
/** The longest tool result kept in the saved history. */
const HISTORY_RESULT_MAX_CHARS = 30_000;
/** What a permission question shows of a long string: its start and its end, so a padded command cannot hide its tail. */
const SHOWN_HEAD_CHARS = 1_000;
const SHOWN_TAIL_CHARS = 500;

/** Why a wait for the bridge ended: the run itself did. */
const STOPPED = 'The run ended.';

const envMs = (name: string, fallback: number): number => {
  const set = Number(process.env[name]);
  return Number.isFinite(set) && set >= 0 ? set : fallback;
};
/** After a turn of an unattended run, how long before the run ends. */
const graceMs = () => envMs('SYNDATIS_MISTRAL_AGENTS_GRACE_MS', 3_000);
/** After a turn of an interactive run, how long the process stays open for the next message. */
const idleMs = () => envMs('SYNDATIS_MISTRAL_AGENTS_IDLE_MS', 5 * 60_000);
/** How long the bridge gets to leave on its own once it has been told to shut down. */
const shutdownMs = () => envMs('SYNDATIS_MISTRAL_AGENTS_SHUTDOWN_MS', 2_000);

/** Resolves when the child has exited, or after `ms`, whichever comes first. */
const exitedWithin = (child: ChildProcessWithoutNullStreams, ms: number): Promise<void> => new Promise((resolve) => {
  if (child.exitCode !== null || child.signalCode !== null) return resolve();
  const done = () => { clearTimeout(timer); child.off('exit', done); resolve(); };
  const timer = setTimeout(done, ms);
  child.once('exit', done);
});

type Entry = Record<string, any>;
type BridgeMessage = Record<string, any>;

// ---- saved conversations -----------------------------------------------------------------------

/** A conversation id as a file name; anything else is not one of ours. */
const SAFE_ID = /^[A-Za-z0-9_-]{8,80}$/;

export function historyFile(id: string): string {
  return join(mistralAgentsDir(), 'conversations', `${id}.jsonl`);
}

/** A conversation file past this size is rewritten down to the replay budget. */
const HISTORY_FILE_MAX_BYTES = 8 * 1024 * 1024;

/**
 * Keep the file from growing without bound: once it passes the cap it is
 * rewritten with what a resume would replay anyway (`repairHistory`'s budget),
 * so a long chat costs a bounded file instead of one that only grows and is
 * parsed whole on every resume.
 */
async function shrinkHistory(id: string): Promise<void> {
  const file = historyFile(id);
  let size = 0;
  try { size = (await stat(file)).size; } catch { return; }
  if (size <= HISTORY_FILE_MAX_BYTES) return;
  const { entries } = await loadHistory(id);
  const kept = entries.map((entry) => JSON.stringify(savedEntry(entry))).join('\n');
  await writeFile(file, `${kept}\n`, { mode: 0o600 });
}

/**
 * Forget a session's saved conversation. Called when the session is deleted:
 * the file holds tool output, and nothing else ever removed it.
 */
export async function removeHistory(id: string): Promise<void> {
  try { await rm(historyFile(id), { force: true }); } catch { /* best effort: an unreadable file is the store's to keep */ }
}

/**
 * The saved entries made consistent for a new session: oldest dropped until
 * they fit `maxChars` (the replay starts at a user message), a tool call
 * with no result (the run was cut off) and a result with no call removed.
 */
export function repairHistory(entries: Entry[], maxChars = HISTORY_MAX_CHARS): { entries: Entry[]; cut: boolean } {
  const size = (entry: Entry) => JSON.stringify(entry).length;
  let start = entries.length;
  let total = 0;
  while (start > 0 && total + size(entries[start - 1]) <= maxChars) { start -= 1; total += size(entries[start]); }
  const cut = start > 0;
  while (start < entries.length && !(entries[start].type === 'message' && entries[start].role === 'user')) start += 1;
  const kept = entries.slice(start);
  const results = new Set(kept.filter((entry) => entry.type === 'tool_result').map((entry) => entry.toolCallId));
  const calls = new Set(kept.filter((entry) => entry.type === 'tool_call').map((entry) => entry.toolCallId));
  return {
    entries: kept.filter((entry) => entry.type === 'tool_call' ? results.has(entry.toolCallId) : entry.type !== 'tool_result' || calls.has(entry.toolCallId)),
    cut,
  };
}

async function loadHistory(id: string): Promise<{ entries: Entry[]; cut: boolean }> {
  let text: string;
  try { text = await readFile(historyFile(id), 'utf8'); } catch { return { entries: [], cut: false }; }
  const entries: Entry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { entries.push(JSON.parse(line) as Entry); } catch { /* a torn last line */ }
  }
  return repairHistory(entries);
}

/** A saved entry, with an over-long tool result cut: the model saw the whole of it once. */
function savedEntry(entry: Entry): Entry {
  const text = typeof entry.result === 'string' ? entry.result : undefined;
  if (entry.type !== 'tool_result' || !text || text.length <= HISTORY_RESULT_MAX_CHARS) return entry;
  return { ...entry, result: `${text.slice(0, HISTORY_RESULT_MAX_CHARS)}\n…[cut in the saved conversation: ${text.length - HISTORY_RESULT_MAX_CHARS} more characters]` };
}

// ---- tools -------------------------------------------------------------------------------------

/**
 * The file and shell tools a run offers: all of them, or the reading ones only for a read-only run.
 * Not fs_cwd: each call runs in the run's directory afresh, so a move would not outlast the call.
 */
export function codingTools(readOnly: boolean): Tool[] {
  const tools = [...createFileSystemPlugin().tools, ...createShellExecPlugin().tools].filter((tool) => tool.name !== 'fs_cwd');
  return readOnly ? tools.filter((tool) => tool.readOnly === true) : tools;
}

/** A string as a permission question shows it: its start and its end around a marked cut that says how much is not shown. */
function shownString(value: string): string {
  if (value.length <= SHOWN_HEAD_CHARS + SHOWN_TAIL_CHARS) return value;
  const hidden = value.length - SHOWN_HEAD_CHARS - SHOWN_TAIL_CHARS;
  return `${value.slice(0, SHOWN_HEAD_CHARS)}\n… [${hidden} of ${value.length} characters not shown] …\n${value.slice(-SHOWN_TAIL_CHARS)}`;
}

/** A call's arguments as a permission question shows them: every long string, nested ones too, cut in the middle. */
export function shownInput<T>(input: T, depth = 0): T {
  if (typeof input === 'string') return shownString(input) as T;
  if (depth > 6 || !input || typeof input !== 'object') return input;
  if (Array.isArray(input)) return input.map((item) => shownInput(item, depth + 1)) as T;
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, shownInput(value, depth + 1)])) as T;
}

/** `client.fs_read` and `syndatis_knowledge.kb_query` as the tool's own name. */
const bareName = (name: string) => name.includes('.') ? name.slice(name.indexOf('.') + 1) : name;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const callKey = (name: string, input: unknown) => `${name}\n${JSON.stringify(input)}`;
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);

function instructionsFor(run: CodingRun, lease: CodingLease, readOnly: boolean, tools: Tool[]): string {
  const names = tools.map((tool) => tool.name).join(', ');
  return [
    `You work in the user's project directory ${run.projectDirectory}. Your tools (${names}) run there, and a relative path starts there.`,
    readOnly ? 'This run is read-only: you can read and search files, and you cannot change files or run commands.'
      : 'File changes and commands follow the user\'s permission settings: most run at once, and only one that a rule denies or the review holds is put to the user, whose refusal comes back as the tool result.',
    lease.instructions,
  ].filter(Boolean).join('\n\n');
}

// ---- the run -----------------------------------------------------------------------------------

export const runMistralAgents: CodingProviderRunner = async (run, emit, permission, signal, lease) => {
  if (signal.aborted) return;
  const input = run.input;
  if (!input) throw new Error('A Mistral Agents run needs its input.');
  const command = mistralAgentsCommand();
  const found = await resolveMistralAgentsKey(run.connectionId);
  if (!found && !command.custom) throw new Error(MISSING_KEY_MESSAGE);
  if (signal.aborted) return;

  const readOnly = run.access !== 'workspace-write';
  const tools = new Map(codingTools(readOnly).map((tool) => [tool.name, tool]));
  const validator = new AjvJsonSchemaValidator();
  const validators = new Map([...tools].map(([name, tool]) => [name, validator.getValidator<Record<string, unknown>>({ ...toolParametersSchema(tool), additionalProperties: false })]));
  const conversationId = run.providerSessionId && SAFE_ID.test(run.providerSessionId) ? run.providerSessionId : randomUUID();
  const resumed = conversationId === run.providerSessionId;
  const saved = resumed ? await loadHistory(conversationId) : { entries: [], cut: false };
  emit({ type: 'provider_session', data: { id: conversationId } });
  if (!run.providerSessionId && readOnly) {
    emit({ type: 'notice', data: { level: 'info', message: `Read-only: Mistral Agents has ${[...tools.keys()].join(', ')} only, and no shell, so it cannot run commands.` } });
  }
  if (run.providerSessionId && saved.entries.length === 0) {
    emit({ type: 'notice', data: { level: 'warning', message: 'The earlier messages of this chat are not on file for Mistral Agents, so it starts without them.' } });
  } else if (saved.cut) {
    emit({ type: 'notice', data: { level: 'info', message: 'Only the most recent part of this chat was sent to Mistral Agents; the rest is too long to replay.' } });
  }

  const effort = run.effort && MISTRAL_AGENTS_EFFORTS.includes(run.effort) ? run.effort : undefined;
  if (run.effort && !effort) emit({ type: 'notice', data: { level: 'warning', message: `Mistral Agents takes no effort "${run.effort}"; it runs at the model's default.` } });
  const knowledge = lease.url ? [{ name: KNOWLEDGE_MCP_NAME, url: lease.url, headerEnv: { Authorization: KNOWLEDGE_HEADER_ENV } }] : [];
  const mutating = [...tools.values()].filter((tool) => tool.readOnly !== true).map((tool) => tool.name);

  const directory = await runDirectory();
  // A Stop that came while the history was read or the directory made has no listener to reach yet.
  if (signal.aborted) return;
  const launch = withParentDeathSignal(command.command, command.args);
  const child = spawn(launch.command, launch.args, {
    cwd: directory, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: mistralAgentsEnv({
      ...(found ? { MISTRAL_API_KEY: found.key, MISTRAL_CLIENT_API_KEY: found.key } : {}),
      [KNOWLEDGE_HEADER_ENV]: `Bearer ${lease.token}`,
    }),
  }) as ChildProcessWithoutNullStreams;
  const secrets = [found?.key, lease.token].filter((value): value is string => !!value);
  const redact = (text: string) => secrets.reduce((out, secret) => out.split(secret).join('[secret]'), text);
  /** Redact before anything the bridge said reaches the transcript, not only the stderr tail. */
  const redacted = (text: string) => redact(String(text));
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-6000); });

  let ended = false;
  let failure: Error | undefined;
  let aborting = false;
  /** The bridge has opened its session and takes messages. */
  let opened = false;
  let turnActive = false;
  /** The id the bridge gave the turn that runs, and the ids of turns this run ended itself, whose own end is then ignored. */
  let activeTurnId: string | undefined;
  const settled = new Set<string>();
  /** The run told its session the turn was over and sits waiting for the next message. */
  let idle = false;
  let lastText = '';
  /** Text of messages still being written, by entry: kept for the user when a stop or failure cuts one short. */
  const streaming = new Map<string, string>();
  const waiting: CodingInputItem[] = [];
  /** Calls the SDK's own approval already put to the user, so the tool call does not ask again. */
  const approved = new Map<string, number>();
  const toolRuns = new Set<AbortController>();
  /** Changes to the project run one at a time; reads run alongside. */
  let changes: Promise<unknown> = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;
  const clearTimer = () => { if (timer) clearTimeout(timer); timer = undefined; };
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  const end = (error?: Error) => {
    if (ended) return;
    ended = true;
    if (error && !signal.aborted) failure ??= error;
    clearTimer();
    finish();
  };
  const arm = (ms: number) => {
    clearTimer();
    timer = setTimeout(() => { if (!turnActive && waiting.length === 0) end(); }, ms);
    timer.unref?.();
  };

  const send = (message: BridgeMessage) => {
    if (ended) return;
    try { child.stdin.write(`${JSON.stringify(message)}\n`); } catch { /* the exit handler reports it */ }
  };
  const tail = () => stderr.trim() ? ` ${redact(stderr.trim().slice(-1500))}` : '';
  const waiters = new Map<string, (message: BridgeMessage) => void>();
  const waitFor = (type: string, ms: number, what: string) => new Promise<BridgeMessage>((resolve, reject) => {
    const timeout = setTimeout(() => { waiters.delete(type); reject(new Error(`${what} did not answer within ${Math.round(ms / 1000)} s.${tail()}`)); }, ms);
    waiters.set(type, (message) => { clearTimeout(timeout); resolve(message); });
    void finished.then(() => { clearTimeout(timeout); reject(new Error(STOPPED)); });
  });

  child.on('error', (error: NodeJS.ErrnoException) => end(new Error(error.code === 'ENOENT' ? mistralAgentsMissingMessage(command) : `Could not start the Mistral Agents bridge (${error.code ?? error.message}).`)));
  // `close`, not `exit`: by then the bridge's last lines (a fatal error among them) have been read.
  // Behind `setpriv` a missing command is its exit status 127, not a spawn error.
  child.on('close', (code, sig) => {
    if (!ended) end(new Error(code === 127 ? mistralAgentsMissingMessage(command) : `The Mistral Agents bridge exited (${code ?? sig}).${tail()}`));
  });
  child.stdin.on('error', () => { /* the exit handler reports it */ });

  // ---- persistence of the conversation ----
  let writing: Promise<void> = Promise.resolve();
  const save = (entry: Entry) => {
    writing = writing.then(async () => {
      await mkdir(join(mistralAgentsDir(), 'conversations'), { recursive: true, mode: 0o700 });
      await appendFile(historyFile(conversationId), `${JSON.stringify(savedEntry(entry))}\n`, { mode: 0o600 });
      await shrinkHistory(conversationId);
    }).catch((error) => { emit({ type: 'notice', data: { level: 'warning', message: `The conversation could not be saved for a later resume (${errorText(error)}).` } }); });
  };

  // ---- turns ----
  /** Messages sent and not yet reported taken: whether the session knows them (`real`), and whether one started the turn. */
  const posted = new Map<string, { real: boolean; starts: boolean }>();
  let postings = 0;
  const post = (item: CodingInputItem, starts: boolean) => {
    const id = item.id ?? `run-${++postings}`;
    posted.set(id, { real: item.id !== undefined, starts });
    // The bridge sends text: the SDK's session takes a message as a string.
    if (item.images?.length) emit({ type: 'notice', data: { level: 'warning', message: 'Mistral Agents takes no images here: they were not sent.' } });
    send({ type: 'message', id, text: withImagesNotSent(item.text, item.images, 'Mistral Agents') });
  };

  /** The session reads running again: a turn it did not start itself has begun. */
  const wake = () => {
    if (!idle) return;
    idle = false;
    clearTimer();
    emit({ type: 'coding_turn_start', data: {} });
  };

  const startTurn = (item: CodingInputItem) => {
    if (input.isCancelled(item.id)) { afterTurn(); return; }
    clearTimer();
    wake();
    turnActive = true;
    post(item, true);
  };

  /** What follows a turn: the next waiting message, or the wait for one, or the end of the run. */
  const afterTurn = () => {
    if (ended || turnActive) return;
    const next = waiting.shift();
    if (next) { startTurn(next); return; }
    if (run.idleEndMs !== undefined) { arm(graceMs()); return; }
    // The session reads finished, and the process stays for the next message.
    idle = true;
    emit({ type: 'coding_turn_end', data: { background: [] } });
    arm(idleMs());
  };

  const turnEnded = (message: BridgeMessage) => {
    // The end of a turn that was already ended here, or a second end of one turn.
    const already = typeof message.turnId === 'string' && settled.delete(message.turnId);
    if (already || !turnActive) return;
    turnActive = false;
    activeTurnId = undefined;
    const failed = message.state === 'failed';
    const reason = isRecord(message.error) ? String(message.error.message ?? '') : '';
    for (const text of streaming.values()) if (text.trim() && message.state !== 'completed') emit({ type: 'message_assistant', data: { content: text } });
    streaming.clear();
    if (failed) {
      const hint = /\b40[13]\b|unauthori[sz]ed|invalid api key|forbidden/i.test(reason) ? ' Check the API key of this connection.' : '';
      emit({ type: 'notice', data: { level: 'error', message: redacted(`Mistral Agents turn failed: ${reason || 'no reason given'}.${hint}`) } });
    } else if (message.stopReason === 'iteration_limit') {
      emit({ type: 'notice', data: { level: 'warning', message: `The agent stopped after ${MAX_ITERATIONS} model calls in one turn. Send a message to let it continue.` } });
    } else if (message.state === 'unknown') {
      emit({ type: 'notice', data: { level: 'warning', message: 'Mistral Agents ended the turn in a way this client does not know.' } });
    }
    emit({ type: 'coding_result', data: { text: lastText || String(message.text ?? ''), ...(failed ? { failed: true } : {}) } });
    lastText = '';
    if (failed && waiting.length === 0) { end(new Error(reason || 'The Mistral Agents turn failed.')); return; }
    if (aborting) { end(); return; }
    afterTurn();
  };

  // ---- calls the SDK hands back ----
  const ask = async (name: string, args: Record<string, unknown>): Promise<boolean> => {
    // The shown copy is cut for the eye; a gate that grades the call needs the arguments as they will run.
    const description = tools.get(name)?.description;
    try {
      return await permission(name, shownInput(args), { arguments: args, shown: shownInput(args), ...(description ? { description } : {}) });
    } catch { return false; }
  };

  const approval = async (message: BridgeMessage) => {
    if (ended) return;
    const name = String(message.name ?? bareName(String(message.tool ?? '')));
    const args = isRecord(message.input) ? message.input : {};
    const allow = await ask(name, args);
    if (allow) { const key = callKey(name, args); approved.set(key, (approved.get(key) ?? 0) + 1); }
    send({ type: 'answer', callbackId: message.id, allow });
  };

  const clientTool = async (message: BridgeMessage) => {
    if (ended) return;
    const answer = (text: string, error = false) => send({ type: 'toolResult', id: message.id, ...(error ? { error: text } : { result: text }) });
    const name = bareName(String(message.name ?? ''));
    const tool = tools.get(name);
    if (!tool) { answer(`${name} is not a tool of this run.${readOnly ? ' This run is read-only.' : ''}`, true); return; }
    const args = isRecord(message.arguments) ? message.arguments : {};
    const checked = validators.get(name)!(args);
    if (!checked.valid) { answer(`Invalid arguments for ${name}: ${checked.errorMessage}`, true); return; }
    const execute = async () => {
      // The run may have ended while this call waited for its turn or for the user.
      if (ended || signal.aborted) { answer('The run ended before this call ran.', true); return; }
      const controller = new AbortController();
      toolRuns.add(controller);
      try {
        const result = await runWithWorkingDirectory(run.projectDirectory, () => runWithToolAbortSignal(controller.signal, () => tool.executor(checked.data)));
        const raw = typeof result === 'string' ? result : result.content;
        let failed = false;
        try { failed = JSON.parse(raw).ok === false; } catch { /* a text result */ }
        answer(capAnswer(raw, name), failed);
      } catch (error) { answer(redacted(errorText(error)), true); }
      finally { toolRuns.delete(controller); }
    };
    if (tool.readOnly === true) { await execute(); return; }
    // The SDK may have asked already (its policy covers the changing tools); if not, ask here.
    const key = callKey(name, checked.data);
    const known = approved.get(key) ?? 0;
    if (known > 0) approved.set(key, known - 1);
    else if (!(await ask(name, checked.data))) { answer('The user refused this call.', true); return; }
    const turn = changes.then(execute);
    changes = turn.catch(() => {});
    await turn;
  };

  /** The bridge reported something wrong with the running turn that it could not tie to a message: the turn is over, as failed. */
  const failTurn = (reason: string) => {
    send({ type: 'interrupt' });
    if (activeTurnId) settled.add(activeTurnId);
    turnEnded({ type: 'turn_end', state: 'failed', error: { message: redacted(reason) } });
  };

  /** A call this module could not handle at all is the model's error, not the server's. */
  const failedCall = (message: BridgeMessage, error: unknown) => {
    if (message.type === 'approval') send({ type: 'answer', callbackId: message.id, allow: false });
    else send({ type: 'toolResult', id: message.id, error: redacted(errorText(error)) });
  };

  const onBridge = (message: BridgeMessage) => {
    const waiter = waiters.get(message.type);
    if (waiter) { waiters.delete(message.type); waiter(message); }
    switch (message.type) {
      case 'turn_start': turnActive = true; activeTurnId = typeof message.turnId === 'string' ? message.turnId : undefined; wake(); return;
      case 'text': streaming.set(message.entryId, (streaming.get(message.entryId) ?? '') + String(message.delta ?? '')); return;
      case 'message':
        streaming.delete(message.entryId);
        lastText = String(message.text ?? '');
        emit({ type: 'message_assistant', data: { content: lastText } });
        return;
      case 'tool_call': emit({ type: 'tool_call', data: { id: message.id, name: message.name, arguments: message.arguments } }); return;
      case 'tool_result': emit({ type: 'tool_result', data: { id: message.id, name: message.name, ...(message.error !== undefined ? { error: message.error } : { result: message.result }) } }); return;
      case 'approval': void approval(message).catch((error) => failedCall(message, error)); return;
      case 'clientTool': void clientTool(message).catch((error) => failedCall(message, error)); return;
      case 'delivered':
        if (posted.get(message.id)?.real) emit({ type: 'coding_delivered', data: { ids: [message.id], mode: message.mode === 'steer' ? 'steer' : 'queue' } });
        posted.delete(message.id);
        return;
      case 'entry': if (isRecord(message.entry)) save(message.entry); return;
      case 'notice': emit({ type: 'notice', data: { level: message.level === 'error' ? 'error' : message.level === 'warning' ? 'warning' : 'info', message: redacted(message.message ?? '') } }); return;
      case 'turn_end': turnEnded(message); return;
      case 'error':
        if (message.fatal) { end(new Error(`${String(message.message ?? 'The Mistral Agents bridge failed.')}${tail()}`)); return; }
        if (message.id && posted.has(message.id)) {
          const refused = posted.get(message.id)!;
          posted.delete(message.id);
          if (refused.real) emit({ type: 'coding_undelivered', data: { ids: [message.id], error: String(message.message ?? '') } });
          else emit({ type: 'notice', data: { level: 'error', message: redacted(message.message ?? '') } });
          // The message that was to start the turn did not: the run waits for the next one.
          if (refused.starts) { turnActive = false; afterTurn(); }
        } else {
          const reason = String(message.message ?? 'The Mistral Agents bridge reported an error.');
          // Nothing else would end the turn it concerns, and the session would read running for ever.
          if (turnActive) failTurn(reason);
          else emit({ type: 'notice', data: { level: 'error', message: redacted(reason) } });
        }
        return;
      default:
    }
  };

  // Lines are split here, not by readline, so a line that never ends is refused while it is read, not after.
  const decoder = new StringDecoder('utf8');
  let pending = '';
  const handleLine = (line: string) => {
    if (ended || !line.trim()) return;
    let message: BridgeMessage;
    try { message = JSON.parse(line) as BridgeMessage; } catch { return; }
    try { onBridge(message); } catch (error) { end(error instanceof Error ? error : new Error(String(error))); }
  };
  const onData = (chunk: Buffer) => {
    if (ended) return;
    const scanFrom = pending.length;
    pending += decoder.write(chunk);
    let newline = pending.indexOf('\n', scanFrom);
    while (newline >= 0 && !ended) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      handleLine(line);
      newline = pending.indexOf('\n');
    }
    if (pending.length > MAX_LINE) {
      pending = '';
      end(new Error('The Mistral Agents bridge sent a line over the 8 MB limit.'));
    }
  };
  child.stdout.on('data', onData);
  child.stdout.on('end', () => { pending += decoder.end(); if (pending) handleLine(pending); pending = ''; });

  // Input: the run's first message, then what the session sends while it runs.
  const pump = (async () => {
    for await (const item of input.items()) {
      if (ended) break;
      if (!item.query) continue;
      if (!opened) waiting.push(item);
      else if (!turnActive) startTurn(item);
      else if (item.priority === 'next') post(item, false);
      else waiting.push(item);
    }
  })();

  const abort = () => {
    aborting = true;
    for (const controller of toolRuns) controller.abort(new Error('Execution interrupted by user'));
    if (turnActive) {
      send({ type: 'interrupt' });
      // The SDK ends the turn itself; if it does not, the run ends anyway.
      const backstop = setTimeout(() => end(), 3_000);
      backstop.unref?.();
    } else end();
  };
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();

  try {
    const slow = setTimeout(() => emit({ type: 'notice', data: { level: 'info', message: 'Still preparing the Python environment for Mistral Agents: uv installs the SDK the first time.' } }), SLOW_START_MS);
    try { await waitFor('ready', READY_TIMEOUT_MS, 'The Mistral Agents bridge'); } finally { clearTimeout(slow); }
    send({
      type: 'start', model: run.model || DEFAULT_CODING_MODELS['mistral-agents'], ...(effort ? { effort } : {}),
      instructions: instructionsFor(run, lease, readOnly, [...tools.values()]), cwd: run.projectDirectory, maxIterations: MAX_ITERATIONS,
      mcp: knowledge,
      tools: [...tools.values()].map((tool) => ({ name: tool.name, description: tool.description ?? tool.name, schema: toolParametersSchema(tool) })),
      askTools: mutating,
      ...(saved.entries.length ? { history: saved.entries } : {}),
    });
    await waitFor('started', STARTED_TIMEOUT_MS, 'The Mistral Agents session');
    opened = true;
    const first = waiting.shift();
    if (first) startTurn(first);
    await finished;
  } catch (error) {
    if (!signal.aborted && !ended && errorText(error) !== STOPPED) failure ??= error instanceof Error ? error : new Error(String(error));
  } finally {
    // From here no call may start: one the user allows later finds the run over.
    ended = true;
    signal.removeEventListener('abort', abort);
    clearTimer();
    for (const controller of toolRuns) controller.abort(new Error('The run ended'));
    // What was still waiting goes back to the session, undelivered.
    const left = waiting.splice(0).filter((item) => item.id).map((item) => item.id!);
    if (left.length) emit({ type: 'coding_undelivered', data: { ids: left, error: signal.aborted ? 'stopped' : 'the run ended' } });
    input.close();
    await pump.catch(() => {});
    await writing;
    child.stdout.off('data', onData);
    try { child.stdin.write(`${JSON.stringify({ type: 'shutdown' })}\n`); child.stdin.end(); } catch { /* already gone */ }
    // SIGTERM right behind the line can kill the bridge before it has read it, and
    // before it has closed the SDK session; it gets a moment to leave by itself.
    await exitedWithin(child, shutdownMs());
    await reapChild(child);
  }
  if (failure && !signal.aborted) throw failure;
};

/** The directory the bridge runs in: ours, never the project, so nothing of the SDK lands in the user's tree. */
async function runDirectory(): Promise<string> {
  const dir = join(mistralAgentsDir(), 'run');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}
