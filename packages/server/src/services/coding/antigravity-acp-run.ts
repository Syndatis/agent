/**
 * An Antigravity run: the stock `agy acp` binary driven over the Agent Client
 * Protocol (JSON-RPC over stdio), one process per run.
 *
 * Google's terms for Antigravity allow exactly this (a third-party UI wrapping
 * the unmodified harness through ACP) and forbid more: so this spawns only
 * `agy`, never reads its credentials, never passes `--dangerously-skip-permissions`
 * (every permission request goes through the session's gate), uses it only as a
 * coding session, and does not retry against quota errors.
 *
 * Flow (checked live against agy 1.5.22 unless said otherwise): `initialize`, then
 * `session/resume` or `session/load` for a chat that has a session of its own,
 * else `session/new`; model, effort and mode through `session/set_config_option`; then
 * one `session/prompt` per turn. A prompt sent while a turn runs steers it: agy
 * answers the running prompt `end_turn` at once and the new one at the turn's
 * real end, so a turn lasts until every prompt in flight has answered. ACP has
 * no goals and no background wakeups, so the run ends when a turn has ended and
 * nothing waits; the chat's next message starts a new run that resumes.
 *
 * Stopping needs no more than reaping the front process (checked live, agy 1.5.22):
 * the front `agy acp --process-per-session` starts one `agy acp --worker`, which runs
 * each command in a session of its own. `session/cancel` kills the running command and
 * leaves both agy processes; SIGTERM, and also SIGKILL, of the front takes the worker
 * and the command with it within seconds. So no process group is signalled here.
 */
import { realpathSync } from 'node:fs';
import path from 'node:path';

import type { SessionAttachment } from '@syndatis-agent/session-view';

import { acpInitializeParams, AcpError, configChoices, findConfigOption, redact, spawnAcpAgent, type AcpConfigOption } from '../agent/acp-peer.js';
import { antigravityBinary, antigravityEnv, antigravityMissingMessage, ANTIGRAVITY_SIGN_IN_HINT } from '../agent/antigravity.js';
import { KNOWLEDGE_MCP_NAME } from '../KnowledgeMcpBridge.js';

import { withImagesNotSent } from './attachments.js';
import type { CodingInput, CodingInputItem, CodingLease, CodingProviderRunner, CodingRun } from './runner.js';

/**
 * Tool kinds a read-only run refuses without asking, and the ones it allows
 * without asking when they stay inside the working directory. `fetch` reaches
 * the network and anything else is unknown: both go to the session's gate.
 */
const READ_ONLY_REFUSED = new Set(['edit', 'delete', 'move', 'execute']);
const READ_ONLY_ALLOWED = new Set(['read', 'search', 'think']);

/** How agy names an MCP server's tool: eagerly as `mcp_<server>_<tool>`, or lazily via `call_mcp_tool`. */
const OWN_TOOL_PREFIX = `mcp_${KNOWLEDGE_MCP_NAME}_`;
const LAZY_MCP_TOOL = 'call_mcp_tool';

