/**
 * Run a workflow synchronously on an existing executor.
 *
 * Extracted from `StateBasedAgentFactory.buildDelegateContext` so the
 * same "spawn a child workflow on a shared executor, then restore the
 * parent's state" bookkeeping backs both:
 *   - the in-workflow `delegate` tool (child spawned from a parent state), and
 *   - chat-session workflow tools (child spawned from a free-form chat).
 *
 * The executor is shared, so a child run clobbers three things the caller
 * needs back afterwards — tools, system prompt, and message history — all
 * because a StateMachineAgent re-registers tools / rewrites the system
 * prompt per state and may clear history (`historyMode: "clear"`). We
 * snapshot all three before the run and restore them in a `finally`.
 */

import type { LLMExecutor, Tool } from '../classes/LLMExecutor.js';
import { MCPClientWrapper } from '../classes/MCPClientWrapper.js';
import {
  InstrumentationEventType,
  type Instrumentation,
  type InstrumentationEvent,
} from '../lib/instrumentation.js';
import { getRunMcpTools, runHasMcpServer, runWithMcpTools } from '../lib/run-mcp-tools.js';
import type { WorkspaceScope } from '../services/workspace/index.js';
import type { ConnectionConfig } from '../types/connection.js';
import type { StateGraphConfig } from '../types/state-machine.js';

import type { HumanInputHandler } from './StateBasedAgentFactory.js';
import type { DelegateSpawnResult } from './workflow-delegate.js';
import { mcpServersForWorkflow } from './workflow-launch.js';

/**
 * Thrown by a one-pass HumanInputHandler when an iterative workflow loops
 * back to awaiting input a second time: the pass is done, and there is no
 * human to answer. `spawnWorkflowOnExecutor` catches it and returns the
 * report captured so far rather than reporting a failure. See
 * {@link makeOnePassInputHandler}.
 */
export class WorkflowPassComplete extends Error {
  /**
   * A stable marker carried in the message. The HumanInTheLoop machinery wraps
   * a handler's throw in a fresh Error ("could not obtain a human selection
   * (<original message>)…"), so an `instanceof` check downstream would miss it.
   * The marker survives the wrap; {@link isWorkflowPassComplete} looks for it.
   */
  static readonly MARKER = '__workflow_pass_complete__';
  constructor() {
    super(`workflow one-pass complete ${WorkflowPassComplete.MARKER}`);
    this.name = 'WorkflowPassComplete';
  }
}

/** True when `err` is a pass-complete signal, even after the HITL wraps it. */
export function isWorkflowPassComplete(err: unknown): boolean {
  return (
    err instanceof WorkflowPassComplete ||
    (err instanceof Error && err.message.includes(WorkflowPassComplete.MARKER))
  );
}

/**
 * A HumanInputHandler for running a single pass of an iterative workflow with
 * no human present. It answers the FIRST HumanInTheLoop with `request` (the
 * assignment), driving the workflow forward; when the workflow loops back to
 * a HITL to await the next request, it throws {@link WorkflowPassComplete} to
 * end the pass. This mirrors, for the in-process fallback, what the server's
 * ChatWorkflowRunner does with startWorkflow / provideHumanInput.
 */
export function makeOnePassInputHandler(request: string): HumanInputHandler {
  let answered = false;
  return {
    async requestInput(
      _prompt,
      options,
    ): Promise<{ option: string; params?: Record<string, unknown> }> {
      if (answered) throw new WorkflowPassComplete();
      answered = true;
      const option = options[0];
      if (!option) throw new WorkflowPassComplete();
      // Fill the option's first text-ish required param with the request;
      // this is the `query` on an `awaitQuery`-style HITL.
      const params: Record<string, unknown> = {};
      const target =
        option.requiredParams?.find((p) => p.type === 'text' || p.type === 'string') ??
        option.requiredParams?.[0];
      if (target) params[target.name] = request;
      return { option: option.name, params };
    },
  };
}

/** One option offered by a HumanInTheLoop state, as seen by an answerer. */
export interface HumanAnswerOption {
  name: string;
  label: string;
  description?: string;
  requiredParams?: Array<{ name: string; type: string; label: string; required?: boolean }>;
}

/** Everything an answerer needs to stand in for the human at one HITL. */
export interface HumanAnswerRequest {
  /** The task the caller delegated to this workflow (the tool-call `request`). */
  delegatedTask?: string;
  /**
   * The calling session's transcript up to the delegating tool call, already
   * rendered to text and trimmed to a budget. This is what lets the answerer
   * respond as the caller would — it never sees the agent's live turn (that is
   * blocked awaiting this very workflow), only the conversation behind it.
   */
  transcript: string;
  /** The workflow's most recent output — empty at the opening HITL. */
  workflowOutput: string;
  /** The HITL prompt shown to a human. */
  prompt: string;
  /** The options a human could pick. */
  options: HumanAnswerOption[];
  /** 1 for the first HITL of this run, incrementing each time. */
  round: number;
}

