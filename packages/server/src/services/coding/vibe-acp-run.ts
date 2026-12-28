/**
 * A Mistral Agents run: the Vibe CLI's ACP console script (`vibe-acp`) driven
 * over the Agent Client Protocol (JSON-RPC over stdio), one process per run.
 *
 * Flow: `initialize`, then `session/resume` or `session/load` for a chat that
 * has a session of its own, else `session/new`; model, effort and the `ask`
 * approval mode through `session/set_config_option`; then one `session/prompt`
 * per turn. The knowledge bridge is attached as an HTTP MCP server carrying
 * the run's bearer token. A prompt sent while a turn runs is queued: Vibe
 * answers a second concurrent prompt with `-31010` (a turn already running),
 * so the queued message waits for the running turn to end and starts a turn
 * of its own then. The run ends when a turn has ended and nothing waits.
 * Stopping sends `session/cancel`, then `session/close` and reaps the child.
 * No conversation history files are kept: the agent resumes its own session
 * from the stored provider session ID.
 *
 * `vibe-acp` accepts fixed, non-negative approval modes only through its `mode`
 * config option, so every run sets `ask`, and a read-only run cannot start when
 * that is unavailable (the permission handler below is the other half of it).
 * Ask mode sends every call to us rather than to Vibe's own auto-approval: a
 * writable run's calls pass the user's permission packs and decision review
 * (`vibeGateCall`), which with the default pack allow them without asking.
 */
import path from 'node:path';

import type { ToolInvocation } from '@syndatis-agent/permissions';

import { acpInitializeParams, AcpError, configChoices, findConfigOption, redact, spawnAcpAgent, type AcpConfigOption } from '../agent/acp-peer.js';
import { vibeBinary, vibeEnv, vibeMissingMessage, VIBE_SIGN_IN_HINT } from '../agent/vibe.js';
import { KNOWLEDGE_MCP_NAME } from '../KnowledgeMcpBridge.js';

import { acpPrompt, bridgeToolNames, contentText, diffChanges, errorText, insideDirectory, READ_ONLY_REFUSED, refusesRetry, runFailure, singlePrompt } from './acp-run-support.js';
import { withImagesNotSent } from './attachments.js';
import type { CodingInputItem, CodingProviderRunner } from './runner.js';
const BRIDGE_PREFIXES = [
  `${KNOWLEDGE_MCP_NAME}.`,
  `${KNOWLEDGE_MCP_NAME}_`,
  `mcp_${KNOWLEDGE_MCP_NAME}.`,
  `mcp_${KNOWLEDGE_MCP_NAME}_`,
  `mcp__${KNOWLEDGE_MCP_NAME}__`,
];

/** Vibe tool kinds a read-only run may auto-allow; `think` spawns a sub-agent, so it always asks. */
const VIBE_READ_ONLY_KINDS = new Set(['read', 'search']);
/** Effects a read-only run may auto-allow once every path they name is inside the working directory. */
const VIBE_READ_ONLY_EFFECTS = new Set(['file_read', 'file_search']);
/** Keys in a tool call's raw input that name a path the call reaches. */
const PATH_KEYS = ['filePath', 'path', 'file_path', 'filePaths', 'paths', 'directory'];

/**
 * Whether a path starts with `~`. Vibe's own permission check expands a leading
 * `~` the way Python's `Path.expanduser()` does (`~`, `~/x`, `~user/x`), reaching
 * a home directory, while the `locations` it streams keep the `~` unresolved (a
 * folder named `~` inside the working directory). Containment on the raw string
 * would then count a home file as inside, so such a path never takes the
 * read-only allow branch: it goes to the session's gate.
 */
const isTildePath = (entry: string): boolean => entry.startsWith('~');

/** Paths a `locations` array names, or undefined when one is malformed (so the call is gated). */
function locationPaths(locations: unknown): string[] | undefined {
  if (locations === undefined || locations === null) return [];
  if (!Array.isArray(locations)) return undefined;
  const paths: string[] = [];
  for (const location of locations) {
    if (typeof location?.path !== 'string') return undefined;
    paths.push(location.path);
  }
  return paths;
}