/** The knowledge-bridge tool name an agy call targets, whether loaded eagerly or lazily. */
export function ownBridgeTool(name: unknown, rawInput: unknown): string | undefined {
  if (typeof name !== 'string') return undefined;
  if (name.startsWith(OWN_TOOL_PREFIX)) return name.slice(OWN_TOOL_PREFIX.length);
  if (name !== LAZY_MCP_TOOL || !rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined;
  const input = rawInput as Record<string, unknown>;
  return input.ServerName === KNOWLEDGE_MCP_NAME && typeof input.ToolName === 'string' && input.ToolName ? input.ToolName : undefined;
}

/** A quota, rate-limit or sign-in refusal: asking again only spends more of the account's allowance. */
const NO_RETRY = /quota|rate.?limit|resource.?exhausted|too many requests|\b429\b/i;
export function refusesRetry(error: unknown): boolean {
  return (error instanceof AcpError && error.code === -32000) || NO_RETRY.test(error instanceof Error ? error.message : String(error));
}

/** `target` resolved through symlinks as far as it exists, so a link out of the directory shows as outside. */
function realish(target: string): string {
  try { return realpathSync(target); } catch {
    const parent = path.dirname(target);
    return parent === target ? target : path.join(realish(parent), path.basename(target));
  }
}

/**
 * Whether every location a tool call reports lies inside `directory`.
 *
 * A call that reports none passes: ACP documents `locations` as display
 * metadata, not a grant of access, and an agent that means to reach outside
 * simply asks nothing — so this shapes an answer, it does not confine. A
 * read-only run is confined by agy's own sandbox mode; what keeps an
 * out-of-directory read out of the transcript is the agent's cooperation.
 */
function insideDirectory(directory: string, locations: unknown): boolean {
  if (locations === undefined || locations === null) return true;
  if (!Array.isArray(locations)) return false;
  const root = realish(directory);
  return locations.every((location) => {
    if (typeof location?.path !== 'string') return false;
    const relative = path.relative(root, realish(path.resolve(directory, location.path)));
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  });
}

/**
 * The names of the tools our knowledge bridge really offers, asked of the bridge
 * itself with the run's lease (the list depends on the run: read-only, TODO).
 * Empty when it cannot be asked, so nothing is let through unasked.
 */
export async function bridgeToolNames(lease: Pick<CodingLease, 'url' | 'token'>, signal?: AbortSignal): Promise<Set<string>> {
  if (!lease.url) return new Set();
  try {
    const response = await fetch(lease.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${lease.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
    });
    if (!response.ok) return new Set();
    const text = await response.text();
    // The transport answers as a JSON body or as one server-sent event.
    const bodies = response.headers.get('content-type')?.includes('json') ? [text]
      : text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5));
    for (const body of bodies) {
      const tools = JSON.parse(body)?.result?.tools;
      if (Array.isArray(tools)) return new Set(tools.map((tool: { name?: unknown }) => tool?.name).filter((name): name is string => typeof name === 'string'));
    }
  } catch { /* the gate asks about every tool then */ }
  return new Set();
}

/** The `agy acp` command line for a run. `--process-per-session` is what lets the agent reach our HTTP MCP server. */
export function antigravityAcpArgs(run: Pick<CodingRun, 'access'>): string[] {
  return ['acp', '--process-per-session', ...(run.access === 'workspace-write' ? [] : ['--sandbox'])];
}

type RunInput = Pick<CodingInput, 'items' | 'isCancelled' | 'close'>;

/** A prompt as ACP content blocks: the images first, then the text (none when an image-only message has no text). */
export function acpPrompt(text: string, images?: SessionAttachment[]): Array<Record<string, unknown>> {
  return [
    ...(images ?? []).map((image) => ({ type: 'image', mimeType: image.mimeType, data: image.data })),
    ...(text || !images?.length ? [{ type: 'text', text }] : []),
  ];
}

/** A run started without a live input takes its one prompt and ends. */
function singlePrompt(prompt: string, images?: SessionAttachment[]): RunInput {
  return {
    async *items() { if (prompt || images?.length) yield { text: prompt, query: true, ...(images?.length ? { images } : {}) }; },
    isCancelled: () => false,
    close: () => {},
  };
}

interface ToolState {
  title?: string;
  kind?: string;
  name?: string;
  rawInput?: unknown;
  rawOutput?: unknown;
  content?: any[];
  locations?: unknown;
  status?: string;
  emittedName?: string;
  done: boolean;
  /** Why we refused this call's permission request, when we did. */
  refusal?: string;
}

const cut = (value: unknown, max = 8000): string => {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/** The text of a tool call's `content` items; a diff is what a call would change, so it counts only when the call succeeded. */
function contentText(content: any[] | undefined, withDiffs: boolean): string {
  const lines: string[] = [];
  for (const item of content ?? []) {
    if (item?.type === 'content' && item.content?.type === 'text' && typeof item.content.text === 'string') lines.push(item.content.text);
    else if (withDiffs && item?.type === 'diff' && typeof item.path === 'string') lines.push(`Changed ${item.path}`);
  }
  return lines.join('\n');
}

/** A failed call's output as the text the transcript shows (agy answers a killed command with `{output, exit_code}`). */
function errorText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object' && typeof (output as { output?: unknown }).output === 'string') return (output as { output: string }).output;
  return output === undefined || output === null ? '' : cut(output);
}