/** An answerer's reply: pick an option and its params, or declare the task done. */
export interface HumanAnswer {
  /** True → the delegated task is complete; end the run rather than answer. */
  done?: boolean;
  /** The chosen option's name (defaults to the first option if omitted/unknown). */
  option?: string;
  /** Values for the chosen option's required params. */
  params?: Record<string, unknown>;
}

/**
 * Stands in for the human at a HITL: given the calling transcript and the
 * question, returns an answer. Used when a workflow runs with no human present
 * (a subagent, a nested workflow) — the caller's own executor answers on its
 * behalf, so the mechanism works for ANY workflow and for as many prompts as
 * the run raises, not just a canned opening request.
 */
export type AnswerAsHuman = (request: HumanAnswerRequest) => Promise<HumanAnswer>;

/**
 * How many HITLs an answerer is allowed to field before the run is force-ended.
 * A backstop against a workflow that loops on its HITL and an answerer that
 * never declares the task done — the run would otherwise never return.
 */
export const MAX_ANSWERED_PROMPTS = 20;
export const MAX_SPAWNED_WORKFLOW_TOOL_ROUNDS = 256;

export interface ExecutorStateSnapshot {
  tools: Tool[];
  systemPrompt: string | null;
  messages: ReturnType<LLMExecutor['getMessages']>;
  name: string;
  instrumentation: ReturnType<NonNullable<LLMExecutor['getInstrumentation']>> | undefined;
  autoPerformTool: boolean | undefined;
  autoToolState: ReturnType<NonNullable<LLMExecutor['getAutoToolRoundState']>> | undefined;
}

export function captureExecutorState(executor: LLMExecutor): ExecutorStateSnapshot {
  return {
    tools: executor.listTools(),
    systemPrompt: executor.getSystemPrompt(),
    messages: executor.getMessages().slice(),
    name: executor.getName(),
    instrumentation: executor.getInstrumentation?.(),
    autoPerformTool: executor.getAutoPerformTool?.(),
    autoToolState: executor.getAutoToolRoundState?.(),
  };
}

export function restoreExecutorState(executor: LLMExecutor, state: ExecutorStateSnapshot): void {
  executor.clearTools();
  for (const tool of state.tools) executor.addTool(tool);
  executor.setSystemPrompt(state.systemPrompt ?? '');
  executor.clearMessages();
  for (const message of state.messages) executor.addMessage(message);
  executor.setName(state.name);
  if (state.instrumentation !== undefined) executor.setInstrumentation(state.instrumentation);
  if (state.autoPerformTool !== undefined) executor.setAutoPerformTool(state.autoPerformTool);
  if (state.autoToolState !== undefined) executor.restoreAutoToolRoundState?.(state.autoToolState);
}

/** A rendered-transcript budget generous enough to carry real context. */
const TRANSCRIPT_BUDGET_CHARS = 12_000;

/** Render executor messages to a readable transcript, newest kept within budget. */
export function renderTranscript(
  messages: Array<Record<string, unknown>>,
  budget = TRANSCRIPT_BUDGET_CHARS,
): string {
  const lines: string[] = [];
  for (const m of messages) {
    const role = typeof m.role === 'string' ? m.role : 'unknown';
    if (Array.isArray((m as { tool_calls?: unknown }).tool_calls)) {
      const calls = (m as { tool_calls: Array<Record<string, unknown>> }).tool_calls
        .map((c) => (typeof c.name === 'string' ? c.name : 'tool'))
        .join(', ');
      lines.push(`${role} → called: ${calls}`);
      continue;
    }
    const content = typeof m.content === 'string' ? m.content : '';
    if (!content.trim()) continue;
    lines.push(`${role}: ${content}`);
  }
  const full = lines.join('\n');
  if (full.length <= budget) return full;
  // Keep the tail (most recent) and mark the elision — the recent turns are
  // the ones that bear on the question being answered.
  return `[…earlier turns omitted…]\n${full.slice(full.length - budget)}`;
}