/** Paths a raw input object names under the keys ACP tools use for them; undefined when malformed. */
function inputPaths(rawInput: unknown): string[] | undefined {
  if (rawInput === undefined || rawInput === null) return [];
  if (typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined;
  const paths: string[] = [];
  for (const key of PATH_KEYS) {
    const value = (rawInput as Record<string, unknown>)[key];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string') { paths.push(value); continue; }
    if (Array.isArray(value) && value.every((entry) => typeof entry === 'string')) { paths.push(...value); continue; }
    return undefined;
  }
  return paths;
}

function ownBridgeTool(name: string | undefined, rawInput: unknown): string | undefined {
  if (!name) return undefined;
  const prefix = BRIDGE_PREFIXES.find((entry) => name.startsWith(entry));
  if (prefix) return name.slice(prefix.length);
  if (name !== 'call_mcp_tool') return name;
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return undefined;
  const input = rawInput as Record<string, unknown>;
  return input.ServerName === KNOWLEDGE_MCP_NAME && typeof input.ToolName === 'string' ? input.ToolName : undefined;
}

/** Native tools a Vibe tool kind is judged as, so the packs' rules for them apply (a pack that blocks `shell_exec` blocks `bash`). */
const GATE_TOOL_FOR_KIND: Record<string, string> = {
  execute: 'shell_exec', edit: 'fs_edit', delete: 'fs_write', move: 'fs_write',
  read: 'fs_read', search: 'fs_search', fetch: 'fetch_content', think: 'run_subagent',
};
/** Vibe tools whose native counterpart is not the one their kind names. */
const GATE_TOOL_FOR_NAME: Record<string, string> = { write_file: 'fs_write', web_search: 'web_search', task: 'run_subagent' };
/** Longest string argument a question shows whole; rules and the review still see all of it. */
const SHOWN_STRING_LIMIT = 4_000;

/**
 * A Vibe permission request as the native call the user's permission packs and
 * decision review judge: the native tool's name, Vibe's arguments with the
 * native ones (`command`, `path`) filled in, and the Vibe tool it came from.
 * An unknown kind keeps Vibe's own tool name.
 */
export function vibeGateCall(request: { name?: string; kind?: string; title?: string; rawInput?: unknown; paths?: string[]; cwd: string }): ToolInvocation {
  const { name, kind, title, cwd } = request;
  const raw = request.rawInput && typeof request.rawInput === 'object' && !Array.isArray(request.rawInput)
    ? request.rawInput as Record<string, unknown> : request.rawInput !== undefined ? { rawInput: request.rawInput } : {};
  const gateName = (name && GATE_TOOL_FOR_NAME[name]) ?? (kind && GATE_TOOL_FOR_KIND[kind]) ?? name ?? kind ?? 'tool';
  const args: Record<string, unknown> = { ...raw };
  if (gateName === 'shell_exec' && typeof args.command !== 'string' && title) args.command = title;
  const filePath = typeof raw.file_path === 'string' ? raw.file_path : request.paths?.[0];
  if (gateName.startsWith('fs_') && typeof args.path !== 'string' && filePath) args.path = filePath;
  if (gateName === 'run_subagent' && typeof args.task === 'string' && typeof args.instruction !== 'string') args.instruction = args.task;
  args.vibeTool = name ?? kind ?? 'tool';
  if (title) args.title = title;
  const long = Object.values(args).some((value) => typeof value === 'string' && value.length > SHOWN_STRING_LIMIT);
  const shown = long ? Object.fromEntries(Object.entries(args).map(([key, value]) =>
    [key, typeof value === 'string' && value.length > SHOWN_STRING_LIMIT ? `${value.slice(0, SHOWN_STRING_LIMIT)}… (${value.length} characters)` : value])) : undefined;
  return {
    name: gateName,
    description: `Mistral Vibe's ${name ?? kind ?? 'tool'} tool${kind ? ` (${kind})` : ''}, run by a coding agent working in ${cwd}.`,
    arguments: args,
    ...(shown ? { shown } : {}),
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
  searchPath?: string;
  effectKind?: string;
  status?: string;
  emittedName?: string;
  done: boolean;
  /** Why we refused this call's permission request, when we did. */
  refusal?: string;
}

/** Run one Vibe ACP process through the current turn and any messages waiting behind it. */
export const runVibeAcp: CodingProviderRunner = async (run, emit, permission, signal, lease) => {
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
  let preface = lease.instructions;
  let readOnlyNoticed = false;
  let canClose = false;
  let takesImages = false;
  let imagesNoticed = false;
  /** Messages waiting for the running turn to end (Vibe takes one prompt at a time). */
  const waiting: CodingInputItem[] = [];
  /** The prompt sent and not answered (Vibe runs one turn at a time). */
  const inFlight = new Set<{ item: CodingInputItem }>();
  let enforcingAsk = false;
  let modeCheckNeeded = false;
  let modeDriftWarned = false;
  let turnPending = false;
  let turnNumber = 0;
  let stopReason: string | undefined;
  let turnError: unknown;
  let lastText = '';
  let streaming: { id?: string; text: string } | undefined;
  const tools = new Map<string, ToolState>();
  const plannedTurns = new Set<number>();
  const pendingPermissions = new Set<() => void>();
  let bridgeAttached = false;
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
    command: vibeBinary(), args: [], cwd, env: vibeEnv(),
    name: 'Mistral Vibe', missing: vibeMissingMessage(), secrets: [lease.token],
  }, {
    onNotification: (method, params) => notification(method, params),
    onRequest: (method, params) => serverRequest(method, params),
    onFailure: (error) => end(error),
  });
  const peer = agent.peer;

  /** An error as the user reads it: `-32000` is the CLI asking to be signed in. */
  const describe = (error: unknown, opening = false): string => {
    if (error instanceof AcpError && error.code === -32000 && (opening || /auth|sign.?in|log.?in|credential/i.test(error.message))) return VIBE_SIGN_IN_HINT;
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
    // Vibe names tools in ACP metadata and may later ask with only the call ID.
    if (typeof update._meta?.tool_name === 'string') tool.name = update._meta.tool_name;
    if (typeof update._meta?.search_path === 'string') tool.searchPath = update._meta.search_path;
    if (typeof update._meta?.effect_kind === 'string') tool.effectKind = update._meta.effect_kind;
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
      // Use the content when the agent reports no raw output.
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
        // Keep ask mode once the session is open: Vibe can push an external mode change.
        if (ready && sessionId && !ended && !cancelling && findConfigOption(configOptions, 'mode')?.currentValue !== 'ask') {
          modeCheckNeeded = true;
          void enforceAsk();
        }
        return;
      // Reasoning, commands, modes, usage and variants not known here are not shown.
      default:
    }
  };

  // --- permissions ---------------------------------------------------------------

  /**
   * Answer a permission request: our own bridge tools pass, a read-only run
   * follows its policy and asks the user for the rest, and a writable run's
   * call goes to the user's permission packs and decision review.
   */
  const permissionRequest = async (params: any): Promise<unknown> => {
    const cancelled = { outcome: { outcome: 'cancelled' } };
    if (cancelling || ended || params.sessionId !== sessionId || !ready) return cancelled;
    const call = params.toolCall ?? {};
    const id = typeof call.toolCallId === 'string' ? call.toolCallId : undefined;
    const cached = id ? tools.get(id) : undefined;
    // Only a tool call Vibe already streamed has a transcript entry to update.
    // A sub-agent permission names an id that was never streamed: its request
    // carries the policy fields, and no tool_call or dead state is invented.
    const streamed = cached?.emittedName !== undefined;
    if (streamed) toolUpdate(call);
    const known = streamed ? cached : undefined;
    const cachedLocations = cached?.locations;
    const cachedRawInput = cached?.rawInput;
    const cachedSearchPath = cached?.searchPath;
    const cachedEffectKind = cached?.effectKind;
    const options: Array<{ optionId?: string; kind?: string }> = Array.isArray(params.options) ? params.options : [];
    /** The first offered option of one of these kinds. */
    const choose = (...kinds: string[]) => {
      for (const optionKind of kinds) {
        const hit = options.find((option) => option?.kind === optionKind && typeof option.optionId === 'string');
        if (hit) return hit.optionId;
      }
      return undefined;
    };
    const kind = known?.kind ?? call.kind;
    const namedTool = known?.name ?? call._meta?.tool_name ?? call.name;
    const name = namedTool ?? call.title ?? kind ?? 'tool';
    const rawInput = call.rawInput ?? known?.rawInput;
    const title = call.title ?? known?.title;
    const detail: Record<string, unknown> = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)
      ? { ...(title ? { title } : {}), ...rawInput } : { ...(title ? { title } : {}), ...(rawInput !== undefined ? { rawInput } : {}) };
    const locations = call.locations ?? cachedLocations;
    if (locations) detail.locations = locations;
    const effectKind = typeof call._meta?.effect_kind === 'string' ? call._meta.effect_kind : cachedEffectKind;
    const searchPaths = [call._meta?.search_path, cachedSearchPath].filter((entry): entry is string => typeof entry === 'string');
    const pathParts = [locationPaths(call.locations), locationPaths(cachedLocations), inputPaths(call.rawInput), inputPaths(cachedRawInput)];
    const candidatePaths = pathParts.every((paths): paths is string[] => paths !== undefined)
      ? [...pathParts.flat(), ...searchPaths] : undefined;

    let allowed: boolean;
    let refusal = 'Refused: the user did not allow it.';
    /** Our own bridge tool, under a name shape Vibe uses for an MCP tool, if it is one the lease really lists. */
    const bridgeTool = typeof namedTool === 'string' && bridgeAttached ? ownBridgeTool(namedTool, rawInput) : undefined;
    if (bridgeTool && (await (ownTools ??= bridgeToolNames(lease, signal))).has(bridgeTool)) allowed = true;
    else if (readOnly && kind && READ_ONLY_REFUSED.has(kind)) {
      allowed = false;
      refusal = 'Refused: this run is read-only.';
      if (!readOnlyNoticed) {
        readOnlyNoticed = true;
        notice('This run is read-only. Edits and commands are refused.', 'info');
      }
    } else if (readOnly && kind && VIBE_READ_ONLY_KINDS.has(kind)
      && effectKind !== undefined && VIBE_READ_ONLY_EFFECTS.has(effectKind)
      && candidatePaths !== undefined && candidatePaths.length > 0
      && !candidatePaths.some(isTildePath)
      && insideDirectory(cwd, candidatePaths.map((entry) => ({ path: entry })))) allowed = true;
    else {
      if (cancelling || ended) return cancelled;
      // A writable run's call passes the user's permission packs and decision review; a read-only run's asks the user.
      const gate = readOnly ? undefined : vibeGateCall({ name: typeof namedTool === 'string' ? namedTool : undefined,
        kind: typeof kind === 'string' ? kind : undefined, title: typeof title === 'string' ? title : undefined,
        rawInput, paths: candidatePaths, cwd });
      if (gate) refusal = 'Refused by the permission settings or the user.';
      let release!: () => void;
      const stop = new Promise<void>((resolve) => { release = resolve; });
      pendingPermissions.add(release);
      try {
        const asked = gate ? permission(String(name), detail, { gate }) : permission(String(name), detail);
        const decision = await Promise.race([asked, stop.then(() => undefined)]);
        if (decision === undefined || cancelling || ended) return cancelled;
        allowed = decision;
      } catch { allowed = false; } finally { pendingPermissions.delete(release); }
    }
    if (cancelling || ended) return cancelled;
    if (!allowed && known) known.refusal = refusal;
    // An outcome we cannot name an option for is a cancel: never an approval we
    // did not give. `allow_always` is refused here on purpose — ACP reads it as
    // a remembered decision the agent then stops asking about, so answering it
    // for "Allow once" would withdraw a veto the user kept. A denial takes
    // `reject_once` only; any other reject kind is not accepted, so cancels.
    const optionId = allowed ? choose('allow_once') : choose('reject_once');
    if (!optionId) {
      if (allowed) notice(`Mistral Vibe offered no way to allow ${String(name)}, so it was cancelled.`);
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
        end(runFailure(error, reasonText));
        return;
      }
      notice(`Mistral Vibe turn failed: ${reasonText}`, 'error');
    } else {
      if (reason === 'refusal') notice('Mistral Vibe declined to continue this turn.');
      else if (reason === 'max_tokens') notice('Mistral Vibe stopped: it reached its output limit for this turn.');
      else if (reason === 'max_turn_requests') notice('Mistral Vibe stopped: it reached its limit of model requests for one turn.');
      emit({ type: 'coding_result', data: { text } });
    }
    void next();
  };

  const sendPrompt = (item: CodingInputItem) => {
    const flight = { item };
    inFlight.add(flight);
    const text = takesImages ? item.text : withImagesNotSent(item.text, item.images, 'Mistral Agents');
    if (!takesImages && item.images?.length && !imagesNoticed) {
      imagesNoticed = true;
      notice('Mistral Vibe cannot receive images in this session. The images were not sent.');
    }
    const body = preface ? `${preface}\n\n---\n\nUser assignment:\n${text}` : text;
    preface = '';
    // No timeout: a prompt is answered when the turn ends.
    peer.request('session/prompt', { sessionId, prompt: acpPrompt(body, takesImages ? item.images : undefined) }, 0).then(
      (result) => promptDone(flight, result?.stopReason),
      (error) => promptDone(flight, undefined, error),
    );
  };

  const promptDone = (flight: { item: CodingInputItem }, reason?: string, error?: unknown) => {
    if (ended) return;
    inFlight.delete(flight);
    if (error !== undefined && cancelling) stopReason = 'cancelled';
    // Vibe reports a model refusal as the JSON-RPC error -31005, not a stop reason.
    else if (error instanceof AcpError && error.code === -31005) stopReason = 'refusal';
    else if (error !== undefined) turnError ??= error;
    else if (reason && !(reason === 'cancelled' && inFlight.size > 0 && !cancelling)) stopReason = reason;
    if (inFlight.size === 0) {
      if (turnPending) finishTurn();
      else void next();
    }
  };

  const startTurn = (item: CodingInputItem) => {
    if (input.isCancelled(item.id)) { void next(); return; }
    turnPending = true;
    turnNumber += 1;
    tools.clear();
    stopReason = undefined;
    turnError = undefined;
    // A queued message starts a turn of its own: the session shows it now.
    if (item.id) emit({ type: 'coding_delivered', data: { ids: [item.id], mode: 'queue' } });
    sendPrompt(item);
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

  const pump = (async () => {
    for await (const item of input.items()) {
      if (!item.query) continue;
      // After the run ended, what arrives is handed back undelivered below.
      if (ended || !ready || cancelling) { waiting.push(item); continue; }
      // Vibe never takes a prompt into a running turn (-31010): every message
      // arriving mid-turn waits and starts a turn of its own once it ends.
      waiting.push(item);
      if (!turnPending) next();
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

  const applyChoice = async (category: 'model' | 'thought_level', wanted: string | undefined, label: string) => {
    if (!wanted || ended) return;
    const option = findConfigOption(configOptions, category);
    if (!option) { notice(`Mistral Vibe offers no ${label} setting here, so “${wanted}” was not applied.`); return; }
    const choices = configChoices(option);
    const lower = wanted.toLowerCase();
    const hit = choices.find((choice) => choice.value === wanted) ?? choices.find((choice) =>
      choice.value.toLowerCase() === lower || choice.name.toLowerCase() === lower
      || (category === 'model' && choice.description?.toLowerCase() === lower));
    if (!hit && category === 'thought_level') {
      const names = choices.slice(0, 8).map((choice) => choice.value).join(', ');
      notice(`Mistral Vibe does not list the effort “${wanted}”${names ? ` (it offers: ${names})` : ''}. It keeps its own.`);
      return;
    }
    // Vibe also accepts catalog IDs saved by older connections.
    const value = hit?.value ?? wanted;
    if (value === option.currentValue) return;
    try {
      const answer = await peer.request('session/set_config_option', { sessionId, configId: option.id, value }, 15_000);
      if (Array.isArray(answer?.configOptions)) configOptions = answer.configOptions;
    } catch (error) {
      if (error instanceof AcpError && error.code === -32000) throw error;
      notice(`Mistral Vibe did not take the ${label} “${wanted}”: ${describe(error)}`);
    }
  };

  // Set ask on each open, including a resume that may have used a different mode.
  const applyMode = async () => {
    const option = findConfigOption(configOptions, 'mode');
    let reason: string;
    if (!option || !configChoices(option).some(({ value }) => value === 'ask')) {
      reason = 'Mistral Vibe does not offer ask mode.';
    } else {
      try {
        const answer = await peer.request('session/set_config_option', { sessionId, configId: option.id, value: 'ask' }, 15_000);
        const replied = Array.isArray(answer?.configOptions) ? answer.configOptions : undefined;
        // Keep newer config_option_update state when one arrived in the same chunk as this reply.
        if (replied && !modeCheckNeeded) configOptions = replied;
        if (findConfigOption(replied ?? configOptions, 'mode')?.currentValue === 'ask') return;
        reason = 'Mistral Vibe did not confirm ask mode.';
      } catch (error) {
        if (error instanceof AcpError && error.code === -32000) throw error;
        reason = `Mistral Vibe could not set ask mode (${describe(error)}).`;
      }
    }
    if (readOnly) throw new Error(`${reason} A read-only session needs ask mode.`);
    if (!modeDriftWarned) {
      modeDriftWarned = true;
      notice(`${reason} Vibe may run tools without asking Syndatis.`);
    }
  };

  /** Keep the session in ask mode when Vibe reports a mode change; end a read-only run if it refuses. */
  const enforceAsk = async () => {
    if (enforcingAsk || ended || cancelling) return;
    enforcingAsk = true;
    try {
      while (modeCheckNeeded && !ended && !cancelling) {
        modeCheckNeeded = false;
        if (findConfigOption(configOptions, 'mode')?.currentValue === 'ask') break;
        await applyMode();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notice(`Mistral Vibe moved off ask mode and could not be returned to it: ${message}`, 'error');
      end(error instanceof Error ? error : new Error(message));
    } finally {
      enforcingAsk = false;
    }
  };

  const setup = async () => {
    const init = await peer.request('initialize', acpInitializeParams(), 20_000);
    // An agent answering a protocol version we do not speak cannot be driven.
    if (init?.protocolVersion !== undefined && init.protocolVersion !== 1) throw new Error(`Mistral Vibe speaks ACP version ${String(init.protocolVersion)}, which this server does not.`);
    const caps = init?.agentCapabilities ?? {};
    takesImages = caps.promptCapabilities?.image === true;
    const sessionCaps = caps.sessionCapabilities ?? {};
    canClose = !!sessionCaps.close;
    const mcpServers = lease.url && caps.mcpCapabilities?.http
      ? [{ type: 'http', name: KNOWLEDGE_MCP_NAME, url: lease.url, headers: [{ name: 'Authorization', value: `Bearer ${lease.token}` }] }] : [];
    bridgeAttached = mcpServers.length > 0;
    if (lease.url && !bridgeAttached) notice('Mistral Vibe takes no HTTP MCP servers here, so the knowledge, TODO and hardware-queue tools are not available in this run.');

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
          if (peer.closed || ended) throw error;
          notice(`Mistral Vibe could not reopen its earlier conversation (${describe(error)}). This run starts a new one.`);
        } finally { replaying = false; }
      } else notice('This Mistral Vibe build offers no way to reopen an earlier conversation, so this run starts a new one.');
    }
    if (ended) return;
    if (!opened) {
      const created = await peer.request('session/new', { cwd, mcpServers }, 60_000);
      if (typeof created?.sessionId !== 'string' || !created.sessionId) throw new Error('Mistral Vibe opened no session.');
      opened = { id: created.sessionId, options: created.configOptions };
    }
    if (ended) return;
    sessionId = opened.id;
    configOptions = Array.isArray(opened.options) ? opened.options : [];
    emit({ type: 'provider_session', data: { id: sessionId } });
    await applyChoice('model', run.model, 'model');
    await applyChoice('thought_level', run.effort, 'effort');
    if (ended) return;
    await applyMode();
    if (ended) return;
    ready = true;
    // The messages that arrived while the session was opening: the first starts the turn.
    next();
    await finished;
  };

  try {
    // Ending first (a stop, the agent dying) must not wait on a request the agent never answers.
    await Promise.race([setup(), finished]);
  } catch (error) {
    if (!signal.aborted) failure ??= runFailure(error, describe(error, true));
  } finally {
    signal.removeEventListener('abort', abort);
    if (forceEnd) clearTimeout(forceEnd);
    ended = true;
    for (const release of pendingPermissions) release();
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