/** What the agent changed, as a diff item gives it, for the call's arguments. */
function diffChanges(content: any[] | undefined): Array<Record<string, string>> {
  return (content ?? []).filter((item) => item?.type === 'diff' && typeof item.path === 'string').map((item) => ({
    path: item.path, ...(typeof item.oldText === 'string' ? { oldText: cut(item.oldText) } : {}), newText: cut(item.newText ?? ''),
  }));
}

/**
 * Run `agy acp` until nothing is left to do: the turn the run was started
 * with, and the messages queued behind it.
 */
export const runAntigravityAcp: CodingProviderRunner = async (run, emit, permission, signal, lease) => {
  if (signal.aborted) return;
  const input = run.input ?? singlePrompt(run.prompt, run.images);
  const cwd = path.resolve(run.projectDirectory);
  const readOnly = run.access !== 'workspace-write';
  const notice = (message: string, level: 'info' | 'warning' | 'error' = 'warning') => emit({ type: 'notice', data: { level, message } });

  let sessionId: string | undefined;
  /** Updates the agent replays while it loads a session are not new events. */
  let replaying = false;
  let ready = false;
  let ended = false;
  let cancelling = false;
  let failure: Error | undefined;
  let configOptions: AcpConfigOption[] = [];
  /** Said ahead of the run's first prompt when the agent has no system prompt to put it in. */
  let preface = '';
  let readOnlyNoticed = false;
  let canClose = false;
  /** The agent takes image content blocks in a prompt (`promptCapabilities.image`; agy 1.5.26 does). */
  let takesImages = false;
  /** Messages waiting for the running turn to end (queued, or a steer that was not taken). */
  const waiting: CodingInputItem[] = [];
  /** Prompts sent and not answered: a turn, and any steers into it. */
  const inFlight = new Set<{ item: CodingInputItem; kind: 'turn' | 'steer' }>();
  let turnPending = false;
  let turnNumber = 0;
  let stopReason: string | undefined;
  let turnError: unknown;
  let lastText = '';
  let streaming: { id?: string; text: string } | undefined;
  const tools = new Map<string, ToolState>();
  const plannedTurns = new Set<number>();
  const pendingPermissions = new Set<() => void>();
  let ownTools: Promise<Set<string>> | undefined;
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  let forceEnd: NodeJS.Timeout | undefined;

  const end = (error?: Error) => {
    if (ended) return;
    ended = true;
    if (error && !signal.aborted) failure ??= error;
    if (forceEnd) clearTimeout(forceEnd);
    finish();
  };

  const agent = spawnAcpAgent({
    command: antigravityBinary(), args: antigravityAcpArgs(run), cwd, env: antigravityEnv(),
    name: 'Antigravity', missing: antigravityMissingMessage(), secrets: [lease.token],
  }, {
    onNotification: (method, params) => notification(method, params),
    onRequest: (method, params) => serverRequest(method, params),
    onFailure: (error) => end(error),
  });
  const peer = agent.peer;

  /** An error as the user reads it: `-32000` is the CLI asking to be signed in. */
  const describe = (error: unknown, signingIn = false): string => {
    if (error instanceof AcpError && error.code === -32000 && (signingIn || /auth|sign.?in|log.?in|credential/i.test(error.message))) return ANTIGRAVITY_SIGN_IN_HINT;
    return redact(error instanceof Error ? error.message : String(error), [lease.token]);
  };

  // --- what the agent streams -------------------------------------------------

  /** A message ends when a new one starts, a tool call begins or the turn ends. */
  const flushText = () => {
    if (!streaming) return;
    const text = streaming.text;
    streaming = undefined;
    if (!text.trim()) return;
    lastText = text;
    emit({ type: 'message_assistant', data: { content: text } });
  };

  const toolName = (tool: ToolState) => tool.name || tool.kind || tool.title || 'tool';

  const toolUpdate = (update: any) => {
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : undefined;
    if (!id) return;
    const tool = tools.get(id) ?? { done: false };
    tools.set(id, tool);
    // A null or missing field keeps what the call had (the protocol's rule for updates).
    for (const key of ['title', 'kind', 'name', 'status'] as const) if (typeof update[key] === 'string') tool[key] = update[key];
    if (update.rawInput !== undefined && update.rawInput !== null) tool.rawInput = update.rawInput;
    if (update.rawOutput !== undefined && update.rawOutput !== null) tool.rawOutput = update.rawOutput;
    if (Array.isArray(update.content)) tool.content = update.content;
    if (Array.isArray(update.locations)) tool.locations = update.locations;
    flushText();
    if (tool.emittedName === undefined) {
      tool.emittedName = toolName(tool);
      const changes = diffChanges(tool.content);
      emit({ type: 'tool_call', data: { id, name: tool.emittedName, arguments: tool.rawInput ?? {
        title: tool.title, ...(tool.locations ? { locations: tool.locations } : {}), ...(changes.length ? { changes } : {}) } } });
    }
    if (!tool.done && (tool.status === 'completed' || tool.status === 'failed')) {
      tool.done = true;
      // agy answers a write with an empty `rawOutput` and puts what it did in `content`.
      const raw = tool.rawOutput;
      const blank = raw === undefined || raw === '' || (typeof raw === 'object' && raw !== null && !Array.isArray(raw) && Object.keys(raw).length === 0);
      const failed = tool.status === 'failed';
      const output = blank ? contentText(tool.content, !failed) : raw;
      emit({ type: 'tool_result', data: { id, name: tool.emittedName, ...(failed ? { error: errorText(output) || tool.refusal || 'The tool call failed.' } : { result: output }) } });
    }
  };

  const plan = (update: any) => {
    const entries = Array.isArray(update.entries) ? update.entries : [];
    const asList = { type: 'todo_list', items: entries.map((entry: any) => ({ text: String(entry?.content ?? ''), completed: entry?.status === 'completed' })) };
    const id = `plan_${turnNumber}`;
    flushText();
    if (!plannedTurns.has(turnNumber)) { plannedTurns.add(turnNumber); emit({ type: 'tool_call', data: { id, name: 'todo_list', arguments: asList } }); }
    emit({ type: 'tool_result', data: { id, name: 'todo_list', result: asList } });
  };

  const notification = (method: string, params: any) => {
    if (method !== 'session/update' || replaying) return;
    if (typeof params.sessionId === 'string' && sessionId && params.sessionId !== sessionId) return;
    const update = params.update;
    if (!update || typeof update.sessionUpdate !== 'string') return;
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        if (update.messageId && streaming?.id && update.messageId !== streaming.id) flushText();
        streaming ??= { text: '' };
        if (update.messageId) streaming.id ??= update.messageId;
        if (update.content?.type === 'text' && typeof update.content.text === 'string') streaming.text += update.content.text;
        return;
      }
      case 'tool_call':
      case 'tool_call_update':
        toolUpdate(update);
        return;
      case 'plan':
        plan(update);
        return;
      case 'config_option_update':
        if (Array.isArray(update.configOptions)) configOptions = update.configOptions;
        return;
      // Reasoning, commands, modes, usage and variants not known here are not shown.
      default:
    }
  };

  // --- permissions ---------------------------------------------------------------

  /** Answer a permission request: the policy for a read-only run, else the session's gate (the user). */
  const permissionRequest = async (params: any): Promise<unknown> => {
    const cancelled = { outcome: { outcome: 'cancelled' } };
    if (cancelling || ended) return cancelled;
    const call = params.toolCall ?? {};
    if (typeof call.toolCallId === 'string') toolUpdate(call);
    const known = typeof call.toolCallId === 'string' ? tools.get(call.toolCallId) : undefined;
    const options: Array<{ optionId?: string; kind?: string }> = Array.isArray(params.options) ? params.options : [];
    const choose = (...kinds: string[]) => { for (const kind of kinds) { const hit = options.find((option) => option.kind === kind && typeof option.optionId === 'string'); if (hit) return hit.optionId; } return undefined; };
    const kind: string | undefined = call.kind ?? known?.kind;
    const name = call.name ?? known?.name ?? kind ?? call.title ?? 'tool';
    const rawInput = call.rawInput ?? known?.rawInput;
    const title = call.title ?? known?.title;
    const detail: Record<string, unknown> = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? { ...(title ? { title } : {}), ...rawInput } : { ...(title ? { title } : {}), ...(rawInput !== undefined ? { rawInput } : {}) };
    if (!rawInput && (call.locations ?? known?.locations)) detail.locations = call.locations ?? known?.locations;

    let allowed: boolean;
    let refusal = 'Refused: the user did not allow it.';
    const ownName = call.name ?? known?.name;
    // Only a tool the bridge really has, under agy's exact eager or lazy shape: another MCP server's tool is the user's to allow.
    const bridgeTool = ownBridgeTool(ownName, rawInput);
    const own = bridgeTool !== undefined && (await (ownTools ??= bridgeToolNames(lease, signal))).has(bridgeTool);
    if (own) allowed = true;
    else if (readOnly && kind && READ_ONLY_REFUSED.has(kind)) {
      allowed = false;
      refusal = 'Refused: this run is read-only.';
      if (!readOnlyNoticed) { readOnlyNoticed = true; notice('This run is read-only, so edits and commands Antigravity tries are refused. Start a workspace-write chat to allow them.', 'info'); }
    } else if (readOnly && kind && READ_ONLY_ALLOWED.has(kind) && insideDirectory(cwd, call.locations ?? known?.locations)) allowed = true;
    else {
      let release!: () => void;
      const stop = new Promise<void>((resolve) => { release = resolve; });
      pendingPermissions.add(release);
      try {
        const decision = await Promise.race([permission(String(name), detail), stop.then(() => undefined)]);
        if (decision === undefined || cancelling || ended) return cancelled;
        allowed = decision;
      } catch { allowed = false; } finally { pendingPermissions.delete(release); }
    }
    if (!allowed && known) known.refusal = refusal;
    // An outcome we cannot name an option for is a cancel: never an approval we
    // did not give. `allow_always` is refused here on purpose — ACP reads it as
    // a remembered decision the agent then stops asking about, so answering it
    // for "Allow once" would withdraw a veto the user kept.
    const optionId = allowed ? choose('allow_once') : choose('reject_once', 'reject_always');
    if (!optionId) {
      if (allowed) notice(`Antigravity offered no way to allow ${String(name)}, so it was cancelled.`);
      return cancelled;
    }
    return { outcome: { outcome: 'selected', optionId } };
  };

  const serverRequest = async (method: string, params: any): Promise<unknown> => {
    if (method === 'session/request_permission') return permissionRequest(params);
    // No fs or terminal capability was offered: the agent uses its own tools.
    throw new AcpError(`Method not found: ${method}`, -32601);
  };

  // --- turns ---------------------------------------------------------------------

  const finishTurn = () => {
    turnPending = false;
    flushText();
    const reason = stopReason;
    const error = turnError;
    stopReason = undefined;
    turnError = undefined;
    const text = lastText;
    lastText = '';
    if (error !== undefined) {
      const reasonText = describe(error);
      emit({ type: 'coding_result', data: { text, failed: true } });
      // A failed turn with nothing waiting ends the run as a failure (the session shows the error). So does a
      // quota or sign-in refusal, with what waits handed back unsent rather than started against the account.
      if (waiting.length === 0 || cancelling || refusesRetry(error)) {
        const ids = waiting.splice(0).filter((item) => item.id && !input.isCancelled(item.id)).map((item) => item.id!);
        if (ids.length) emit({ type: 'coding_undelivered', data: { ids, error: reasonText } });
        end(new Error(reasonText));
        return;
      }
      notice(`Antigravity turn failed: ${reasonText}`, 'error');
    } else {
      if (reason === 'refusal') notice('Antigravity declined to continue this turn.');
      else if (reason === 'max_tokens') notice('Antigravity stopped: it reached its output limit for this turn.');
      else if (reason === 'max_turn_requests') notice('Antigravity stopped: it reached its limit of model requests for one turn.');
      emit({ type: 'coding_result', data: { text } });
    }
    void next();
  };

  const sendPrompt = (item: CodingInputItem, kind: 'turn' | 'steer') => {
    const flight = { item, kind };
    inFlight.add(flight);
    const text = takesImages ? item.text : withImagesNotSent(item.text, item.images, 'Antigravity');
    if (!takesImages && item.images?.length) notice('This Antigravity build takes no images in a prompt: they were not sent.');
    const body = preface && kind === 'turn' ? `${preface}\n\n---\n\nUser assignment:\n${text}` : text;
    if (kind === 'turn') preface = '';
    // No timeout: a prompt is answered when the turn ends.
    peer.request('session/prompt', { sessionId, prompt: acpPrompt(body, takesImages ? item.images : undefined) }, 0).then(
      (result) => promptDone(flight, result?.stopReason),
      (error) => promptDone(flight, undefined, error),
    );
  };

  const promptDone = (flight: { item: CodingInputItem; kind: 'turn' | 'steer' }, reason?: string, error?: unknown) => {
    if (ended) return;
    inFlight.delete(flight);
    if (error !== undefined && cancelling) stopReason = 'cancelled';
    else if (error !== undefined) {
      if (flight.kind === 'steer' && !refusesRetry(error)) {
        // Not taken into the turn (it had just ended, say): it runs as a turn of its own, once, since that one is not a steer.
        // A quota or rate-limit answer is the turn's own failure: nothing is sent again.
        notice(`Antigravity did not take a message sent during its turn (${describe(error)}). It runs as the next turn.`);
        waiting.push({ text: flight.item.text, query: true, ...(flight.item.images ? { images: flight.item.images } : {}) });
      } else turnError ??= error;
    } else if (reason && !(reason === 'cancelled' && inFlight.size > 0 && !cancelling)) stopReason = reason;
    if (inFlight.size === 0) {
      if (turnPending) finishTurn();
      else void next();
    }
  };

  const startTurn = (item: CodingInputItem) => {
    if (input.isCancelled(item.id)) { void next(); return; }
    turnPending = true;
    turnNumber += 1;
    stopReason = undefined;
    turnError = undefined;
    // A queued message starts a turn of its own: the session shows it now.
    if (item.id) emit({ type: 'coding_delivered', data: { ids: [item.id], mode: 'queue' } });
    sendPrompt(item, 'turn');
  };

  /** After a turn: the next waiting message starts one, or the run ends. */
  const next = () => {
    if (ended || turnPending || !ready) return;
    if (cancelling) { end(); return; }
    let item = waiting.shift();
    while (item && input.isCancelled(item.id)) item = waiting.shift();
    if (item) startTurn(item);
    else end();
  };

  /** A message for the running turn: sent as it is; `agy` steers the turn it finds running. */
  const steer = (item: CodingInputItem) => {
    if (input.isCancelled(item.id)) return;
    if (item.id) emit({ type: 'coding_delivered', data: { ids: [item.id], mode: 'steer' } });
    sendPrompt(item, 'steer');
  };

  const pump = (async () => {
    for await (const item of input.items()) {
      if (!item.query) continue;
      // After the run ended, what arrives is handed back undelivered below.
      if (ended || !ready || cancelling) { waiting.push(item); continue; }
      if (turnPending) {
        if (item.priority === 'next') steer(item); else waiting.push(item);
      } else { waiting.push(item); next(); }
    }
  })();

  // --- stop ----------------------------------------------------------------------

  const abort = () => {
    cancelling = true;
    for (const release of [...pendingPermissions]) release();
    if (sessionId) peer.notify('session/cancel', { sessionId });
    // The agent answers its pending prompt as cancelled; it gets a moment to say so.
    if (inFlight.size === 0 && !turnPending) end();
    else { forceEnd = setTimeout(() => end(), 3_000); forceEnd.unref?.(); }
  };
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();

  // --- setup ---------------------------------------------------------------------

  /** Set the model and effort the run asks for; one the agent does not list is a notice, never a failure. */
  const applyChoice = async (category: 'model' | 'thought_level', wanted: string | undefined, label: string) => {
    if (!wanted) return;
    const option = findConfigOption(configOptions, category);
    if (!option) { notice(`Antigravity offers no ${label} setting here, so “${wanted}” was not applied.`); return; }
    const choices = configChoices(option);
    const lower = wanted.toLowerCase();
    const hit = choices.find((choice) => choice.value === wanted) ?? choices.find((choice) => choice.value.toLowerCase() === lower || choice.name.toLowerCase() === lower);
    if (!hit) {
      const names = choices.slice(0, 8).map((choice) => choice.value).join(', ');
      notice(`Antigravity does not list the ${label} “${wanted}”${names ? ` (it offers: ${names})` : ''}. It keeps its own.`);
      return;
    }
    if (hit.value === option.currentValue) return;
    try {
      const answer = await peer.request('session/set_config_option', { sessionId, configId: option.id, value: hit.value }, 15_000);
      if (Array.isArray(answer?.configOptions)) configOptions = answer.configOptions;
    } catch (error) {
      notice(`Antigravity did not take the ${label} “${wanted}”: ${describe(error)}`);
    }
  };

  /**
   * A run that may change files asks agy for its `auto` mode, as Claude Code and Codex run in their own: agy then
   * approves edits and commands itself and still asks before anything it judges irreversible (those requests reach
   * the permission handler below). A read-only run stays in `default`, where agy asks about every edit and command
   * and the handler refuses them: in `auto` agy approves a write without asking, so the read-only rule could not
   * hold. agy forgets a session's mode when its process ends (checked live on 1.5.22: a session set to `auto` was
   * `default` again when resumed), so this runs for every run, resumed ones included.
   */
  const applyMode = async () => {
    const wanted = readOnly ? 'default' : 'auto';
    const option = findConfigOption(configOptions, 'mode');
    const choice = option && configChoices(option).find((entry) => entry.value === wanted);
    if (!option || !choice) {
      if (!readOnly) notice('Antigravity offers no auto mode here, so it asks before each edit and command.');
      return;
    }
    if (option.currentValue === wanted) return;
    try {
      const answer = await peer.request('session/set_config_option', { sessionId, configId: option.id, value: choice.value }, 15_000);
      if (Array.isArray(answer?.configOptions)) configOptions = answer.configOptions;
    } catch (error) {
      if (!readOnly) notice(`Antigravity did not take its auto mode (${describe(error)}), so it asks before each edit and command.`);
    }
  };

  const setup = async () => {
    const init = await peer.request('initialize', acpInitializeParams(), 20_000);
    // An agent answering a protocol version we do not speak cannot be driven.
    if (init?.protocolVersion !== undefined && init.protocolVersion !== 1) throw new Error(`Antigravity speaks ACP version ${String(init.protocolVersion)}, which this server does not.`);
    const caps = init?.agentCapabilities ?? {};
    takesImages = caps.promptCapabilities?.image === true;
    const sessionCaps = caps.sessionCapabilities ?? {};
    canClose = !!sessionCaps.close;
    // The knowledge bridge, as an HTTP MCP server with the run's bearer token (agy needs --process-per-session for this).
    const mcpServers = lease.url && caps.mcpCapabilities?.http
      ? [{ type: 'http', name: KNOWLEDGE_MCP_NAME, url: lease.url, headers: [{ name: 'Authorization', value: `Bearer ${lease.token}` }] }] : [];
    if (lease.url && mcpServers.length === 0) notice('Antigravity takes no HTTP MCP servers here, so the knowledge, TODO and hardware-queue tools are not available in this run.');

    let opened: { id: string; options?: unknown } | undefined;
    if (run.providerSessionId) {
      const method = sessionCaps.resume ? 'session/resume' : caps.loadSession ? 'session/load' : undefined;
      if (method) {
        try {
          replaying = method === 'session/load';
          const answer = await peer.request(method, { sessionId: run.providerSessionId, cwd, mcpServers }, 60_000);
          opened = { id: run.providerSessionId, options: answer?.configOptions };
        } catch (error) {
          if (error instanceof AcpError && error.code === -32000) throw error;
          if (peer.closed) throw error;
          notice(`Antigravity could not reopen its earlier conversation (${describe(error)}). This run starts a new one.`);
        } finally { replaying = false; }
      } else notice('This Antigravity build offers no way to reopen an earlier conversation, so this run starts a new one.');
    }
    if (!opened) {
      // Our instructions go in the system prompt when the agent has one to append to, else ahead of the first prompt.
      // agy 1.5.22 advertises it under `_meta.antigravity.systemPrompt.append` and takes the text at that same path of
      // `session/new`; it accepts the protocol's own `systemPrompt` field without error and then ignores it (checked live).
      // An agent that refuses the field is asked again without it.
      const placing: 'preface' | 'meta' | 'standard' = !lease.instructions ? 'preface' : caps._meta?.antigravity?.systemPrompt?.append === true ? 'meta' : sessionCaps.systemPrompt ? 'standard' : 'preface';
      const open = (how: 'preface' | 'meta' | 'standard') => peer.request('session/new', { cwd, mcpServers,
        ...(how === 'meta' ? { _meta: { antigravity: { systemPrompt: { append: lease.instructions } } } } : {}),
        ...(how === 'standard' ? { systemPrompt: { mode: 'append', content: [{ type: 'text', text: lease.instructions }] } } : {}) }, 60_000);
      let how: 'preface' | 'meta' | 'standard' = placing;
      let created: any;
      try { created = await open(how); } catch (error) {
        if (how === 'preface' || !(error instanceof AcpError) || error.code !== -32602) throw error;
        how = 'preface';
        created = await open(how);
      }
      if (typeof created?.sessionId !== 'string') throw new Error('Antigravity opened no session.');
      opened = { id: created.sessionId, options: created.configOptions };
      if (how === 'preface') preface = lease.instructions;
    } else preface = lease.instructions;
    sessionId = opened.id;
    configOptions = Array.isArray(opened.options) ? opened.options : [];
    emit({ type: 'provider_session', data: { id: sessionId } });
    // agy's own model ids carry the effort (`gemini-4-neon-high`); its options keep the two apart.
    let model = run.model || undefined;
    let effort = run.effort || undefined;
    const modelChoices = configChoices(findConfigOption(configOptions, 'model') ?? { id: '' });
    const listed = (value: string) => modelChoices.some((choice) => choice.value.toLowerCase() === value.toLowerCase() || choice.name.toLowerCase() === value.toLowerCase());
    const suffixed = model && !listed(model) ? /^(.+)-(low|medium|high|xhigh|max)$/i.exec(model) : null;
    if (model && suffixed && listed(suffixed[1])) { model = suffixed[1]; effort ??= suffixed[2].toLowerCase(); }
    await applyChoice('model', model, 'model');
    await applyChoice('thought_level', effort, 'effort');
    await applyMode();
    ready = true;
    // The messages that arrived while the session was opening: the first starts the turn.
    next();
    await finished;
  };

  try {
    // Ending first (a stop, the agent dying) must not wait on a request the agent never answers.
    await Promise.race([setup(), finished]);
  } catch (error) {
    if (!signal.aborted) failure ??= new Error(describe(error, true));
  } finally {
    signal.removeEventListener('abort', abort);
    if (forceEnd) clearTimeout(forceEnd);
    ended = true;
    input.close();
    await pump.catch(() => {});
    flushText();
    // What was still waiting goes back to the session, undelivered.
    const left = waiting.splice(0).filter((item) => item.id && !input.isCancelled(item.id)).map((item) => item.id!);
    if (left.length) emit({ type: 'coding_undelivered', data: { ids: left, error: signal.aborted ? 'stopped' : 'the run ended' } });
    if (sessionId && canClose && !peer.closed) {
      // The agent frees its session; it stays on disk for the chat's next run to resume.
      await peer.request('session/close', { sessionId }, 3_000).catch(() => {});
    }
    await agent.stop();
  }
  if (failure && !signal.aborted) throw failure;
};