export interface SpawnWorkflowOptions {
  /** Instrumentation forwarded to the child agent. */
  instrumentation?: Instrumentation;
  /** Working directory for the child's file/shell tools. */
  workingDirectory?: string;
  /**
   * The project and task the parent run belongs to, so the child's knowledge
   * tools file their writes in the same place. A sub-workflow is part of the
   * same piece of work as the workflow that spawned it.
   */
  workspaceScope?: WorkspaceScope;
  /** Extra tools the child's states may reference. */
  tools?: Tool[];
  /** Human-input handler for the child's HumanInTheLoop states. */
  humanInputHandler?: HumanInputHandler;
  /**
   * When set, a HITL is answered by this callback (the caller's executor
   * standing in for the human) instead of `humanInputHandler`. Preferred over
   * the canned one-pass handler: it handles arbitrary HITLs at any point, not
   * just a single opening request.
   */
  answerAsHuman?: AnswerAsHuman;
  /** The delegated task (tool-call `request`), passed through to the answerer. */
  delegatedRequest?: string;
  /** Abort the child on its first error. */
  abortOnError?: boolean;
  /** Register the live child for parent cancellation; returns an unregister callback. */
  registerChild?: (child: { requestInterrupt: (reason?: string) => void }) => () => void;
  /**
   * Require a `wfDescription` on the child's tool calls (see
   * StateBasedAgentFactory). Inherited from the caller so a spawned
   * sub-workflow narrates its work the same way its parent does — otherwise a
   * delegated run is the one stretch of the transcript with nothing but raw
   * tool names, which is exactly where the narration is most wanted.
   */
  descriptiveMode?: boolean;
  /**
   * The connection the child's own states run on when they name none, and
   * the one a `parallel: true` Foreach sizes its batches from
   * (`maxParallel`). Without it a parallel loop silently degrades to
   * sequential.
   */
  defaultConnection?: ConnectionConfig;
  /**
   * Start the child on an empty history (the caller's comes back afterwards).
   * A shared executor otherwise hands its first state the caller's whole
   * conversation, ending in the caller's unanswered tool call, and a
   * `retain` workflow carries on with the caller's task rather than its own
   * prompt.
   */
  freshHistory?: boolean;
}

/**
 * Build a HumanInputHandler that delegates each question to `answer`, threading
 * in the calling transcript and the workflow's latest output. `getOutput`
 * reads the last agent message captured during the run. Ends the run when the
 * answerer declares the task done or the prompt cap is hit.
 */
function handlerFromAnswerer(
  answer: AnswerAsHuman,
  getTranscript: () => string,
  getOutput: () => string,
  delegatedRequest: string | undefined,
): HumanInputHandler {
  let round = 0;
  return {
    async requestInput(prompt, options): Promise<{ option: string; params?: Record<string, unknown> }> {
      round += 1;
      if (round > MAX_ANSWERED_PROMPTS) throw new WorkflowPassComplete();
      const reply = await answer({
        delegatedTask: delegatedRequest,
        transcript: getTranscript(),
        workflowOutput: getOutput(),
        prompt,
        options,
        round,
      });
      if (reply.done) throw new WorkflowPassComplete();
      // Fall back to the first option if the answerer named an unknown one, so
      // a slightly-off reply still advances the workflow rather than stalling.
      const chosen =
        (reply.option && options.find((o) => o.name === reply.option)) || options[0];
      if (!chosen) throw new WorkflowPassComplete();
      return { option: chosen.name, params: reply.params ?? {} };
    },
  };
}

/**
 * Start the MCP servers the workflow's abilities call for and the calling run
 * does not already have open, as a run the server launches does. One that does
 * not start is reported, and the workflow runs without it.
 */
async function openMissingMcpServers(
  config: StateGraphConfig,
  instrumentation: Instrumentation,
): Promise<MCPClientWrapper | undefined> {
  const missing = mcpServersForWorkflow(config).filter((name) => !runHasMcpServer(name));
  if (missing.length === 0) return undefined;
  const client = new MCPClientWrapper(missing);
  await client.initializeClients();
  for (const name of missing) {
    const error = client.getConnectionError(name);
    if (!error) continue;
    instrumentation.emit({
      type: InstrumentationEventType.ExecutorNotice,
      data: { kind: 'mcp_unavailable', message: `MCP server '${name}' did not start: ${error}. The workflow runs without its tools.` },
      emitter: config.name,
    });
  }
  return client;
}

/**
 * Run `childConfig` to completion on `executor` with `inputs` as its
 * initial params, collect its declared outputs (plus a free-form
 * `__result`), and restore the executor to exactly its pre-spawn state.
 *
 * Never throws for workflow-level failures — those come back as
 * `{ ok: false, error }` so the calling tool can surface them to the LLM
 * as a normal, parsable result.
 */
