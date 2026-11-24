/**
 * A Codex run driven through `codex app-server` (JSON-RPC over stdio): one
 * process per run, which loads the thread and owns it while it lives.
 *
 * Why not `codex exec`: while an exec process runs on a thread, Codex refuses
 * every goal change from any other process ("thread … already has an active
 * writer", codex-cli 0.171), so a goal could not be paused or cleared
 * mid-turn; and exec cannot take input into a running turn. Through the
 * process that owns the thread (checked live on 0.171, probes in
 * `.claude/codex-goal/`):
 * - `thread/goal/set` / `clear` work mid-turn, and the turn carries on;
 * - `turn/steer {threadId, input, expectedTurnId}` adds input to the running
 *   turn (Codex's own steer);
 * - with the goal active the app-server starts the next turn itself as soon
 *   as one ends, and setting a paused goal active again starts one at once —
 *   the continuation exec never did, so no continuation prompt of ours is
 *   needed while the run lives.
 * The protocol exposes no queue request, so a queued message is held here and
 * starts the next turn when the running one ends, as Codex's TUI does.
 */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';

import { reapChild, withParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';

import type { CodexGoalMethod, CodexThreadGoal } from '../../sessions/coding-goal.js';
import { KNOWLEDGE_MCP_NAME, KNOWLEDGE_MCP_TOKEN_ENV } from '../KnowledgeMcpBridge.js';

import { DEFAULT_CODING_MODELS } from './defaults.js';
import { CODING_AGENT_CALL_TIMEOUT_MS } from './delegation.js';
import { codexSkillOverrides } from './repo-skills.js';
import type { CodingEmitter, CodingInputItem, CodingLease, CodingRun, PermissionRequest } from './runner.js';
import { CODEX_PLAN_OFF, CodexPlanWatch } from './todo.js';

export interface CodexGoalAnswer { goal?: CodexThreadGoal | null; cleared?: boolean }

/** What a live Codex run lets its session do while it runs. */
export interface CodexRunControl {
  /** A goal request through the process that owns the thread. */
  goal(method: CodexGoalMethod, params: Record<string, unknown>): Promise<CodexGoalAnswer>;
  /** Whether a turn is running now. */
  readonly turnActive: boolean;
}

/** The goal a run is started to pursue (a goal set on a chat no run was live in). */
export interface CodexGoalStart { objective?: string; status: 'active' }

/** How long after a turn ends a continuation of the app-server's own may take to start before the run ends. */
export const CODEX_CONTINUATION_GRACE_MS = 3_000;
/** The grace, which tests shorten (SYNDATIS_CODEX_GRACE_MS). */
function continuationGraceMs(): number {
  const set = Number(process.env.SYNDATIS_CODEX_GRACE_MS);
  return Number.isFinite(set) && set >= 0 ? set : CODEX_CONTINUATION_GRACE_MS;
}

/** How long a run started for a goal waits for the app-server to start its turn before asking for one. */
const GOAL_START_WAIT_MS = 5_000;
/** The first line of Codex's own continuation prompt (its `goals/continuation.md`). */
export const CODEX_CONTINUE_PROMPT = 'Continue working toward the active thread goal.';

const MAX_LINE = 4_000_000;

/** One JSON-RPC peer over a child's stdio: requests both ways, and notifications. */
class AppServerPeer {
  private seq = 0;
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void; timer?: NodeJS.Timeout }>();
  private closedWith?: Error;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly onNotification: (method: string, params: any) => void,
    private readonly onRequest: (method: string, params: any) => Promise<unknown>,
    private readonly onFailure: (error: Error) => void,
  ) {
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      if (!line.trim()) return;
      if (line.length > MAX_LINE) { this.fail(new Error('Codex sent a message over the 4 MB limit.')); return; }
      let message: any;
      try { message = JSON.parse(line); } catch { this.fail(new Error('Codex app-server sent invalid JSON.')); return; }
      if (message.id !== undefined && message.method === undefined) {
        const waiting = this.pending.get(message.id);
        if (!waiting) return;
        this.pending.delete(message.id);
        if (waiting.timer) clearTimeout(waiting.timer);
        if (message.error) waiting.reject(new Error(String(message.error.message ?? 'Codex app-server request failed.')));
        else waiting.resolve(message.result);
      } else if (message.id !== undefined) {
        void this.onRequest(message.method, message.params).then(
          (result) => this.write({ id: message.id, result }),
          (error: unknown) => this.write({ id: message.id, error: { code: -32601, message: error instanceof Error ? error.message : String(error) } }),
        );
      } else if (typeof message.method === 'string') {
        try { this.onNotification(message.method, message.params ?? {}); } catch (error) { this.fail(error instanceof Error ? error : new Error(String(error))); }
      }
    });
    child.stdin.on('error', () => this.fail(new Error('Codex app-server input closed.')));
    // Without this a failed spawn (a working directory that is gone, no
    // binary) is an uncaught exception, which takes the whole server down.
    child.on('error', (error: NodeJS.ErrnoException) => this.fail(new Error(`Could not start Codex (${error.code ?? error.message}).`)));
    child.on('exit', (code, sig) => this.fail(new Error(`Codex app-server exited (${code ?? sig}).`)));
  }

  request<T = any>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    if (this.closedWith) return Promise.reject(this.closedWith);
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = timeoutMs > 0 ? setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex app-server did not answer ${method} within ${Math.round(timeoutMs / 1000)} s.`));
      }, timeoutMs) : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params: unknown): void {
    this.write({ method, params });
  }

  private write(message: unknown): void {
    if (this.closedWith) return;
    try { this.child.stdin.write(JSON.stringify(message) + '\n'); } catch { /* the exit handler reports it */ }
  }

  fail(error: Error): void {
    if (this.closedWith) return;
    this.closedWith = error;
    for (const waiting of this.pending.values()) { if (waiting.timer) clearTimeout(waiting.timer); waiting.reject(error); }
    this.pending.clear();
    this.onFailure(error);
  }

  get closed(): boolean { return this.closedWith !== undefined; }
}

/** The `codex app-server` command line: the run's settings as config overrides. */
export function codexAppServerArgs(run: CodingRun, knowledge?: CodingLease): string[] {
  const args = ['app-server', '-c', 'approval_policy="on-request"', '-c', 'approvals_reviewer="auto_review"', '-c', `sandbox_mode="${run.access ?? 'read-only'}"`];
  if (run.effort) args.push('-c', `model_reasoning_effort=${JSON.stringify(run.effort)}`);
  if (run.todo) args.push('-c', CODEX_PLAN_OFF);
  if (knowledge?.developerInstructions) args.push('-c', `developer_instructions=${JSON.stringify(knowledge.developerInstructions)}`);
  args.push(...codexSkillOverrides(run));
  if (knowledge?.url) args.push('-c', `mcp_servers.${KNOWLEDGE_MCP_NAME}={url=${JSON.stringify(knowledge.url)},bearer_token_env_var="${KNOWLEDGE_MCP_TOKEN_ENV}",enabled=true,required=true,startup_timeout_sec=30,tool_timeout_sec=${CODING_AGENT_CALL_TIMEOUT_MS / 1000},default_tools_approval_mode="approve"}`);
  args.push('-c', `model=${JSON.stringify(run.model ?? DEFAULT_CODING_MODELS.codex)}`);
  return args;
}

/** A thread item's type as exec named it (`commandExecution` → `command_execution`), which the transcript knows. */
function toolName(type: string): string {
  return type.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
}

const text = (value: string) => [{ type: 'text', text: value, text_elements: [] }];

/**
 * Run Codex through its app-server until nothing is left to do: the turn the
 * run was started with, the messages queued meanwhile, and the turns Codex
 * starts itself while its goal is active.
 */
export async function runCodexAppServer(
  run: CodingRun,
  emit: CodingEmitter,
  permission: PermissionRequest,
  signal: AbortSignal,
  knowledge: CodingLease,
  preface: string,
): Promise<void> {
  if (signal.aborted) return;
  const input = run.input;
  if (!input) throw new Error('A Codex run needs its input.');
  const command = withParentDeathSignal(process.env.SYNDATIS_CODEX_BIN || 'codex', codexAppServerArgs(run, knowledge));
  const child = spawn(command.command, command.args, {
    cwd: run.projectDirectory, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    env: { ...process.env, [KNOWLEDGE_MCP_TOKEN_ENV]: knowledge.token },
  }) as ChildProcessWithoutNullStreams;
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-8000); });

  const plan = run.todo ? new CodexPlanWatch() : undefined;
  const plannedTurns = new Set<string>();
  let threadId: string | undefined = run.providerSessionId;
  /** The thread is loaded in this process (started or resumed): until then nothing may start a turn on it. */
  let threadOpen = false;
  let turnId: string | undefined;
  /** Turns we asked for that have not reported their start yet. */
  let startsRequested = 0;
  let turnsStarted = 0;
  let lastText = '';
  let failure: Error | undefined;
  /** The first turn of the run carries the preface (the knowledge protocol and the machine's rules). */
  let prefaced = false;
  /** Messages waiting for the running turn to end (queued, or a steer that found no turn). */
  const waiting: CodingInputItem[] = [];
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => { finish = resolve; });
  let ended = false;
  let graceTimer: NodeJS.Timeout | undefined;
  const clearGrace = () => { if (graceTimer) clearTimeout(graceTimer); graceTimer = undefined; };
  const end = (error?: Error) => {
    if (ended) return;
    ended = true;
    if (error && !signal.aborted) failure ??= error;
    clearGrace();
    finish();
  };

  const peer = new AppServerPeer(child, (method, params) => notification(method, params), (method, params) => serverRequest(method, params),
    (error) => end(failure ? undefined : new Error(`${error.message}${stderr.trim() ? ` ${stderr.trim().slice(-2000)}` : ''}`)));

  /** Messages whose turn/start failed once: tried again after the next turn, then handed back. */
  const retried = new Set<CodingInputItem>();
  const startTurn = async (item: CodingInputItem) => {
    if (input.isCancelled(item.id)) { void next(); return; }
    clearGrace();
    const body = prefaced || !preface ? item.text : `${preface}\n\n---\n\nUser assignment:\n${item.text}`;
    prefaced = true;
    startsRequested += 1;
    try {
      await peer.request('turn/start', { threadId, input: text(body) }, 60_000);
      // It starts a turn of its own: delivered as a queued message, whatever it was sent as.
      if (item.id) emit({ type: 'coding_delivered', data: { ids: [item.id], mode: 'queue' } });
    } catch (error) {
      startsRequested = Math.max(0, startsRequested - 1);
      if (!item.id) { end(error instanceof Error ? error : new Error(String(error))); return; }
      if (!retried.has(item)) {
        // Kept at the front: the next turn's end tries again.
        retried.add(item);
        waiting.unshift(item);
        if (!turnId) armGrace();
        return;
      }
      emit({ type: 'coding_undelivered', data: { ids: [item.id], error: error instanceof Error ? error.message : String(error) } });
      void next();
    }
  };

  const steer = async (item: CodingInputItem) => {
    if (input.isCancelled(item.id)) return;
    const expected = turnId;
    if (!expected || !threadOpen) {
      // No turn to steer (between turns, or the thread not open yet): it starts the next one.
      waiting.push(item);
      if (threadOpen && !turnId && startsRequested === 0) void next();
      return;
    }
    try {
      await peer.request('turn/steer', { threadId, input: text(item.text), expectedTurnId: expected }, 30_000);
      if (item.id) emit({ type: 'coding_delivered', data: { ids: [item.id], mode: 'steer' } });
    } catch {
      // The turn ended between the check and the request (or does not take
      // steering, a review or a compaction): it waits for the next turn.
      waiting.push(item);
      if (!turnId) void next();
    }
  };

  /** After a turn: the next waiting message starts a turn, or the run ends once the app-server starts none of its own. */
  const next = async () => {
    if (turnId || ended) return;
    const item = waiting.shift();
    if (item) { await startTurn(item); return; }
    if (startsRequested > 0) return;
    armGrace();
  };

  /** The run ends once a grace passes with no turn running, none asked for and nothing waiting (a retry waits for it). */
  const armGrace = () => {
    clearGrace();
    graceTimer = setTimeout(() => {
      if (turnId || startsRequested > 0) return;
      // A message that failed to start a turn once gets its second try now.
      if (waiting.length) { void next(); return; }
      end();
    }, continuationGraceMs());
    graceTimer.unref?.();
  };

  const notification = (method: string, params: any) => {
    switch (method) {
      case 'turn/started': {
        clearGrace();
        turnId = params.turn?.id;
        startsRequested = Math.max(0, startsRequested - 1);
        turnsStarted += 1;
        // A turn the app-server started itself (the goal's continuation): the
        // session reads running again.
        emit({ type: 'coding_turn_start', data: {} });
        return;
      }
      case 'turn/completed': {
        const turn = params.turn ?? {};
        if (turn.id && turnId && turn.id !== turnId) return;
        turnId = undefined;
        const failed = turn.status === 'failed';
        if (failed) emit({ type: 'notice', data: { level: 'error', message: `Codex turn failed: ${turn.error?.message ?? 'no reason given'}` } });
        emit({ type: 'coding_result', data: { text: lastText, ...(failed ? { failed: true } : {}) } });
        lastText = '';
        // A failed turn with nothing waiting ends the run as a failure.
        if (failed && waiting.length === 0) { end(new Error(turn.error?.message ?? 'Codex turn failed.')); return; }
        void next();
        return;
      }
      case 'turn/plan/updated': {
        // Codex's own plan (update_plan): with the TODO it is noted for the
        // closing notice; without it, shown as the step exec showed it as.
        const steps = Array.isArray(params.plan) ? params.plan : [];
        const asList = { type: 'todo_list', items: steps.map((p: any) => ({ text: String(p.step ?? ''), completed: p.status === 'completed' })) };
        if (plan?.observe(asList)) return;
        const id = `plan_${params.turnId ?? 'turn'}`;
        if (!plannedTurns.has(id)) { plannedTurns.add(id); emit({ type: 'tool_call', data: { id, name: 'todo_list', arguments: asList } }); }
        emit({ type: 'tool_result', data: { id, name: 'todo_list', result: asList } });
        return;
      }
      case 'thread/goal/updated':
        emit({ type: 'coding_goal', data: { goal: params.goal ?? null } });
        return;
      case 'thread/goal/cleared':
        emit({ type: 'coding_goal', data: { goal: null } });
        return;
      case 'error': {
        const message = params.error?.message ?? 'Codex reported an error.';
        emit({ type: 'progress', data: { message: params.willRetry ? `${message} (retrying)` : message } });
        return;
      }
      case 'item/started':
      case 'item/completed': {
        const item = params.item;
        if (!item || typeof item.type !== 'string') return;
        if (item.type === 'agentMessage') {
          if (method === 'item/completed') {
            lastText = item.text ?? '';
            emit({ type: 'message_assistant', data: { content: item.text ?? '' } });
          }
          return;
        }
        if (['userMessage', 'reasoning', 'hookPrompt', 'contextCompaction', 'plan'].includes(item.type)) return;
        const name = toolName(item.type);
        const args = item.type === 'commandExecution' ? item.command
          : item.type === 'mcpToolCall' ? { server: item.server, tool: item.tool, arguments: item.arguments }
            : item.type === 'fileChange' ? { changes: item.changes } : item;
        if (method === 'item/started') { emit({ type: 'tool_call', data: { id: item.id, name, arguments: args } }); return; }
        const output = item.type === 'commandExecution' ? (item.aggregatedOutput ?? '')
          : item.type === 'mcpToolCall' ? (item.error ?? item.result ?? '') : item;
        const failedItem = item.status === 'failed' || item.status === 'declined' || (typeof item.exitCode === 'number' && item.exitCode !== 0) || (item.type === 'mcpToolCall' && item.error);
        emit({ type: 'tool_result', data: { id: item.id, name, ...(failedItem ? { error: output } : { result: output }) } });
        return;
      }
      default:
    }
  };

  /** What Codex asks of us: approvals go to the user's permission handler; questions are declined. */
  const serverRequest = async (method: string, params: any): Promise<unknown> => {
    if (method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval') {
      const ok = await permission('command_execution', { command: params.command ?? params.command?.join?.(' '), cwd: params.cwd, reason: params.reason });
      return { decision: ok ? 'accept' : 'decline' };
    }
    if (method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval') {
      const ok = await permission('file_change', { reason: params.reason, grantRoot: params.grantRoot });
      return { decision: ok ? 'accept' : 'decline' };
    }
    if (method === 'mcpServer/elicitation/request') return { action: 'decline', content: null, _meta: null };
    throw new Error(`Not supported by this client: ${method}`);
  };

  // Input: the run's first message, then what the session sends while it runs.
  const pump = (async () => {
    for await (const item of input.items()) {
      if (ended) break;
      if (!item.query) continue;
      if (!threadOpen) { waiting.push(item); continue; }
      if (item.priority === 'next') await steer(item);
      else if (turnId || startsRequested > 0) waiting.push(item);
      else await startTurn(item);
    }
  })();

  const abort = () => {
    const active = turnId;
    void (active && threadId ? peer.request('turn/interrupt', { threadId, turnId: active }, 3_000).catch(() => {}) : Promise.resolve())
      .finally(() => end());
  };
  signal.addEventListener('abort', abort, { once: true });

  const control: CodexRunControl = {
    goal: (method, params) => peer.request<CodexGoalAnswer>(method, { ...params, threadId }, 15_000),
    get turnActive() { return turnId !== undefined; },
  };

  try {
    await peer.request('initialize', { clientInfo: { name: 'syndatis-agent', version: '1.0.0' }, capabilities: {} }, 20_000);
    peer.notify('initialized', {});
    const threadParams = {
      cwd: run.projectDirectory, model: run.model ?? DEFAULT_CODING_MODELS.codex,
      sandbox: run.access ?? 'read-only', approvalPolicy: 'on-request',
      // A run on a goal has no message of ours to carry the preface: the
      // app-server starts its turns itself, so it goes as developer instructions.
      ...(knowledge.developerInstructions || (run.goal && preface)
        ? { developerInstructions: [knowledge.developerInstructions, run.goal ? preface : undefined].filter(Boolean).join('\n\n') } : {}),
    };
    const opened = threadId
      ? await peer.request('thread/resume', { threadId, ...threadParams, excludeTurns: true }, 60_000)
      : await peer.request('thread/start', threadParams, 60_000);
    threadId = opened?.thread?.id ?? threadId;
    if (!threadId) throw new Error('Codex app-server opened no thread.');
    threadOpen = true;
    emit({ type: 'provider_session', data: { id: threadId } });
    input.codex = control;

    if (run.goal) {
      // A goal set on a chat no run was live in: once it is active on the
      // loaded thread the app-server starts the turn itself.
      await control.goal('thread/goal/set', { origin: 'user', status: run.goal.status, ...(run.goal.objective ? { objective: run.goal.objective } : {}) });
      const timer = setTimeout(() => {
        if (turnsStarted === 0 && startsRequested === 0 && !ended) void startTurn({ text: CODEX_CONTINUE_PROMPT, query: true });
      }, GOAL_START_WAIT_MS);
      timer.unref?.();
    } else {
      // Messages that arrived before the thread was open.
      const first = waiting.shift();
      if (first) await startTurn(first);
    }
    await finished;
  } catch (error) {
    if (!signal.aborted) failure ??= error instanceof Error ? error : new Error(String(error));
  } finally {
    signal.removeEventListener('abort', abort);
    clearGrace();
    if (input.codex === control) input.codex = undefined;
    // What was still waiting goes back to the session, undelivered.
    const left = waiting.splice(0).filter((item) => item.id).map((item) => item.id!);
    if (left.length) emit({ type: 'coding_undelivered', data: { ids: left, error: signal.aborted ? 'stopped' : 'the run ended' } });
    input.close();
    await pump.catch(() => {});
    const notice = plan?.notice();
    if (notice) emit({ type: 'notice', data: { level: 'warning', message: notice } });
    peer.fail(new Error('closed'));
    child.stdin.end();
    await reapChild(child);
  }
  if (failure && !signal.aborted) throw failure;
}