export async function spawnWorkflowOnExecutor(
  executor: LLMExecutor,
  childConfig: StateGraphConfig,
  inputs: Record<string, unknown>,
  options: SpawnWorkflowOptions = {},
): Promise<DelegateSpawnResult> {
  // Dynamic import breaks the StateBasedAgentFactory → workflow-delegate →
  // (would-be) workflow-spawn import cycle: the factory can call us while
  // we still construct a factory instance here.
  const { StateBasedAgentFactory } = await import('./StateBasedAgentFactory.js');

  const saved = captureExecutorState(executor);
  if (options.freshHistory) executor.clearMessages();
  const savedAutoToolState = saved.autoToolState;
  const scopesAutoToolBudget =
    savedAutoToolState !== undefined &&
    typeof executor.setAutoToolRoundLimit === 'function' &&
    typeof executor.restoreAutoToolRoundState === 'function';

  // The workflow shares the caller's executor but not its consumed counter.
  // The ceiling is per state visit (StateMachineAgent restarts the count on
  // entering a state). An unlimited caller (a persona subagent) stays
  // unlimited inside the workflow; a bounded caller gets a workflow-derived
  // ceiling.
  const childAutoToolRoundLimit = scopesAutoToolBudget
    ? savedAutoToolState.limit === null
      ? null
      : Math.max(1, Math.min(childConfig.maxIterations ?? 100, MAX_SPAWNED_WORKFLOW_TOOL_ROUNDS))
    : undefined;

  // Track the last non-empty agent message. For an iterative workflow ended
  // by the one-pass handler, execute() never returns a result, so this is the
  // only place the report (e.g. a coding council's `finalize` answer) can come
  // from — the same rule ChatWorkflowRunner uses.
  let lastContent = '';
  let unregisterChild: (() => void) | undefined;
  let mcpClient: MCPClientWrapper | undefined;
  const capture: Instrumentation = {
    emit(event: InstrumentationEvent): void {
      if (event.type === InstrumentationEventType.AgentMessage) {
        const content = (event.data as { content?: unknown } | undefined)?.content;
        if (typeof content === 'string' && content.trim()) lastContent = content;
      }
      options.instrumentation?.emit(event);
    },
  };

  // Prefer the executor-as-human answerer when given: it can field arbitrary
  // HITLs using the (frozen) calling transcript and the workflow's running
  // output. Fall back to any explicit handler otherwise.
  const renderedTranscript = renderTranscript(saved.messages as Array<Record<string, unknown>>);
  const humanInputHandler = options.answerAsHuman
    ? handlerFromAnswerer(
        options.answerAsHuman,
        () => renderedTranscript,
        () => lastContent,
        options.delegatedRequest,
      )
    : options.humanInputHandler;

  try {
    const childFactory = new StateBasedAgentFactory();
    const childAgent = childFactory.createAgent(childConfig, {
      executor,
      tools: options.tools ?? [],
      instrumentation: capture,
      initialParams: inputs,
      humanInputHandler,
      abortOnError: options.abortOnError ?? false,
      workingDirectory: options.workingDirectory,
      workspaceScope: options.workspaceScope,
      autoToolRoundLimit: childAutoToolRoundLimit,
      descriptiveMode: options.descriptiveMode,
      defaultConnection: options.defaultConnection,
    });
    unregisterChild = options.registerChild?.(childAgent);

    // After registering the child, so that a stop while the servers start reaches it.
    mcpClient = await openMissingMcpServers(childConfig, capture);
    const result = await runWithMcpTools(
      mcpClient ? [mcpClient, ...getRunMcpTools()] : getRunMcpTools(),
      () => childAgent.execute(inputs),
    );

    // Prefer the child's declared `outputParameters`; always include the
    // final content as `__result` so callers get a summary even when the
    // workflow declares no formal outputs.
    const childParams = childAgent.getStateParameters();
    const output: Record<string, unknown> = {};
    const declared = childConfig.outputParameters ?? [];
    for (const param of declared) {
      if (childParams.has(param.name)) {
        output[param.name] = childParams.get(param.name);
      }
    }
    if (result.content) output.__result = result.content;
    return { ok: true, output };
  } catch (err) {
    // A run ended by the answerer (or one-pass handler) declaring the task
    // done is a clean finish, not a failure — even though the HITL machinery
    // wrapped the signal. Hand back the report from the last agent message.
    if (isWorkflowPassComplete(err)) {
      return { ok: true, output: lastContent ? { __result: lastContent } : {} };
    }
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, error: msg };
  } finally {
    unregisterChild?.();
    restoreExecutorState(executor, saved);
    await mcpClient?.close().catch((err: unknown) => console.warn('[workflow-spawn] Failed to close MCP clients:', err));
  }
}
