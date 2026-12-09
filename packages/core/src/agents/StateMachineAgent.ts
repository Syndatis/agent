import { getAbilityRegistry , AbilityRegistry } from '../abilities/AbilityRegistry.js';
import { LLMAgent } from '../classes/LLMAgent.js';
import { LLMExecutor, Response, StreamingChunk, Tool } from '../classes/LLMExecutor.js';
import { Instrumentation, InstrumentationEventType } from '../lib/instrumentation.js';
import { isConnectionFailureMessage } from '../lib/provider-errors.js';
import { currentDirectoryGrants, DirectoryGrants, runWithWorkingDirectory } from '../lib/working-directory.js';
import { appendKnowledgeContext, describeKnowledgeScope, type KnowledgeScopeContext } from '../plugins/builtin/knowledge-base/index.js';
import { runWithSkillContext, SkillContext } from '../plugins/builtin/knowledge-base/skills-context.js';
import { PROJECT_GUIDANCE_MARKER, renderProjectGuidance } from '../plugins/builtin/project-notes/index.js';
import { ConnectionService } from '../services/ConnectionService.js';
import { appendRules } from '../services/rules.js';
import { appendStorageGuidance } from '../services/storage-guidance.js';
import { WorkflowMemoryStore } from '../services/WorkflowMemoryStore.js';
import {
  getWorkspaceScope,
  runWithWorkspaceScope,
  type WorkspaceScope,
} from '../services/workspace/index.js';
import { substituteParams } from '../types/provider.js';

import { wrapToolForDescriptive } from './descriptive-tool.js';
import {
    createFileStructuredTools,
    FILE_STRUCTURED_ABILITY,
    FILE_STRUCTURED_READ_ABILITY,
    FILE_STRUCTURED_WRITE_ABILITY,
} from './file-structured-tools.js';
import { connectionRefId, resolveStateConnection } from './state-connections.js';
import {
    createDelegateTools,
    DELEGATE_ABILITY,
    type DelegateContext,
} from './workflow-delegate.js';
import { evaluateParameterMapping, substituteExpressions, type ExpressionOptions } from './workflow-expressions.js';
import {
    WorkflowMemory,
    createMemoryTools,
    findMissingMemoryRefs,
    MEMORY_ABILITY_REMOVE,
    MEMORY_ABILITY_WRITE,
    substituteMemoryRefs,
} from './workflow-memory.js';

/**
 * Thrown by the StateMachineAgent loop when `requestInterrupt` has
 * been called. The error class lets the runtime (and tests)
 * distinguish a user interrupt from a regular run-time error so
 * we can keep status='interrupted' separate from status='error'
 * and avoid burning retry budget on a deliberate cancellation.
 */
export class WorkflowInterruptedError extends Error {
    public readonly reason: string;
    constructor(reason?: string) {
        const msg = reason ?? 'Workflow interrupted by user';
        super(msg);
        this.name = 'WorkflowInterruptedError';
        this.reason = msg;
    }
}

/**
 * Thrown by the StateMachineAgent loop when an LLM call fails with a
 * connection / network error that survived the executor's own internal
 * retries. Distinct from WorkflowInterruptedError (deliberate cancel)
 * and from a plain run-time error: a dropped connection is transient
 * infrastructure, not a workflow fault, so the runtime pauses the run
 * into a RESUMABLE state (snapshot saved) instead of burning the
 * consecutive-error budget hammering a dead socket and ending as a hard
 * 'error'. Resume picks up from the snapshot once the link is back.
 */
export class WorkflowConnectionError extends Error {
    public readonly reason: string;
    constructor(reason?: string) {
        const msg = reason ?? 'Connection lost';
        super(msg);
        this.name = 'WorkflowConnectionError';
        this.reason = msg;
    }
}

export class AutoToolRoundLimitError extends Error {
    constructor(state: string, reason?: string) {
        super(
            `Automatic tool round limit reached in workflow state '${state}'. ` +
            (reason?.trim() || 'The executor refused the next tool call.'),
        );
        this.name = 'AutoToolRoundLimitError';
    }
}

/**
 * Thrown when a state's prompt reads `$memory("key")` for a key nothing has
 * written. Fails the transition into that state rather than rendering a
 * placeholder, because a state missing its central input cannot do its job and
 * has no way to recover: the model sees a prompt with a hole in it, usually
 * lacks the tools to go find the real value, and burns its budget on whatever
 * tool it does have. Failing here points at the actual mistake — the key
 * mismatch between the writing state and the reading one.
 */
export class MissingMemoryReferenceError extends Error {
    public readonly stateName: string;
    public readonly missingKeys: string[];
    constructor(stateName: string, missingKeys: string[], availableKeys: string[]) {
        super(
            `State '${stateName}' reads $memory(${missingKeys.map(k => `"${k}"`).join(', ')}) ` +
            `but ${missingKeys.length === 1 ? 'that key was' : 'those keys were'} never written. ` +
            `Keys currently in workflow memory: ${availableKeys.length ? availableKeys.join(', ') : '(none)'}. ` +
            `Check that the state which produces this value writes it under the same key.`,
        );
        this.name = 'MissingMemoryReferenceError';
        this.stateName = stateName;
        this.missingKeys = missingKeys;
    }
}

export type ConditionFunction = (params: Map<string, any>, agent: StateMachineAgent) => Promise<boolean>;
export type EntryActionFunction = (params: Map<string, any>, agent: StateMachineAgent) => Promise<void>;
export type ExitActionFunction = (params: Map<string, any>, agent: StateMachineAgent, nextState: string) => Promise<void>;
export type TransitionHandler = (params: Map<string, any>, agent: StateMachineAgent) => Promise<void | string>;

export interface InteractionRecord {
    /** Key for the conversation bucket; messages with the same key are merged. */
    conversationId: string;
    /**
     * Which side of the exchange to capture. If omitted, both 'user' and 'agent'
     * are captured (the full prompt-response pair). Set to 'user' or 'agent' for
     * cases where only one side exists (e.g., HITL states with no LLM call).
     */
    role?: 'user' | 'agent';
}

export interface StateTransition {
    name?: string;
    description?: string;
    target: string;
    visibleToLLM?: boolean;
    condition?: ConditionFunction;
    parameterMapping?: Record<string, string>;
    errorTransition?: boolean;
    handlers?: TransitionHandler[];
    /**
     * When this transition fires, capture the last message of the given role
     * from the executor's message history and store it under `conversationId`.
     * Multiple transitions can record to the same conversationId to build up
     * a multi-turn summary that survives history: "clear".
     */
    record?: InteractionRecord;
}

export interface AgentState {
  name: string;
  description: string;
  type: 'llm' | 'semi-auto' | 'auto';
  tools: Tool[];
  transitions: StateTransition[];
  prompt?: string;
  promptGenerator?: (params: Map<string, any>) => Promise<string> | string;
  entryActions?: Array<EntryActionFunction>;
  exitActions?: Array<ExitActionFunction>;
  errorRecoveryTransition?: string;
  inherentToolRestriction?: string[];
  abilities?: string[]; // Required abilities for tool filtering
  /**
   * Optional per-state connection override. When set, the agent runs this
   * state's LLM calls on a dedicated executor built from this connection
   * (a connection id, or a `${param}` reference resolved at run time)
   * instead of the workflow's default executor. Lets different states in
   * one workflow run on different models. See `ensureActiveExecutor`.
   */
  connectionId?: string;
  /**
   * Human-gated state (HumanInTheLoop): its transitions are driven ONLY
   * by an explicit human selection (`stateParams.nextState`, set by the
   * entry action once the user answers). Such a state must NEVER fall
   * through to a default/auto transition — doing so would silently hand
   * control to the next state (and its LLM) when the human input couldn't
   * be obtained. `processTransitions` enforces this.
   */
  humanGated?: boolean;
}

/** Abilities the agent wires itself, not through the ability registry. */
const BUILT_IN_ABILITIES = new Set([
    MEMORY_ABILITY_WRITE, MEMORY_ABILITY_REMOVE, DELEGATE_ABILITY,
    FILE_STRUCTURED_ABILITY, FILE_STRUCTURED_READ_ABILITY, FILE_STRUCTURED_WRITE_ABILITY,
]);

/**
 * The tool name a transition is offered under: its `name`, else
 * `transition_to_<target>`. A name an earlier transition of the same state
 * already took gets the transition's index (`transition_<i>_to_<target>`,
 * `<name>_<i>`), so no transition is dropped as a duplicate tool.
 */
export function transitionToolName(state: AgentState, transition: StateTransition): string {
    const all = state.transitions ?? [];
    const base = (t: StateTransition) => t.name ?? `transition_to_${t.target}`;
    const index = all.indexOf(transition);
    const name = base(transition);
    if (index <= 0 || !all.slice(0, index).some((t) => base(t) === name)) return name;
    return transition.name ? `${transition.name}_${index}` : `transition_${index}_to_${transition.target}`;
}

export default class StateMachineAgent extends LLMAgent {
    private states: Map<string, AgentState>;
    private stateParams: Map<string, any>;
    private maxIterations: number;
    /** The state that already got its one corrective turn after the loop guard stopped it. */
    private loopStopNudgedIn: string | null = null;
    private autoToolRoundLimit: number | null;
    private iterationCount: number;
    private inherentTools: Tool[] = [];
    private globalPromptGenerator: ((state: AgentState, params: Map<string, any>, memory?: WorkflowMemory) => Promise<string> | string) | undefined;

    // State management
    private currentState: string;
    private previousState: string | null = null;
    private abortOnError: boolean | undefined;

    // Track which state the LLM was last invoked in, so that re-invocations
    // in the same state (no transition occurred) receive a continuation prompt
    // instead of the full state prompt being repeated as a new user message.
    private lastLLMInvocationState: string | null = null;

    // Optional chunk handler. When set, each state's LLM call is dispatched
    // through executor.executeStreaming so consumers (workflow sessions in
    // particular) can forward reasoning_delta / delta as SSE events.
    private chunkHandler: ((chunk: StreamingChunk) => void) | null = null;

    // Interaction history: captures messages on transitions that declare `record`.
    // Map keyed by conversationId; each entry is an ordered list of captured
    // messages with their role (user/agent). Survives history: "clear" by being
    // stored as plain objects on the agent, not in the executor's message history.
    private interactionHistoryMap: Map<string, Array<{ role: 'user' | 'agent'; content: string }>> = new Map();

    // Workflow memory: per-run key→value store, written by states with the
    // memory:write/memory:remove abilities, read via the `$memory()` /
    // `$memory("key")` template syntax. Survives history: "clear" and state
    // transitions; reset on each execute().
    private workflowMemory: WorkflowMemory = new WorkflowMemory();

    // Delegate context: lazily resolved on first tool registration so
    // the StateBasedAgentFactory can return the agent synchronously
    // while the catalogue (which requires async WorkflowService
    // lookups) loads in the background. `delegateBootstrap` is the
    // factory-provided async loader; `delegateContext` is the cached
    // result; `delegateBootstrapDone` flips once after the first run
    // so a missing context (no `delegates` declared) doesn't retry on
    // every state entry.
    private delegateBootstrap: (() => Promise<DelegateContext | null>) | null = null;
    private delegateContext: DelegateContext | null = null;
    private delegateBootstrapDone: boolean = false;

    // Working directory for path-resolution inside built-in tools like
    // `file:structured`. Relative paths in tool args resolve against
    // this. Defaults to process.cwd(); the factory overrides it from
    // CreateAgentOptions.workingDirectory.
    private workingDirectory: string = process.cwd();
    /**
     * Whether the run was given its working directory. The fallback is the
     * server's own cwd, whose AGENTS.md / CLAUDE.md are not the run's project.
     */
    private workingDirectoryGiven = false;
    /** See {@link directoryGrants}. */
    private grants?: DirectoryGrants;
    /** Where the run's first turn worked: fs_cwd may always return there. */
    private homeDirectory?: string;
    /**
     * The project and task this run belongs to. A workflow launched from a
     * chat inherits it through the async context; one started from the API
     * gets it from the session. Published for the duration of every LLM turn,
     * so the knowledge tools in any state read and write the right scope.
     */
    private workspaceScope: WorkspaceScope | undefined;
    /** Executors that already carry the knowledge-base protocol — one per state connection. */
    private readonly knowledgeApplied = new WeakSet<LLMExecutor>();
    /** Executors that already carry the user's rules — one per state connection. */
    private readonly rulesApplied = new WeakSet<LLMExecutor>();

    // Descriptive mode: when on, every tool registered with the executor
    // is wrapped to require a `wfDescription` string parameter. The
    // description is captured into `toolCall.arguments` (and forwarded
    // via the standard ToolCallRequested SSE event) but stripped before
    // the real handler runs. A UI can then surface the LLM's own
    // natural-language description of each action instead of the raw
    // tool name. Runtime-only — never persisted into the workflow
    // config, so the same workflow can run with or without it.
    private descriptiveMode: boolean = false;
    /**
     * The workflow's `allowTrustedExpressions`: whether parameter mappings and
     * `${...}` expressions in prompts run with full access instead of in the
     * expression sandbox. The factory sets it; off otherwise.
     */
    private trustedExpressions: boolean = false;
    /**
     * Bumped by every transition. Each tool registered for a state remembers
     * the value it was registered under, and refuses once it changed: a call
     * later in the same batch as a transition belongs to a state the workflow
     * has already left.
     */
    private transitionEpoch: number = 0;
    /** Abilities already reported as providing no tool (see noticeUnresolvedAbilities). */
    private readonly unresolvedAbilities = new Set<string>();

    // Per-state connection override (see AgentState.connectionId).
    // `stateExecutors` caches one executor per resolved connection id so a
    // connection is built once and reused across states/iterations.
    // `activeExecutor`, when non-null, is returned by getExecutor() in
    // place of the base executor for the duration of the current state —
    // ensureActiveExecutor sets it before tool registration / LLM calls.
    private stateExecutors: Map<string, LLMExecutor> = new Map();
    private activeExecutor: LLMExecutor | null = null;

    // Cross-run persistent memory (iterative workflows). When set, the
    // agent seeds workflowMemory from the durable store at the start of a
    // fresh run instead of clearing it, and flushes it back on every
    // memory mutation and on completion. Null = ephemeral per-run memory
    // (the default for non-iterative workflows).
    private persistentMemoryKey: string | null = null;

    // True when workflowMemory was injected via setWorkflowMemory (a
    // parallel-Foreach child sharing its PARENT's store). Suppresses the
    // run-start clear so children never wipe the parent's findings.
    private usesSharedMemory = false;

  // Meta-parameters
     private _error: string | null = null;

     // Stuck detection: track recent LLM responses to detect loops
     private responseHistory: Array<{content: string, hasToolCalls: boolean}> = [];
     private readonly MAX_RESPONSE_HISTORY = 3;

     // Stuck *recovery*: rather than aborting the whole workflow the
     // instant the detector fires (which throws away every iteration of
     // accumulated work — the candidate list in memory, the foreach
     // progress, etc.), we first try to nudge the model back onto the
     // rails. `recoveryNudge`, when set, replaces the next turn's prompt
     // with a corrective message that names the model's escape routes and
     // calls out the specific failure (most commonly: tool calls written
     // as text/XML instead of issued through the tool interface). Only
     // after MAX_STUCK_RECOVERIES nudges in the same state fail to
     // produce progress do we give up and abort. `lastThinking` is kept
     // so the nudge can inspect what the model emitted in its reasoning
     // channel (where the bogus <tool_call> blocks usually land).
     private stuckRecoveries: number = 0;
     private readonly MAX_STUCK_RECOVERIES = 2;
     private recoveryNudge: string | null = null;
     private lastThinking: string = '';

     // Consecutive error tracking: prevent infinite error loops
     private consecutiveErrors: number = 0;
     private readonly MAX_CONSECUTIVE_ERRORS = 3;

     // Whether the current state still has pending entry actions to
     // run. The signal is "did a transition just happen" — set true
     // initially (so the initial state's entry actions fire on the
     // first loop tick), reset to false after entry actions run, and
     // set back to true at the end of every `handleTransition` call.
     //
     // The old heuristic (compare state-name to last-entry-action
     // state) silently broke Foreach self-loops, where
     // `repeatTransition === <own name>`: the state name didn't
     // change across the self-transition, so the iterator-advancing
     // entry action never re-ran and the loop spun forever on item
     // 0 until `maxIterations` aborted.
     private pendingEntryActions: boolean = true;

     // Inline human-in-the-loop resolution (transient — never checkpointed).
     //
     // When the LLM in a Decision/llm state calls a transition tool whose
     // target is a `humanGated` (HumanInTheLoop) state, we resolve the human
     // interaction *inside that tool call* — before it returns — so the
     // model receives one coherent tool result describing the human's
     // decision instead of a stray follow-up completion fired for the state
     // it just left while the human is still choosing.
     //
     // `resolvingHumanGatedInline` is true only while that inline entry-action
     // pass runs; the HITL's history-clear and user-echo side effects consult
     // it and skip (they would corrupt the in-flight tool turn — the
     // assistant `tool_call` this runs under). `inlineResolvedHitlState` names
     // the state whose gate was already satisfied inline, so the main loop's
     // re-entry of that state skips the re-prompt exactly once. Both are reset
     // on construction and deliberately excluded from toJSON/fromJSON: a
     // resumed run that died mid-HITL must re-prompt, not assume an answer.
     private resolvingHumanGatedInline: boolean = false;
     private inlineResolvedHitlState: string | null = null;

     // Interrupt support: WorkflowManager.cancelWorkflow flips this on
     // and then any LLM call's AbortController rejects. The flag is
     // checked at the top of every iteration of execute() AND
     // immediately after the LLM call returns/throws inside invokeLLM
     // — both points throw `WorkflowInterruptedError`, which the catch
     // blocks recognise and rethrow without retry/condensation.
     private interrupted: boolean = false;
     private interruptReason: string | null = null;
     /** Aborted by `requestInterrupt`, replaced by `clearInterrupt`: work outside an LLM call (providers) listens to it. */
     private runAbort = new AbortController();

     /**
      * Child agents spawned by the current state (e.g. the concurrent
      * explorers of a ParallelSubagents state) that run on their OWN
      * executors. `requestInterrupt` forwards to each so a cancel lands
      * on the work actually in flight — without this, interrupting during
      * a parallel phase would only abort THIS agent's (idle) executor and
      * stall until every child finished on its own. Populated/drained by
      * `registerInterruptChild` / `unregisterInterruptChild`.
      */
     private interruptChildren: Set<{ requestInterrupt: (reason?: string) => void }> = new Set();

     // Resume support: set by `fromJSON` to mark that this agent was
     // rehydrated from a persisted checkpoint. `execute()` consumes the
     // flag (one-shot) to take its resume-aware init path: it must NOT
     // wipe the restored currentState / stateParams / workflowMemory /
     // interactionHistoryMap the way a fresh run does — doing so was the
     // bug that made resuming a failed run lose every bit of accumulated
     // work. Only the transient, loop-scoped detectors and the stale
     // abort error are reset so the resumed attempt starts cleanly.
     private resuming: boolean = false;

    constructor(
        states: AgentState[],
        initialState: string,
        maxIterations = 100,
        tools: Tool[] = [],
        executor: LLMExecutor,
        name = "StateMachineAgent",
        globalPromptGenerator?: (state: AgentState, params: Map<string, any>, memory?: WorkflowMemory) => Promise<string> | string,
        instrumentation?: Instrumentation,
        abortOnError: boolean = false,
        autoToolRoundLimit?: number | null,
    ) {
        if (!executor) {
            throw new Error('StateMachineAgent requires an LLMExecutor.');
        }
        super(executor, name);
        // Stamp the executor with this agent's name so every tool /
        // LLM event it emits carries `emitter === name`, matching the
        // agent-level events. That's what lets the UI attribute each log
        // row to the agent that ran it — essential when parallel
        // subagents (each its own executor) interleave in the log.
        try { executor.setName(name); } catch { /* setName optional on exotic executors */ }
        this.states = new Map(states.map(state => [state.name, state]));
        this.currentState = initialState;
        this.stateParams = new Map();
        this.maxIterations = maxIterations;
        // No default ceiling: a long state visit is normal work, and the
        // executor's repeat and streak guards cover a state that loops. A
        // caller that wants a bound passes one.
        this.autoToolRoundLimit = autoToolRoundLimit ?? null;
        executor.setAutoToolRoundLimit?.(this.autoToolRoundLimit);
        this.iterationCount = 0;
        this.inherentTools = tools;
        this.abortOnError = abortOnError;
        this.globalPromptGenerator = globalPromptGenerator;

        this.setInstrumentation(instrumentation || null);
    }

    // Public accessors
    public getCurrentState(): string { return this.currentState; }
    public getStates(): AgentState[] { return [...this.states.values()]; }
    public getStateParameters(): Map<string, any> { return this.stateParams; }

    /**
     * Plain-object snapshot of the current stateParams, safe to ship
     * over SSE. Skips function-typed values (shouldn't happen, but
     * cheap defensiveness) and stringifies anything that fails JSON
     * serialisation so the UI gets _something_ rather than dropping
     * the field.
     */
    private toStateParamsSnapshot(): Record<string, unknown> {
        const out: Record<string, unknown> = {};
        for (const [k, v] of this.stateParams.entries()) {
            if (typeof v === 'function') continue;
            try {
                JSON.stringify(v);
                out[k] = v;
            } catch {
                out[k] = String(v);
            }
        }
        return out;
    }

    /**
     * Emit a `memory_snapshot` SSE event with the full key/value
     * dictionary. Called from the memory tool's `onChange` callback so
     * a UI plugged into the SSE stream stays in sync with workflow
     * memory in real time. Best-effort: never throws.
     */
    private emitMemorySnapshot(): void {
        try {
            this.instrumentation?.emit({
                // Custom type — falls outside the InstrumentationEventType
                // enum on purpose so existing handlers ignore it; SSE
                // viewers (desktop UI) opt in by listening for the
                // string literal.
                type: 'memory_snapshot' as InstrumentationEventType,
                data: { memory: this.workflowMemory.toObject() },
                emitter: this.name,
            });
        } catch {
            /* never break a memory tool call on instrumentation failure */
        }
        // Persist to the durable store on every mutation so iterative
        // workflow memory survives across sessions / restarts. Fire and
        // forget — atomic rename keeps the on-disk file consistent.
        void this.persistMemory();
    }
    public getIterationCount(): number { return this.iterationCount; }
    public getState(name: string): AgentState | undefined { return this.states.get(name); }
    public getError(): string | null { return this._error; }

    /**
     * Get the accumulated interaction history across state transitions.
     * Merges all conversation buckets into a flat user/model array for
     * backward compatibility. This preserves context from earlier states
     * even when history: "clear" wipes the LLM message history.
     */
    public getInteractionHistory(): Array<{ user: string; model: string }> {
        const merged: Array<{ role: 'user' | 'agent'; content: string }> = [];
        for (const entries of this.interactionHistoryMap.values()) {
            merged.push(...entries);
        }
        // Pair consecutive user/agent entries
        const pairs: Array<{ user: string; model: string }> = [];
        let pendingUser: string | null = null;
        for (const entry of merged) {
            if (entry.role === 'user') {
                pendingUser = entry.content;
            } else if (entry.role === 'agent' && pendingUser !== null) {
                pairs.push({ user: pendingUser, model: entry.content });
                pendingUser = null;
            } else if (entry.role === 'agent') {
                pairs.push({ user: '(no user message)', model: entry.content });
            }
        }
        return pairs;
    }

    public clearError(): void {
        this._error = null;
        this.stateParams.delete('__error');
    }

    /**
     * Install a chunk handler so per-state LLM calls run through
     * executeStreaming. Pass null (or omit) to fall back to non-streaming
     * `execute()` calls. Used by WorkflowManager to forward token /
     * reasoning_token events over SSE during a workflow run.
     */
    public setChunkHandler(handler: ((chunk: StreamingChunk) => void) | null): void {
        this.chunkHandler = handler;
    }

    /**
     * Enable or disable descriptive-mode tool wrapping (see field
     * doc). Takes effect on the *next* `registerStateTools` call, so
     * callers typically flip this before `execute()` runs.
     */
    public setDescriptiveMode(enabled: boolean): void {
        this.descriptiveMode = enabled;
    }

    /** See {@link trustedExpressions}. */
    public setTrustedExpressions(enabled: boolean): void {
        this.trustedExpressions = enabled;
    }

    /** How this run evaluates mappings and prompt expressions. */
    private expressionOptions(): ExpressionOptions {
        return { trusted: this.trustedExpressions, memory: this.workflowMemory };
    }

    /**
     * Enable cross-run persistent memory under `key` (a stable id computed
     * by the caller, e.g. WorkflowMemoryStore.computeKey). Pass null to
     * disable (ephemeral per-run memory). Set before `execute()` so the
     * fresh-run branch seeds from the store rather than clearing.
     */
    public setPersistentMemoryKey(key: string | null): void {
        this.persistentMemoryKey = key;
    }

    /**
     * Flush the live workflowMemory to the durable store. No-op when
     * persistent memory is disabled. Best-effort — never throws (a failed
     * write must not sink a run).
     */
    private async persistMemory(): Promise<void> {
        if (!this.persistentMemoryKey) return;
        try {
            await WorkflowMemoryStore.save(this.persistentMemoryKey, this.workflowMemory.toObject());
        } catch {
            /* durability is best-effort */
        }
    }

    /**
     * Return the executor the current state should use. When a state
     * declares a `connectionId`, `ensureActiveExecutor` sets
     * `activeExecutor` to a dedicated executor for that connection and this
     * override returns it; otherwise it falls back to the base executor
     * (the workflow default). Because `registerStateTools`, `invokeLLM`,
     * and the context/interrupt helpers all reach the executor through
     * `getExecutor()`, overriding here is sufficient to redirect a whole
     * state's LLM traffic to a different model with no other call-site
     * changes.
     */
    public override getExecutor(): LLMExecutor {
        return this.activeExecutor ?? super.getExecutor();
    }

    /**
     * Resolve and activate the per-state executor for `state`. No-op that
     * clears `activeExecutor` (→ default executor) when the state has no
     * `connectionId`. The `connectionId` may be a literal id or a
     * `${param}` reference resolved against the live stateParams (e.g.
     * `${mainConnection}`). Executors are cached in `stateExecutors` so a
     * connection is only built once per run. On any resolution failure we
     * fall back to the default executor rather than aborting the run.
     *
     * Cross-state conversation continuity does NOT depend on which
     * executor runs a state: invokeLLM reconstructs context from the
     * agent-level interactionHistoryMap, so swapping executors mid-run is
     * safe. We only mirror the base executor's system prompt onto a fresh
     * state executor for consistency.
     */
    private async ensureActiveExecutor(state: AgentState): Promise<void> {
        if (!state.connectionId) {
            this.activeExecutor = null;
            return;
        }
        const resolvedId = connectionRefId(state.connectionId, this.stateParams);
        if (!resolvedId) {
            // Unresolved template (param not supplied) → default executor.
            this.activeExecutor = null;
            return;
        }
        let executor = this.stateExecutors.get(resolvedId);
        if (!executor) {
            try {
                const { connection: conn } = await resolveStateConnection(resolvedId, this.stateParams);
                if (!conn) {
                    this.activeExecutor = null;
                    return;
                }
                executor = await ConnectionService.createExecutor(conn);
                executor.setAutoPerformTool(true);
                executor.setAutoToolRoundLimit?.(this.autoToolRoundLimit);
                executor.setInstrumentation(this.instrumentation);
                // Attribute this state's events to the ROLE it runs as, so the
                // log can label e.g. the secondary reviewer's edits as
                // "secondary". When the connection is a `${param}` reference
                // (the multi-model pattern), the param name is the role
                // (`${secondaryConnection}` → "secondary"); a literal id means
                // a single-connection workflow, so we keep the agent's own
                // name and those rows stay unchipped.
                try { executor.setName(this.roleLabelForConnection(state.connectionId)); } catch { /* optional */ }
                const baseSystemPrompt = super.getExecutor().getSystemPrompt();
                if (baseSystemPrompt) executor.setSystemPrompt(baseSystemPrompt);
                this.stateExecutors.set(resolvedId, executor);
            } catch {
                // Building a per-state executor must never sink the run;
                // fall back to the workflow default.
                this.activeExecutor = null;
                return;
            }
        }
        this.activeExecutor = executor;
    }

    /**
     * Derive the display "role" a per-state executor should carry in the
     * log. For a `${param}` connection reference the param name IS the role
     * (`${secondaryConnection}` → "secondary", `${tertiaryConnection}` →
     * "tertiary"); `main`/`lead` normalise to "primary" to match the
     * parallel explorers' labels. For a literal connection id (single-
     * connection workflow) we return the agent's own name so those rows
     * read as the workflow itself and stay unchipped.
     */
    private roleLabelForConnection(rawConnectionId: string | undefined): string {
        const m = (rawConnectionId ?? '').match(/^\$\{(\w+)\}$/);
        if (!m) return this.name;
        let role = m[1].replace(/(connection(id)?|conn)$/i, '');
        if (!role) role = m[1];
        role = role.toLowerCase();
        if (role === 'main' || role === 'lead') role = 'primary';
        // An element of a parallel Foreach (`<graph>#<index>`) runs beside its
        // siblings; a bare "primary" would make their events indistinguishable.
        // Keep the element's identity: `<graph>#<index>:primary`.
        return /#\d+$/.test(this.name) ? `${this.name}:${role}` : role;
    }

    public addState(state: AgentState) {
        this.states.set(state.name, state);
    }

    /**
     * Install an async loader that produces the {@link DelegateContext}
     * — the pre-loaded catalogue plus a `spawn` closure that runs a
     * child workflow as a subagent. The loader runs at most once,
     * lazily on first `registerStateTools` tick; subsequent ticks
     * reuse the cached context. Pass `null` to disable delegation
     * after the agent was created.
     */
    public setDelegateBootstrap(fn: (() => Promise<DelegateContext | null>) | null): void {
        this.delegateBootstrap = fn;
        this.delegateContext = null;
        this.delegateBootstrapDone = false;
    }

    /**
     * Set the working directory used by built-in tools (currently
     * `file:structured`) when resolving relative paths. The factory
     * sets this from `CreateAgentOptions.workingDirectory`.
     */
    public setWorkingDirectory(cwd: string, given = true): void {
        this.workingDirectory = cwd;
        this.workingDirectoryGiven = given;
    }

    /**
     * The folders this run may move to with fs_cwd without asking. Taken
     * from the run that started it (a chat's tool call) the first time, so
     * a workflow and its chat share one set; a run started on its own keeps
     * a set of its own.
     */
    private directoryGrants(): DirectoryGrants {
        return this.grants ??= currentDirectoryGrants() ?? new DirectoryGrants([this.workingDirectory]);
    }

    /** See {@link workspaceScope}. The factory sets this from CreateAgentOptions. */
    public setWorkspaceScope(scope: WorkspaceScope | undefined): void {
        this.workspaceScope = scope;
    }

    /**
     * The user's standing rules (`services/rules.ts`) on the executor this
     * turn runs on, once each: a state on its own connection has an executor
     * of its own. One shared with the chat that started the run already
     * carries them, and `appendRules` leaves it as it is.
     */
    private ensureRulesContext(): void {
        try {
            const executor = this.getExecutor();
            if (this.rulesApplied.has(executor)) return;
            this.rulesApplied.add(executor);
            const scope = this.workspaceScope ?? getWorkspaceScope();
            const { prompt, hasRules } = appendRules(executor.getSystemPrompt() ?? '', scope?.projectId);
            if (hasRules) executor.setSystemPrompt(prompt);
            // Every state's agent works somewhere on disk, rules or none.
            const current = executor.getSystemPrompt() ?? '';
            const withStorage = appendStorageGuidance(current);
            if (withStorage !== current) executor.setSystemPrompt(withStorage);
            this.ensureProjectGuidance(executor);
        } catch {
            // A prompt section is not worth failing a run over.
        }
    }

    /**
     * The project's AGENTS.md and CLAUDE.md, as guidelines, after the rules.
     * Chats and persona subagents carry them through their own prompts; a
     * workflow had neither. An executor shared with the chat that started the
     * run already has them.
     */
    private ensureProjectGuidance(executor: LLMExecutor): void {
        if (!this.workingDirectoryGiven) return;
        const current = executor.getSystemPrompt() ?? '';
        if (current.includes(PROJECT_GUIDANCE_MARKER)) return;
        const { text } = renderProjectGuidance(this.workingDirectory);
        if (text) executor.setSystemPrompt(current ? `${current}\n\n${text}` : text);
    }

    /**
     * Give a workflow that carries the knowledge tools the protocol for using
     * them, and tell it which project and task it is in.
     *
     * Without this a state could declare `knowledge:read`, receive every kb_*
     * tool, and never be told they exist or what scope its writes would take —
     * the tools were reachable and unused. Chats and persona subagents get the
     * same section through their own prompt composition. Applied once per
     * executor that has the tools: a state on its own connection has its own.
     */
    private ensureKnowledgeContext(): void {
        try {
            const executor = this.getExecutor();
            if (this.knowledgeApplied.has(executor)) return;
            if (!executor.listTools().some((t) => t.name === 'kb_query')) return;
            const base = executor.getSystemPrompt() ?? '';
            executor.setSystemPrompt(appendKnowledgeContext(base, this.describeScope()).prompt);
            this.knowledgeApplied.add(executor);
        } catch {
            // A prompt section is not worth failing a run over.
        }
    }

    /** This run's project and task, named, for the knowledge-base section. */
    private describeScope(): KnowledgeScopeContext | undefined {
        return describeKnowledgeScope(this.workspaceScope ?? getWorkspaceScope());
    }

    public validateStateConfiguration() {
        if (!this.states.has(this.currentState)) {
            throw new Error(`Initial state '${this.currentState}' not found in state configuration`);
        }
        for (const [stateName, state] of this.states) {
            for (const transition of state.transitions ?? []) {
                if (!this.states.has(transition.target)) {
                    throw new Error(`Transition target '${transition.target}' from state '${stateName}' does not exist`);
                }
            }
            if (state.errorRecoveryTransition && !this.states.has(state.errorRecoveryTransition)) {
                throw new Error(`Error recovery transition '${state.errorRecoveryTransition}' from state '${stateName}' does not exist`);
            }
        }

        // Reachability: every declared state MUST be reachable from
        // `initialState` via some chain of forward transitions
        // (regular `transitions[]` plus `errorRecoveryTransition`,
        // since an error-only path is still a valid way to reach a
        // recovery state). An unreachable state is almost always a
        // typo in a transition target or a leftover from refactoring
        // — silently shipping it produces hard-to-debug stuck runs
        // ("why does the workflow never enter the `summarise`
        // state?") so we fail fast at construction time. End states
        // count as reachable by being targets; they have no outgoing
        // transitions and that's fine.
        const reachable = new Set<string>();
        const queue: string[] = [this.currentState];
        reachable.add(this.currentState);
        while (queue.length > 0) {
            const cur = queue.shift()!;
            const state = this.states.get(cur);
            if (!state) continue;
            const edges: string[] = [];
            for (const t of state.transitions ?? []) edges.push(t.target);
            if (state.errorRecoveryTransition) edges.push(state.errorRecoveryTransition);
            for (const next of edges) {
                if (!reachable.has(next) && this.states.has(next)) {
                    reachable.add(next);
                    queue.push(next);
                }
            }
        }
        const unreachable: string[] = [];
        for (const stateName of this.states.keys()) {
            if (!reachable.has(stateName)) unreachable.push(stateName);
        }
        if (unreachable.length > 0) {
            throw new Error(
                `State graph is not connected: the following state(s) are unreachable from initial state '${this.currentState}': ${unreachable.join(', ')}. ` +
                `Every state must be reachable via some chain of transitions (or error-recovery edges) from the initial state.`,
            );
        }
    }

    public async registerStateTools(stateName?: string) {
         const currentStateObj = this.states.get(stateName ?? this.currentState);
         if (!currentStateObj) return;

         const executor = this.getExecutor();
         executor.clearTools();

         // Resolve the delegate context lazily on the first tick. The
         // bootstrap loads child-workflow metadata via WorkflowService,
         // which the agent itself doesn't import to avoid a package
         // cycle — the factory hands us the closure.
         if (!this.delegateBootstrapDone && this.delegateBootstrap) {
             try {
                 this.delegateContext = await this.delegateBootstrap();
             } catch (err) {
                 // A broken delegates list shouldn't abort the run —
                 // log via instrumentation if available and continue
                 // with no delegate tools registered. The LLM simply
                 // won't see `delegate` and will pick a different path.
                 const msg = err instanceof Error ? err.message : String(err);
                 this.instrumentation?.emit({
                     type: InstrumentationEventType.AgentProgress,
                     data: {
                         event: 'delegate_bootstrap_failed',
                         error: msg,
                     },
                     emitter: this.name,
                 });
                 this.delegateContext = null;
             } finally {
                 this.delegateBootstrapDone = true;
             }
         }

         // Track added tool names to avoid duplicates
         const addedToolNames = new Set<string>();

         // Single entry point: every tool registration goes through here
         // so descriptive-mode wrapping and the stale-state guard apply
         // uniformly (ability tools, memory tools, state-specific tools, and
         // transitions all flow through this path).
         const registerTool = (tool: Tool) => {
             if (addedToolNames.has(tool.name)) return;
             const guarded = this.guardAgainstStaleState(tool, currentStateObj.name);
             const finalTool = this.descriptiveMode ? wrapToolForDescriptive(guarded) : guarded;
             executor.addTool(finalTool);
             addedToolNames.add(tool.name);
         };

         // Add inherent global tools (if not restricted)
         this.inherentTools.forEach(tool => {
             if (!currentStateObj.inherentToolRestriction || currentStateObj.inherentToolRestriction!.includes(tool.name)) {
                 registerTool(tool);
             }
         });

         // Add ability-based tools from MCP servers
         if (currentStateObj.abilities && currentStateObj.abilities.length > 0) {
             const registry = getAbilityRegistry();
             const toolEntries = registry.getToolsForAbilities(currentStateObj.abilities);
             const abilityTools = AbilityRegistry.toTools(toolEntries);
             abilityTools.forEach(registerTool);

             // Workflow-memory tools: gated on the state's abilities
             // (memory:write → memory_set, memory:remove → memory_remove +
             // memory_clear). Reads use the `$memory()` template syntax and
             // need no tool.
             //
             // `onChange` pushes a `memory_snapshot` SSE event on every
             // mutation so the desktop's inspector pane refreshes live —
             // without it the UI would only see the new memory state on
             // the next agent_progress (a state transition).
             const memoryTools = createMemoryTools(
                 this.workflowMemory,
                 currentStateObj.abilities,
                 () => this.emitMemorySnapshot(),
                 // Thread the live stateParams through so memory_set's
                 // optional `substitute: true` path can resolve
                 // `${param}` placeholders against the current snapshot
                 // at write time. The closure reads from `this.stateParams`
                 // on every call so the tool sees the most recent state.
                 () => this.stateParams,
             );
             memoryTools.forEach(registerTool);

             // Delegate tools: registered when the state declares
             // `skill:delegate` AND the workflow declared at least one
             // entry under `delegates`. The catalogue (loaded by the
             // bootstrap above) is folded into the tool description so
             // the LLM sees per-delegate contracts inline.
             const delegateTools = createDelegateTools(
                 this.delegateContext,
                 currentStateObj.abilities,
             );
             delegateTools.forEach(registerTool);

             // file:structured tools: tree-sitter–backed structural
             // navigation (show_structure, list_symbols, find_symbol,
             // referencing_symbols, symbol_contents). Resolves relative
             // paths against the agent's workingDirectory so the LLM
             // can pass project-relative paths like `src/foo.ts`
             // without thinking about cwd.
             const structuredTools = createFileStructuredTools(
                 () => this.workingDirectory,
                 currentStateObj.abilities,
             );
             structuredTools.forEach(registerTool);

             this.noticeUnresolvedAbilities(currentStateObj.abilities, (ability) => registry.getToolsForAbility(ability).length > 0);
         }

         // Add state-specific tools (e.g., operation tool)
         currentStateObj.tools.forEach(registerTool);

         // Determine which transitions are visible and create transition tools
         const visibleTransitions: StateTransition[] = (
           await Promise.all(
             (currentStateObj.transitions ?? []).map(async (t) =>
               currentStateObj.type === "auto"
                 ? false
                 : currentStateObj.type === "semi-auto"
                 ? t.visibleToLLM === true &&
                   (!t.condition || (await t.condition(this.stateParams, this)))
                 : t.visibleToLLM !== false &&
                   (!t.condition || (await t.condition(this.stateParams, this)))
             )
           )
         )
           .map((keep, i) =>
             keep ? (currentStateObj.transitions ?? [])[i] : null
           )
           .filter(x => x !== null);

         const transitionTools = visibleTransitions.map(t => {
            const toolName = transitionToolName(currentStateObj, t);
            // Extract parameter names from parameterMappings so the LLM can pass them
            const toolParams: Array<{name: string; type: string; description: string; required: boolean}> = [];
            if (t.parameterMapping) {
                for (const key of Object.keys(t.parameterMapping)) {
                    toolParams.push({
                        name: key,
                        type: 'string',
                        description: `Value for '${key}' parameter`,
                        required: false,
                    });
                }
            }
            return {
                name: toolName,
                description: t.description ?? `Transition to the ${t.target} state.`,
                parameters: toolParams,
                executor: async (args: Record<string, unknown>) => {
                    const currentStateObj = this.states.get(this.currentState);
                    if (!currentStateObj) throw new Error(`Current state '${this.currentState}' not found`);
                    // The transition this tool was built for, not the first
                    // one with the same target: two named transitions to one
                    // state carry different mappings and handlers.
                    if (!(currentStateObj.transitions ?? []).includes(t)) {
                        throw new Error(`Transition '${toolName}' does not belong to the current state '${this.currentState}'`);
                    }
                    // Store LLM-provided arguments in stateParams before transition
                    for (const [key, value] of Object.entries(args)) {
                        if (value !== undefined && value !== null && value !== '') {
                            this.stateParams.set(key, value);
                        }
                    }
                    // Refuse, rather than enter a state whose prompt would
                    // render `*not available*` for its central input. The
                    // model stays here, where it can still write the key.
                    const refusal = this.memoryRefusalForTransition(t.target, toolName);
                    if (refusal) return refusal;
                    const ret = await this.handleTransition(currentStateObj, t);

                    // If this transition entered a HumanInTheLoop (human-gated)
                    // state, resolve the human interaction inline — before this
                    // tool returns — so the model gets one coherent tool result
                    // describing the human's decision, NOT a stray follow-up
                    // completion fired for the state we just left while the
                    // human is still choosing. The HITL's transitions are not
                    // LLM-visible, so the follow-up completion the executor runs
                    // after this tool has nothing to call and just acknowledges
                    // the result.
                    const landed = this.states.get(this.currentState);
                    if (landed?.humanGated) {
                        this.resolvingHumanGatedInline = true;
                        try {
                            // requestInput BLOCKS here until the human answers,
                            // then records the chosen transition in `nextState`.
                            // History-clear and the user-echo message are
                            // suppressed during this pass (they would corrupt
                            // the in-flight tool turn) and run for real when the
                            // main loop re-enters the state post-turn.
                            await this.executeActions(landed.entryActions);
                        } finally {
                            this.resolvingHumanGatedInline = false;
                        }
                        const chosen = this.stateParams.get('nextState');
                        if (chosen !== undefined && chosen !== null && chosen !== '') {
                            // Human answered: mark the gate satisfied so the
                            // main loop's re-entry doesn't prompt again, and
                            // report the resolved outcome as this tool's result.
                            this.inlineResolvedHitlState = this.currentState;
                            const chosenTransition = (landed.transitions ?? []).find(tr => tr.target === chosen);
                            const via = chosenTransition?.name ? ` (via '${chosenTransition.name}')` : '';
                            return {
                                content: `Entered human-in-the-loop state '${this.currentState}' and received the human's input. ` +
                                    `The workflow will now proceed to '${chosen}'${via}.`,
                                endsTurn: true,
                            };
                        }
                        // No selection recorded (the input request failed and
                        // was swallowed into the error channel). Leave the gate
                        // unmarked so the main loop re-runs it — retrying, or
                        // surfacing the human-gated abort guard.
                    }
                    // The state has changed, so this turn is over: the new
                    // state owns the next prompt, the history mode and the
                    // tool set. Without this the executor would ask the model
                    // for a follow-up, and an eager model would carry on with
                    // later states' work inside this state's turn.
                    return { content: ret === undefined ? `Transitioned to ${t.target}` : ret, endsTurn: true };
                }
            };
        });

         // Add transition tools (avoid duplicates)
         transitionTools.forEach(registerTool);
     }

    /**
     * Say once per run which of a state's abilities gave it no tool: one that
     * a plugin or an MCP server in `~/.synagent/mcp.json` must provide and
     * nothing here does (`internet:browse` with no browser server, say). The
     * state still runs, without those tools.
     */
    private noticeUnresolvedAbilities(abilities: string[], resolves: (ability: string) => boolean): void {
        const missing = abilities.filter((ability) =>
            !BUILT_IN_ABILITIES.has(ability) && !this.unresolvedAbilities.has(ability) && !resolves(ability));
        if (missing.length === 0) return;
        for (const ability of missing) this.unresolvedAbilities.add(ability);
        this.instrumentation?.emit({
            type: InstrumentationEventType.ExecutorNotice,
            data: {
                kind: 'ability_unresolved',
                message: `No tool provides ${missing.map((a) => `'${a}'`).join(', ')} (state '${this.currentState}'). ` +
                    'Configure a plugin or MCP server that declares it, or the state runs without it.',
            },
            emitter: this.name,
        });
    }

    /**
     * Wrap a tool registered for `stateName` so that, once a transition has
     * fired, it answers instead of running. The executor answers a whole tool
     * batch before the turn ends, so the calls after a transition in that batch
     * would otherwise run, in the state the workflow just left, or not at all.
     */
    private guardAgainstStaleState(tool: Tool, stateName: string): Tool {
        const epoch = this.transitionEpoch;
        return {
            ...tool,
            executor: async (args: Record<string, unknown>) => {
                if (this.transitionEpoch !== epoch) {
                    return `Not run: the workflow left state '${stateName}' for '${this.currentState}' earlier in this ` +
                        `batch of tool calls. Call '${tool.name}' again in the new state if it is still needed there.`;
                }
                return tool.executor(args);
            },
        };
    }

    private readonly skills = new SkillContext();

    public async execute(input: Record<string, any> = {}): Promise<Response> {
         let error: Error | null = null;
         let resultContent: string;
         let finalState: string;
         let iterations: number;

         try {
            await this.registerStateTools();
             // Loop-scoped detector state is reset on EVERY run (fresh or
             // resumed): it's per-attempt bookkeeping, never part of the
             // durable checkpoint.
             this.responseHistory = [];
             this.stuckRecoveries = 0; // Reset stuck-recovery budget
             this.recoveryNudge = null; // No pending corrective nudge
             this.lastThinking = '';
             this.lastLLMInvocationState = null; // Reset for new execution
             this.consecutiveErrors = 0; // Reset for new execution

             if (this.resuming) {
                 // Resumed run: `fromJSON` already restored currentState,
                 // stateParams, workflowMemory, iterationCount, previousState
                 // and interactionHistoryMap from the checkpoint. Preserve
                 // them — clearing here is exactly what used to throw away
                 // the accumulated work on resume. We DO drop the stale
                 // abort error so it doesn't leak into the resumed run's
                 // errorSummary, and we give the attempt a fresh iteration
                 // budget (the checkpoint is a clean state boundary, and a
                 // resume after a transient infra failure should be able to
                 // actually finish). Input params only fill gaps the
                 // snapshot doesn't already carry, so a value the prior run
                 // mutated is never clobbered back to its initial.
                 this.iterationCount = 0;
                 this._error = null;
                 this.resuming = false; // one-shot
                 Object.entries(input).forEach(([key, value]) => {
                     if (!this.stateParams.has(key)) this.stateParams.set(key, value);
                 });
             } else {
                 this.iterationCount = 0;
                 this.interactionHistoryMap = new Map(); // Reset interaction history for new execution
                 // Workflow memory: for iterative workflows with a persistent
                 // key, SEED from the durable store (carrying findings across
                 // runs) instead of clearing. A SHARED store (parallel-Foreach
                 // child pointed at its parent's memory) is never cleared —
                 // it belongs to the parent run and siblings write to it
                 // concurrently. Otherwise reset for the new run.
                 if (this.persistentMemoryKey) {
                     try {
                         this.workflowMemory.loadObject(await WorkflowMemoryStore.load(this.persistentMemoryKey));
                     } catch {
                         this.workflowMemory.clear();
                     }
                 } else if (!this.usesSharedMemory) {
                     this.workflowMemory.clear();
                 }
                 Object.entries(input).forEach(([key, value]) => this.stateParams.set(key, value));
             }

             // Emit AgentStart event
             this.instrumentation?.emit({
                 type: InstrumentationEventType.AgentStart,
                 data: { type: 'StateMachine', initialState: this.currentState },
                 emitter: this.name,
             });

             while (this.iterationCount < this.maxIterations) {
                   if (this.interrupted) {
                       // User-triggered cancel landed between iterations
                       // (or while we were waiting on a tool). Exit the
                       // loop immediately — runWorkflowAsync recognises
                       // this error class and marks the execution
                       // 'interrupted' instead of 'error'.
                       throw new WorkflowInterruptedError(this.interruptReason ?? undefined);
                   }
                   if (this._error && this.abortOnError) {
                       throw this._error; // we probably got abort()'ed
                   }
                   this.iterationCount++;
                   // Expose the state-machine's internal loop counter under
                   // `__iterationCount` (matching the other `__` prefixed
                   // internals like `__error`, `__decisionValue`,
                   // `__operationComplete`). This frees up plain
                   // `iterationCount` so workflows can use it as a
                   // user-controlled parameter without being clobbered
                   // every loop.
                   this.stateParams.set('__iterationCount', this.iterationCount);

                   let currentStateObj = this.states.get(this.currentState);
                 if (!currentStateObj) throw new Error(`State '${this.currentState}' not found.`);

                 // Select the executor for this state (per-state connection
                 // override, or the workflow default). Done before entry
                 // actions and tool registration so history actions, tool
                 // registration and the LLM call all target the same model.
                 await this.ensureActiveExecutor(currentStateObj);

                 // Execute entry actions only when a transition just
                 // happened (handleTransition sets pendingEntryActions
                 // = true on every code path that mutates currentState).
                 // We deliberately do NOT compare state names: a
                 // legitimate self-loop transition (e.g. a Foreach
                 // gateway re-entered by its worker subgraph via a
                 // `next` edge) leaves the name unchanged yet must
                 // re-run entry actions to advance the iterator.
                 if (this.pendingEntryActions) {
                     // Judge this state's entry actions by their own outcome:
                     // the error that sent the run here (an error transition)
                     // must not fail the state that is meant to handle it.
                     const priorError = this._error;
                     this._error = null;
                     await this.executeActions(currentStateObj.entryActions);
                     this.pendingEntryActions = false;
                     const entryError = this._error;
                     this._error = entryError ?? priorError;
                     if (entryError && !currentStateObj.humanGated) {
                         this.stateParams.set('__error', this._error);
                         if (currentStateObj.errorRecoveryTransition) {
                             await this.handleTransition(currentStateObj, {
                                 target: currentStateObj.errorRecoveryTransition,
                                 errorTransition: true,
                             });
                             continue;
                         }
                         throw new Error(`State '${currentStateObj.name}' entry action failed: ${this._error}`);
                     }
                 }

                 // An entry action may have awaited long-lived work — most
                 // notably a ParallelSubagents state running child agents on
                 // their own executors. A cancel that landed during that work
                 // sets `interrupted` but is only re-checked at the TOP of the
                 // next iteration; an 'auto' state would transition away first,
                 // stepping past the interrupt. Re-check here so the cancel
                 // takes effect immediately instead of after one more state.
                 if (this.interrupted) {
                     throw new WorkflowInterruptedError(this.interruptReason ?? undefined);
                 }

                 // Handle auto states
                 if (currentStateObj.type === 'auto') {
                     const transitionMade = await this.processTransitions(currentStateObj);
                     if (transitionMade) continue; // Process the new state on the next iteration
                     if (this.isTerminalState(this.currentState)) break;
                     // An auto state that cannot move is a dead end, not a
                     // finished run: it has no output and the caller would
                     // read it as a success.
                     const decided = this.stateParams.get('__decisionValue');
                     const message = `State '${currentStateObj.name}' (auto) has no transition whose condition holds` +
                         (decided === undefined ? '.' : ` (decision value: ${JSON.stringify(decided)}).`);
                     if (currentStateObj.errorRecoveryTransition) {
                         this._error = message;
                         this.stateParams.set('__error', message);
                         await this.handleTransition(currentStateObj, {
                             target: currentStateObj.errorRecoveryTransition,
                             errorTransition: true,
                         });
                         continue;
                     }
                     throw new Error(message);
                 }
                 await this.registerStateTools(); // Need to possibly hide some transitions based on conditions

                 // Handle llm and semi-auto states
                 await this.invokeLLM(currentStateObj);
                 await this.processTransitions(currentStateObj);
                 if (this.isTerminalState(this.currentState)) {
                     await this.enterTerminalState();
                     break;
                 }
             }
             if (this.isTerminalState(this.currentState)) {
                 await this.enterTerminalState();
             } else if (this.iterationCount >= this.maxIterations) {
                 throw new Error(
                     `Workflow exceeded maxIterations (${this.maxIterations}) in state '${this.currentState}'.`,
                 );
             }

             finalState = this.currentState;
             iterations = this.iterationCount;
         } catch (e) {
             error = e as Error;
             // Store error in stateParams for inclusion in output
             if (error) {
                 this.stateParams.set('__error', error.message);
             }
             finalState = this.currentState;
             iterations = this.iterationCount;
             throw error; // Re-throw after capturing state
         } finally {
             await this.skills.dispose().catch(() => {});
             // Generate error summary if any errors occurred
             if (this._error) {
                 const errorSummary = `Errors occurred during execution:\n${this._error}`;
                 this.stateParams.set('errorSummary', errorSummary);
                 // Also append to any existing summaryText if present
                 const existingSummary = this.stateParams.get('summaryText');
                 if (existingSummary) {
                     this.stateParams.set('summaryText', `${existingSummary}\n\n---\n${errorSummary}`);
                 }
             }

             resultContent = JSON.stringify(Object.fromEntries(this.stateParams));

             // Emit AgentResponse event (always, even on error)
             this.instrumentation?.emit({
                 type: InstrumentationEventType.AgentResponse,
                 data: { finalState: finalState!, iterations: iterations!, output: resultContent },
                 emitter: this.name,
             });
         }

         return { content: resultContent };
     }
    
    /**
     * Run the entry actions of the terminal state the run stopped in, if a
     * transition into it has not had them run yet. An End state collects its
     * `outputParams` into `__output` and renders `__successMessage` there; a
     * model turn that ends in a transition into it breaks out of the loop
     * before the next iteration would run them.
     */
    private async enterTerminalState(): Promise<void> {
        if (!this.pendingEntryActions) return;
        const state = this.states.get(this.currentState);
        if (!state) return;
        await this.ensureActiveExecutor(state);
        await this.executeActions(state.entryActions);
        this.pendingEntryActions = false;
    }

    /**
     * Detect whether an error message indicates a context window overflow.
     */
    private isContextOverflowError(errorMessage: string): boolean {
        const lowerMessage = errorMessage.toLowerCase();
        // Plain-substring fast path for the well-known OpenAI / API
        // error codes. These appear verbatim in the wrapped error and
        // give the cheapest possible check before falling through to
        // the more permissive regex below.
        const substrings = [
            'context_length_exceeded',
            'exceed_context_size',
            'reduce the length of the messages',
        ];
        if (substrings.some((p) => lowerMessage.includes(p))) return true;

        // Regex-form patterns for messages where the provider hand-rolled
        // the prose:
        //   - "exceeds the available context size (N tokens)" — llama.cpp / Syndatis
        //   - "exceeds available context (N)"                  — older format
        //   - "exceeds maximum context length (N)"             — OpenAI
        //   - "model's maximum context length is N"            — OpenAI variant
        //   - "context window of N tokens exceeded"            — Anthropic variant
        // The intermediate words ("the", "available", "maximum", "size",
        // "length", "window") all become optional via `(?: ...)?` groups
        // so a future provider tweak doesn't silently slip past.
        const patterns: RegExp[] = [
            /exceeds?\s+(?:the\s+)?(?:available\s+|maximum\s+)?context(?:\s+size|\s+length|\s+window)?/i,
            /context(?:\s+size|\s+length|\s+window)\s+(?:of\s+\d+\s+tokens\s+)?(?:is\s+)?exceeded/i,
            /model'?s?\s+maximum\s+context\s+length/i,
        ];
        return patterns.some((re) => re.test(lowerMessage));
    }

    /**
     * Try to parse the available context size from a context overflow error message.
     * Returns the available context token count, or null if not parseable.
     */
    private parseAvailableContextFromError(errorMessage: string): number | null {
        // Most-permissive form first: `exceeds [the] [available] context
        // [size|length] (N [tokens])`. Matches every variant we've seen
        // from OpenAI ("exceeds maximum context length"),
        // llama.cpp-server ("exceeds the available context size (130048 tokens)"),
        // and lmstudio. The `\s*` between every word makes the
        // intermediate "the"/"size" tokens optional without needing
        // multiple regexes.
        const match1 = errorMessage.match(
            /exceeds\s+(?:the\s+)?(?:available\s+)?context(?:\s+size|\s+length)?\s*\(\s*(\d+)/i,
        );
        if (match1) return parseInt(match1[1], 10);

        // Pattern: "maximum context length is N tokens"
        const match2 = errorMessage.match(/maximum\s*context\s*length\s*is\s*(\d+)/i);
        if (match2) return parseInt(match2[1], 10);

        // Provider-specific: llama.cpp returns a structured payload
        // with `n_ctx` alongside the message — surface it if the SDK
        // serialised it into the message string.
        const match3 = errorMessage.match(/n_ctx['"\s:=]+(\d+)/i);
        if (match3) return parseInt(match3[1], 10);

        return null;
    }

    /**
     * Attempt to recover from a context overflow error by condensing the executor's
     * message history. Returns true if condensation was applied and a retry is feasible.
     */
    /**
     * Threshold at which `maybeCompactBeforeSend` triggers compaction.
     * 0.75 means "compact when this turn would push token usage past
     * 75% of the configured context window". Picked to leave a comfort
     * margin for the model's own reply (typically up to
     * `max_completion_tokens`, default 4096) plus a few tool round-trips
     * before the *next* compaction check fires.
     */
    private readonly COMPACT_TRIGGER_RATIO = 0.75;

    /**
     * Target utilisation after a preemptive compaction. 0.5 means
     * "trim down to ~half the window" so there's runway for the LLM's
     * reply plus a handful of follow-up tool turns before the next
     * trigger fires. Without an explicit target the underlying
     * `condenseContextIfNeeded` only fires past 100% and our 75%
     * preflight ends up as a no-op.
     */
    private readonly COMPACT_TARGET_RATIO = 0.5;

    /**
     * Run `condenseContextIfNeeded` proactively when the projected
     * token cost of the next dispatch crosses {@link COMPACT_TRIGGER_RATIO}
     * of the executor's configured budget. Silent no-op when:
     *
     *  - `maxContextSize` is unset (e.g. cloud provider with no
     *    user-declared window and an unrecognised model) — there is no
     *    budget to compare against, so we leave the legacy error-driven
     *    path to do the right thing if we ever overflow.
     *  - the executor doesn't expose `checkContextLimit` /
     *    `condenseContextIfNeeded` (defensive — the LLMExecutor
     *    interface guarantees both, but extensions might lie).
     *
     * Never throws: a failure here must not break the LLM call. The
     * worst case is we fall back to the reactive path inside the
     * existing `catch (error)` block.
     */
    private async maybeCompactBeforeSend(prompt: string): Promise<void> {
        try {
            const executor = this.getExecutor();
            if (typeof executor.checkContextLimit !== 'function') return;
            if (typeof executor.condenseContextIfNeeded !== 'function') return;
            const budget = executor.getMaxContextSize?.();
            if (!budget || budget <= 0) return;

            const check = await executor.checkContextLimit(prompt);
            if (!check.maxContextSize || check.maxContextSize <= 0) return;
            const ratio = check.estimatedTokens / check.maxContextSize;
            if (ratio < this.COMPACT_TRIGGER_RATIO) return;

            // Force the underlying executor to plan against a smaller
            // virtual budget so condensation actually fires at our
            // trigger ratio (without an override it only acts past
            // 100% of the real window). Target = half the budget by
            // default — see COMPACT_TARGET_RATIO.
            const targetTokenLimit = Math.max(
                1024,
                Math.floor(check.maxContextSize * this.COMPACT_TARGET_RATIO),
            );
            const result = await executor.condenseContextIfNeeded(prompt, { targetTokenLimit });
            if (result.condensingApplied) {
                this.instrumentation?.emit({
                    type: InstrumentationEventType.AgentProgress,
                    data: {
                        event: 'context_condensed_preemptive',
                        ratio,
                        originalTokens: result.originalTokens,
                        condensedTokens: result.condensedTokens,
                        strategy: result.strategy,
                        preservedMessageCount: result.preservedMessageCount,
                        condensedMessageCount: result.condensedMessageCount,
                    },
                    emitter: this.name,
                });
            }
        } catch (err) {
            // Defensive: never break the LLM call because the preflight
            // compaction errored. Surface as a debug-level progress
            // event so it's visible in the desktop log without
            // promoting it to a workflow error.
            this.instrumentation?.emit({
                type: InstrumentationEventType.AgentProgress,
                data: {
                    event: 'context_compact_preflight_failed',
                    error: err instanceof Error ? err.message : String(err),
                },
                emitter: this.name,
            });
        }
    }

    /**
     * Scan the tail of the message list (most recent first) for a
     * `tool` message whose content is large enough to be the
     * dominant contributor to a context overflow, and rewrite its
     * `content` field via `LongOutputStore.captureIfTooLong`. The
     * full content is persisted to `~/.synagent/logs/<id>.log` and
     * the inline payload becomes a head + marker + tail extract
     * naming the file.
     *
     * Without this, a single 60K-token `fs_read` or `shell_exec`
     * result keeps overshooting the budget even after
     * `condenseContextIfNeeded` runs — the dropped messages are
     * older ones, but the offending response is right at the tail
     * (where smart-truncate / summarize strategies want to keep
     * verbatim context). Mutates `messages` in place; never throws.
     */
    private async shrinkFatTailToolResponse(messages: any[]): Promise<boolean> {
        // Scan the last ~8 messages (enough to cover the previous turn's
        // assistant + several tool calls when a state issues multiple in
        // parallel). Anything over 6 KB of inline content is shrunk to
        // ~4 KB so a tail full of fat tool replies can't dominate the
        // request. Multiple replies get shrunk in one pass — previously
        // we bailed after the first hit, which left a 138K → 132K
        // recovery that still exceeded the wire ceiling.
        const SCAN_DEPTH = 8;
        const FAT_CHARS = 6_000;
        const SHRINK_TARGET = 4_000;
        let shrunkAny = false;
        try {
            const { captureIfTooLong } = await import('../services/LongOutputStore.js');
            const start = Math.max(0, messages.length - SCAN_DEPTH);
            for (let i = messages.length - 1; i >= start; i--) {
                const msg: any = messages[i];
                if (!msg || msg.role !== 'tool') continue;
                if (typeof msg.content !== 'string' || msg.content.length < FAT_CHARS) continue;
                const captured = await captureIfTooLong(msg.content, {
                    maxChars: SHRINK_TARGET,
                    label: `recovery-${msg.tool_call_id ?? 'tool'}`,
                });
                if (captured.truncated) {
                    msg.content = captured.text;
                    shrunkAny = true;
                    this.instrumentation?.emit({
                        type: InstrumentationEventType.AgentProgress,
                        data: {
                            event: 'tool_response_persisted_for_recovery',
                            originalLength: captured.originalLength,
                            truncatedLength: captured.text.length,
                            persistedTo: captured.fullPath,
                            messageIndex: i,
                        },
                        emitter: this.name,
                    });
                }
            }
        } catch (err) {
            console.warn(
                '[StateMachineAgent] shrinkFatTailToolResponse failed:',
                err instanceof Error ? err.message : err,
            );
        }
        return shrunkAny;
    }

    private async attemptContextCondensation(prompt: string, errorMessage: string): Promise<boolean> {
        const executor = this.getExecutor();

        // The provider's error message is the most authoritative source
        // for the *real* wire-side ceiling — it's the value the server
        // actually compared against, in the server's own tokeniser.
        // Always trust it when present; only fall back to the executor's
        // configured size when the regex couldn't recover anything.
        const reportedCeiling = this.parseAvailableContextFromError(errorMessage);
        const effectiveCeiling =
            reportedCeiling ??
            executor.getMaxContextSize() ??
            null;
        if (reportedCeiling && !executor.getMaxContextSize()) {
            executor.setMaxContextSize(reportedCeiling);
        }

        // Remove the failed prompt that was already saved to messages by the executor.
        // The executor saves the prompt to messages BEFORE the API call, so a failed
        // call leaves a dead prompt at the end of the message history.
        const messages = executor.getMessages();
        if (messages.length > 0) {
            const lastMsg = messages[messages.length - 1];
            if (lastMsg.role === 'user') {
                messages.pop();
            }
        }

        // If the tail of the conversation has fat tool responses,
        // they're almost certainly what pushes us past the ceiling.
        // Replace each oversized tool message's `content` with a small
        // head + tail + marker extract pointing at a persisted log
        // file. condense strategies all preserve the recent tail
        // verbatim, so without this step a single 45 KB tool reply
        // stays in the wire payload no matter how much we trim the
        // middle.
        const shrankTail = await this.shrinkFatTailToolResponse(messages);

        // Primary recovery: collapse the entire `messages` array into
        // a single `user`-role message that renders the prior
        // conversation as plain text. The executor's real system
        // prompt (held outside `messages`) stays at the start of the
        // next dispatch — so the wire shape becomes
        // `[system, user (compacted history), user (continuation)]`,
        // which every provider template accepts.
        //
        // We pick this over the planner-based strategies because:
        //   - It's deterministic. Planner strategies sometimes
        //     synthesised a `role: 'system'` message mid-list, which
        //     llama.cpp-server's Jinja template rejected with
        //     "System message must be at the beginning."
        //   - It's *strictly* smaller. condenseContextIfNeeded
        //     preserves recent tool exchanges verbatim — exactly the
        //     fat tail responses that pushed us over the budget.
        //   - It's one round-trip. The previous flow tried condense
        //     → maybe-fallback-truncate → maybe-shrink-tool; each
        //     branch could under-shrink and produce another overflow
        //     on the retry.
        if (effectiveCeiling && effectiveCeiling > 0 && messages.length > 0) {
            const before = messages.length;
            const result = await executor.collapseHistoryToSingleUserMessage(
                `Compacted on overflow recovery (real ceiling ≈ ${effectiveCeiling} tokens)`,
            );
            this.instrumentation?.emit({
                type: InstrumentationEventType.AgentProgress,
                data: {
                    event: 'context_condensed',
                    strategy: 'collapse-to-user',
                    originalMessages: before,
                    collapsedMessages: result.collapsedCount,
                    originalChars: result.originalChars,
                    collapsedChars: result.collapsedChars,
                    reportedCeiling,
                },
                emitter: this.name,
            });
            return true;
        }

        // No real ceiling known and no messages to collapse — surface
        // that the tail shrink happened (still progress) or admit
        // defeat.
        if (shrankTail) {
            this.instrumentation?.emit({
                type: InstrumentationEventType.AgentProgress,
                data: { event: 'context_tail_shrunk', reportedCeiling },
                emitter: this.name,
            });
            return true;
        }

        return false;
    }

  private async invokeLLM(currentStateObj: AgentState): Promise<void> {
          const isReInvocation = (this.lastLLMInvocationState === currentStateObj.name);
          this.lastLLMInvocationState = currentStateObj.name;
          if (!isReInvocation) {
              // The automatic tool-round ceiling is per state visit: entering
              // a state starts the count over, so a long workflow is not
              // starved by its early states while a state that will not stop
              // is still cut off.
              this.getExecutor().setAutoToolRoundLimit?.(this.autoToolRoundLimit);
          }

          let prompt: string;
          if (this.recoveryNudge) {
              // The stuck detector fired last turn and chose recovery over
              // abort. Replace the generic continuation text with the
              // tailored corrective nudge (it already tells the model what
              // went wrong and how to proceed). Consume it once.
              prompt = this.recoveryNudge;
              this.recoveryNudge = null;
          } else if (isReInvocation) {
              // On re-invocation in the same state, send a continuation prompt
              // instead of repeating the full state prompt as a new user message.
              // The conversation history already contains the original prompt,
              // all tool calls/results, and the LLM's previous responses.
              //
              // NAME the exit tools explicitly: weak models routinely "answer"
              // with the transition name as plain text (e.g. a bare
              // "**continue**"), which advances nothing, and a generic "call a
              // transition tool" does not break that loop; an explicit tool
              // list plus "text does nothing" does.
              const transitionToolNames = this.exitToolNames(currentStateObj).map(name => `'${name}'`);
              const transitionHint = transitionToolNames.length > 0
                  ? ` The ONLY way to advance the workflow is to CALL one of these transition TOOLS: ` +
                    `${transitionToolNames.join(', ')}. Writing a transition name as plain text does NOTHING — ` +
                    `it must be an actual tool call.`
                  : '';
              prompt = `Continue in the '${currentStateObj.name}' state. Your previous response ` +
                  `did not trigger a state transition. Review what you have already accomplished ` +
                  `in the conversation above, then either use tools to continue your work or call ` +
                  `a transition tool to proceed.${transitionHint} Do not repeat actions you have already completed.`;
          } else {
              prompt = await this.getPromptForState(currentStateObj);
          }

          await this.skills.prepare(prompt, { visibleTo: this.workspaceScope ?? getWorkspaceScope(), workingDirectory: this.workingDirectory,
            // The fallback directory is the server's own checkout, not the run's.
            ...(this.workingDirectoryGiven ? {} : { repoSkills: false as const }),
            notice: (message) => this.instrumentation?.emit({ type: InstrumentationEventType.ExecutorNotice,
              data: { kind: 'skill_applied', message }, emitter: this.name }),
          });

          // Inject interaction history from previous states so the LLM has
          // context about earlier user requests even when history: "clear"
          // wiped the message history between states.
          const interactionHistoryText = this.formatInteractionHistory();
          if (interactionHistoryText) {
              prompt = `${interactionHistoryText}\n\n---\n\n${prompt}`;
          }

          this.ensureRulesContext();
          this.ensureKnowledgeContext();
          const executor = this.getExecutor();
          executor.setSystemPrompt(appendKnowledgeContext(executor.getSystemPrompt() ?? '', this.describeScope(),
            { protocol: false, skills: this.skills.section }).prompt);

          // Proactive context compaction: if the projected token count
          // for {existing history + this prompt} crosses 75% of the
          // executor's configured budget, condense *before* dispatch
          // rather than waiting for the provider to 5xx with a truncated
          // payload (e.g. llama.cpp-server's "key 'arguments' not
          // found" when a streamed tool_call gets cut mid-args). No-op
          // when `maxContextSize` is unset — `checkContextLimit` then
          // returns infinity and the ratio stays well below the
          // threshold. See `ConnectionService.createExecutor` for where
          // the connection's `contextWindow` is plumbed in.
          await this.maybeCompactBeforeSend(prompt);

          let outcomeContent: string = '';
          let hadToolCalls = false;
          /**
           * Set when this turn ended as a recovered overflow (not a
           * real LLM response). The `finally` block consults this and
           * skips both the responseHistory push and the stuck-detector
           * pass — successive recoveries would otherwise look like
           * three identical empty responses and trip the loop guard.
           */
          let wasRecovery = false;
         try {
             // Bail out before dispatching the LLM call if an interrupt
             // arrived while we were preparing the prompt — saves a
             // pointless API round-trip that's about to be aborted.
             if (this.interrupted) {
                 throw new WorkflowInterruptedError(this.interruptReason ?? undefined);
             }
             // Publish the agent's working directory for the duration of
             // this LLM turn so every tool the executor runs (file:read /
             // file:search / shell:exec, and any nested delegate subagent
             // that sets its own) resolves relative paths against the
             // workflow's target directory instead of the server's cwd.
             const result = await runWithSkillContext(this.skills, () => runWithWorkspaceScope(this.workspaceScope, () =>
                 runWithWorkingDirectory(this.workingDirectory, () =>
                     this.chunkHandler
                         ? this.getExecutor().executeStreaming(prompt, this.chunkHandler)
                         : this.getExecutor().execute(prompt),
                 // fs_cwd moves the run, not just this turn. Grants come from the
                 // enclosing run (the chat that started this workflow), else the run's own.
                 { grants: this.directoryGrants(), home: this.homeDirectory ??= this.workingDirectory, onChange: (dir) => this.setWorkingDirectory(dir) }),
             ));
             // The executor's AbortController rejects with an
             // "Execution aborted" / "Execution interrupted" message
             // when interrupt() is called mid-call. That lands in our
             // catch block below; the post-call check here covers the
             // race where interrupt() landed *just* after the call
             // resolved but before we read the result.
             if (this.interrupted) {
                 throw new WorkflowInterruptedError(this.interruptReason ?? undefined);
             }
             if (result.autoToolRoundLimitReached) {
                 throw new AutoToolRoundLimitError(currentStateObj.name, result.content);
             }
             // The executor's watchdog ended the turn because its calls kept
             // repeating. Re-prompting the state starts a fresh budget and sends
             // it straight back into the same loop, so it gets one corrective
             // turn here, and a second stop in the same state ends the run.
             if (result.loopGuardStopped) {
                 const tool = result.loopGuardStopped;
                 if (this.loopStopNudgedIn === currentStateObj.name) {
                     throw new Error(
                         `State '${currentStateObj.name}' is going round in circles: \`${tool}\` kept returning ` +
                         `the same result after the loop guard ended its turn (${result.loopGuardReason ?? 'no_progress'}).`,
                     );
                 }
                 this.loopStopNudgedIn = currentStateObj.name;
                 this.recoveryNudge =
                     `Your last turn was stopped: your tool calls kept repeating \`${tool}\` calls that had already ` +
                     'been made, with the same results, so nothing new was coming in. Do not repeat them. Call a ' +
                     'transition tool now with what you have, or report what you could not do.';
             }
             outcomeContent = result.content || '';
             hadToolCalls = !!(result.tool_calls && result.tool_calls.length > 0);
             // Retain the reasoning channel so the stuck-recovery nudge can
             // diagnose the common failure where the model writes a tool
             // call as <tool_call>/<function=…> text in `thinking` instead
             // of issuing it through the tool interface (content is then '').
             this.lastThinking = result.thinking || '';
             this.processLLMResult(result);
             // Surface this turn's textual content as an attributed chat
             // message so iterative-workflow chat views can render what each
             // model said (with its role), instead of only tool-call / state
             // rows. `source` is the active executor's display name — the
             // per-connection role label ("primary"/"secondary"/…) for
             // multi-model workflows, or the agent name otherwise. Skip
             // empty-content turns (pure tool-call turns) so we don't emit
             // blank bubbles. Streamed `token` events (if the executor
             // streams) build the bubble live; this event finalises it and
             // guarantees content even for non-streaming executors.
             if (outcomeContent && outcomeContent.trim().length > 0) {
                 let source = this.name;
                 try { source = this.getExecutor().getName() || this.name; } catch { /* keep default */ }
                 this.instrumentation?.emit({
                     type: InstrumentationEventType.AgentMessage,
                     data: { content: outcomeContent, thinking: this.lastThinking || undefined, source, state: currentStateObj.name },
                     emitter: source,
                 });
             }
             this.consecutiveErrors = 0; // Reset on success
             // Clear the sticky error too: `_error` is set `if (!this._error)`
             // and otherwise only cleared at init/resume, so a transient that
             // the state RECOVERED from (e.g. a dropped connection re-prompted
             // and answered) would linger in `_error` → `__error` and trip the
             // NEXT state's errorTransition (a Decision's end_aborted fires on
             // a set `__error`). A turn that completed without error means the
             // prior error is resolved — drop it so it can't leak downstream.
             this._error = null;
         } catch (error) {
             // Honour the interrupt flag *first*, before any
             // retry / condensation logic. The executor's abort path
             // throws "Execution aborted" / "Execution interrupted by
             // user" via its AbortController — if our interrupted
             // flag is set, that's exactly what we expect and we want
             // to escape the loop, not retry. Without this short
             // circuit, isContextOverflowError() would return false,
             // we'd hit MAX_CONSECUTIVE_ERRORS only after 3 failed
             // re-runs of the same dead LLM call, and the user would
             // perceive the interrupt as "did nothing".
             if (this.interrupted || error instanceof WorkflowInterruptedError) {
                 throw error instanceof WorkflowInterruptedError
                     ? error
                     : new WorkflowInterruptedError(this.interruptReason ?? undefined);
             }
             if (error instanceof AutoToolRoundLimitError) {
                 throw error;
             }
             const errorMessage = error instanceof Error ? error.message : String(error);
             // Say so, always. This path used to absorb the failure into an
             // `[ERROR]` response entry and nothing else, so a state whose
             // prompt could not even be built left no trace anywhere.
             console.warn(`[${this.name}] Turn failed in state '${currentStateObj.name}': ${errorMessage}`);
             this.instrumentation?.emit({
                 type: InstrumentationEventType.PromptExecutionError,
                 data: { error: errorMessage, state: currentStateObj.name, agentName: this.name },
                 emitter: this.name,
             });

             // A connection / network failure that survived the executor's
             // own internal retries is transient infrastructure, not a
             // workflow fault. Exit the loop immediately with a dedicated
             // error so the run is PAUSED into a resumable state — don't
             // swallow it as "[ERROR]", don't burn the consecutive-error
             // budget re-running the same call against a dead socket (which
             // would end as a hard 'error'), and don't try context
             // condensation. Resume continues from the saved snapshot once
             // the link is back.
             if (error instanceof WorkflowConnectionError || isConnectionFailureMessage(errorMessage)) {
                 throw error instanceof WorkflowConnectionError ? error : new WorkflowConnectionError(errorMessage);
             }

             this.consecutiveErrors++;

             // Handle context overflow: attempt to condense and allow retry
             if (this.isContextOverflowError(errorMessage)) {
                 const condensed = await this.attemptContextCondensation(prompt, errorMessage);
                 // The attempt dropped the prompt that failed. On the state's
                 // first turn that was its instructions, so the retry must
                 // send them again, not a bare "continue".
                 if (!isReInvocation) this.lastLLMInvocationState = null;
                 if (condensed) {
                     // Recovered overflow — this isn't a "real" error
                     // that should burn the MAX_CONSECUTIVE_ERRORS
                     // budget. Otherwise three overflows in a row (each
                     // followed by a partial condensation that didn't
                     // fully resolve) hit the cap and the workflow
                     // aborts. Rolling back the increment keeps the
                     // cap as a guard against genuine repeated
                     // provider failures.
                     this.consecutiveErrors = Math.max(0, this.consecutiveErrors - 1);
                     wasRecovery = true;
                     return;
                 }
             }

             // Max consecutive errors reached — break the loop
             if (this.consecutiveErrors >= this.MAX_CONSECUTIVE_ERRORS) {
                 throw new Error(
                     `Max consecutive errors (${this.MAX_CONSECUTIVE_ERRORS}) reached in state ` +
                     `'${currentStateObj.name}'. Last error: ${errorMessage}`
                 );
             }

             outcomeContent = `[ERROR] ${errorMessage}`;
             hadToolCalls = false;
             this.lastThinking = '';
             if (!this._error) {
                 this._error = errorMessage;
             }
             if (this.abortOnError) {
                 throw error;
             }
         } finally {
             // Recovery turns aren't real LLM responses — they're
             // server-side overflows that the framework absorbed.
             // Skip both the responseHistory push and the stuck check
             // so the detector doesn't see a sequence of identical
             // empty entries and abort an otherwise-healthy run.
             if (!wasRecovery) {
                 this.responseHistory.push({ content: outcomeContent, hasToolCalls: hadToolCalls });
                 if (this.responseHistory.length > this.MAX_RESPONSE_HISTORY) {
                     this.responseHistory.shift();
                 }
                 // A turn that actually invoked a tool is real progress:
                 // refill the stuck-recovery budget so a *later*,
                 // unrelated stuck episode gets the full set of nudges
                 // again instead of immediately aborting.
                 if (hadToolCalls) {
                     this.stuckRecoveries = 0;
                 }
                 if (this.isStuck()) {
                     // Recover-or-abort. handleStuck either arms a
                     // corrective nudge for the next turn (and returns) or,
                     // once the recovery budget is spent, throws — which
                     // propagates out exactly like the old hard abort, but
                     // only as a genuine last resort.
                     this.handleStuck(currentStateObj, outcomeContent);
                 }
             }
         }
     }

    /**
     * True when the last {@link MAX_RESPONSE_HISTORY} turns are byte-for-byte
     * identical AND none of them issued a tool call — the signature of a
     * model spinning in place (e.g. repeating an empty reply because it
     * keeps writing its tool call as text instead of calling it). Pure
     * predicate: the recover-or-abort decision lives in {@link handleStuck}.
     */
    private isStuck(): boolean {
        if (this.responseHistory.length < this.MAX_RESPONSE_HISTORY) {
            return false; // Not enough history to check
        }
        const lastN = this.responseHistory.slice(-this.MAX_RESPONSE_HISTORY);
        const first = lastN[0].content;
        const allSameContent = lastN.every(entry => entry.content === first);
        const noneHadToolCalls = lastN.every(entry => !entry.hasToolCalls);
        return allSameContent && noneHadToolCalls;
    }

    /**
     * Called when {@link isStuck} fires. Rather than aborting the whole
     * workflow on the first detection — discarding every iteration of
     * accumulated work — we first spend a recovery attempt: arm a tailored
     * corrective nudge (delivered as the next turn's prompt by
     * {@link invokeLLM}) and wipe the response history so the model gets a
     * clean slate to break the loop. Only once {@link MAX_STUCK_RECOVERIES}
     * nudges in this state have failed do we throw — the same hard abort as
     * before, but as a true last resort. `maxIterations` remains the final
     * backstop.
     */
    private handleStuck(currentStateObj: AgentState, lastContent: string): void {
        if (this.stuckRecoveries >= this.MAX_STUCK_RECOVERIES) {
            const preview = lastContent.substring(0, 100) + (lastContent.length > 100 ? '...' : '');
            throw new Error(
                `Stuck detection triggered: The last ${this.MAX_RESPONSE_HISTORY} LLM responses are identical and contain no tool calls, ` +
                `and ${this.stuckRecoveries} recovery nudge(s) in state '${currentStateObj.name}' did not break the loop. ` +
                `This likely indicates an unrecoverable infinite loop. Response: "${preview}"`,
            );
        }

        this.stuckRecoveries++;
        this.recoveryNudge = this.buildRecoveryNudge(currentStateObj, lastContent);
        // Reset the window: the next prompt is materially different (the
        // nudge), so pre-nudge turns are no longer comparable. The detector
        // rebuilds from scratch and only re-fires if the model *still*
        // can't make progress after being told what to do differently.
        this.responseHistory = [];

        this.instrumentation?.emit({
            type: InstrumentationEventType.AgentProgress,
            data: {
                event: 'stuck_recovery',
                state: currentStateObj.name,
                attempt: this.stuckRecoveries,
                maxAttempts: this.MAX_STUCK_RECOVERIES,
                iteration: this.iterationCount,
            },
            emitter: this.name,
        });
    }

    /**
     * Build the corrective prompt handed to a stuck model. It (a) states
     * plainly that it has repeated itself and must do something different,
     * (b) if the recent output looks like a tool call written as
     * text/XML/JSON — by far the most common cause of an empty-content
     * stall — explains that such text is never executed and must be issued
     * through the real tool interface, and (c) enumerates the concrete
     * escape routes: keep working with a tool, or take one of the visible
     * transitions out of this state.
     */
    private buildRecoveryNudge(currentStateObj: AgentState, lastContent: string): string {
        const haystack = `${lastContent}\n${this.lastThinking}`;
        const looksLikeTextToolCall =
            /<\s*tool_call|<\s*function\s*=|<\/\s*function\s*>|<\|\s*tool|"name"\s*:\s*"[^"]+"\s*,\s*"(?:arguments|parameters)"/i
                .test(haystack);

        const transitionHints = [
            ...currentStateObj.tools.map(t => `  - ${t.name}: ${t.description ?? 'finish this step'}`),
            ...this.visibleTransitions(currentStateObj)
                .map(t => `  - ${transitionToolName(currentStateObj, t)}: ${t.description ?? `move on to the ${t.target} step`}`),
        ];

        const lines: string[] = [];
        lines.push(
            `[RECOVERY] You have produced the same response ${this.MAX_RESPONSE_HISTORY} times in a row ` +
            `without making any progress — no tool was executed and no transition occurred. ` +
            `Repeating it again will not work. You must do something DIFFERENT now.`,
        );

        if (looksLikeTextToolCall) {
            lines.push(
                '',
                'It looks like you tried to call a tool by WRITING IT OUT as text (an XML ' +
                '<tool_call>/<function=…> block, a `<|tool…|>` marker, or a JSON snippet) inside your ' +
                'message or your reasoning. Text like that is NEVER executed. Tools only run when you ' +
                'issue them through the real tool-calling interface. Do not describe or write the call — ' +
                'actually invoke the tool by name with its arguments.',
            );
        }

        lines.push(
            '',
            `You are in the '${currentStateObj.name}' step. Choose ONE of these and act on it now:`,
            '  1. Continue the work by actually CALLING one of the tools available to you (issue the call, do not write it as text).',
        );

        if (transitionHints.length > 0) {
            lines.push(
                '  2. If you already have what you need here, move on by calling one of these transition tools:',
                ...transitionHints,
            );
        } else {
            lines.push(
                '  2. If you cannot proceed, state the specific blocker in plain text so a human can intervene.',
            );
        }

        lines.push('', 'Do not repeat your previous message verbatim.');
        return lines.join('\n');
    }

    /** Transitions the model may call in `state` (conditions aside). */
    private visibleTransitions(state: AgentState): StateTransition[] {
        if (state.type === 'auto') return [];
        return (state.transitions ?? []).filter(t =>
            state.type === 'semi-auto' ? t.visibleToLLM === true : t.visibleToLLM !== false);
    }

    /**
     * The tools that move the workflow on from `state`: its own tools (an
     * Operation state's submit tool) and its LLM-visible transitions.
     */
    private exitToolNames(state: AgentState): string[] {
        return [
            ...state.tools.map(t => t.name),
            ...this.visibleTransitions(state).map(t => transitionToolName(state, t)),
        ];
    }

    /**
     * Capture the last message of the given role from the executor's message
     * history. Scans backwards for efficiency and correctness (handles tool-call
     * re-invocations where the same prompt is repeated).
     *
     * Returns null if no matching message is found.
     */
    private captureMessageForRole(role: 'user' | 'agent'): string | null {
        const messages = this.getExecutor().getMessages();
        const maxLength = role === 'user' ? 500 : 800;

        for (let i = messages.length - 1; i >= 0; i--) {
            const msg = messages[i];
            if (role === 'user') {
                if (msg.role === 'user' && !('tool_call_id' in msg) && 'content' in msg && msg.content) {
                    return this.truncateText(msg.content, maxLength);
                }
            } else {
                // 'agent' maps to 'assistant' role
                if (msg.role === 'assistant' && 'content' in msg && msg.content) {
                    return this.truncateText(msg.content, maxLength);
                }
            }
        }
        return null;
    }

    /**
     * Store a captured message in the interaction history map under the given
     * conversationId. Creates the bucket if it doesn't exist.
     */
    private storeInteraction(conversationId: string, role: 'user' | 'agent', content: string): void {
        if (!this.interactionHistoryMap.has(conversationId)) {
            this.interactionHistoryMap.set(conversationId, []);
        }
        const bucket = this.interactionHistoryMap.get(conversationId)!;
        bucket.push({ role, content });

        // Cap each conversation at 30 entries (generous, per-conversation)
        const MAX_PER_CONVO = 30;
        if (bucket.length > MAX_PER_CONVO) {
            bucket.splice(0, bucket.length - MAX_PER_CONVO);
        }
    }

    /**
     * Format the interaction history as a readable conversation block for injection
     * into LLM prompts. If conversationId is provided, only that bucket is formatted.
     * Otherwise, all conversation buckets are merged. Returns empty string if no
     * history exists.
     */
    formatInteractionHistory(conversationId?: string): string {
        let entries: Array<{ role: 'user' | 'agent'; content: string }> = [];
        if (conversationId) {
            entries = this.interactionHistoryMap.get(conversationId) || [];
        } else {
            for (const bucket of this.interactionHistoryMap.values()) {
                entries.push(...bucket);
            }
        }
        if (entries.length === 0) {
            return '';
        }
        const lines = [
            '=== Previous Conversation Context ===',
            '(This summarizes the conversation from earlier in this session)',
            '',
        ];
        for (const entry of entries) {
            const label = entry.role === 'user' ? 'User' : 'Assistant';
            lines.push(`${label}: ${entry.content}`);
        }
        lines.push('');
        lines.push('=== End Previous Context ===');

        // Enforce a character budget on the total formatted output
        return this.truncateText(lines.join('\n'), 5000);
    }

    /**
     * Truncate text to a maximum length, appending '...' if truncated.
     */
    private truncateText(text: string, maxLength: number): string {
        if (text.length <= maxLength) {
            return text;
        }
        return text.slice(0, maxLength - 3) + '...';
    }

     private processLLMResult(result: Response): void {
        if (!result.content) return;
        this.stateParams.set('result', result.content);

        try {
            const parsedContent = JSON.parse(result.content);
            if (typeof parsedContent === 'object' && parsedContent !== null) {
                // A JSON reply fills in parameters, never the control ones
                // (`nextState`, `__operationComplete`, `__error`, …): those
                // are set by the runtime and its tools, after their checks.
                Object.entries(parsedContent).forEach(([key, value]) => {
                    if (key === 'nextState' || key.startsWith('__')) return;
                    this.stateParams.set(key, value);
                });
            }
        } catch {
            // Ignore JSON parsing errors
        }
    }

    private async processTransitions(currentStateObj: AgentState): Promise<boolean> {
        // Guard: if the state changed during invokeLLM (e.g., transition tool
        // was called), skip processing transitions for the stale state object.
        // The new state will be processed on the next iteration of the main loop.
        if (currentStateObj.name !== this.currentState) {
            return false;
        }

        // Sync error to stateParams for custom states
        if (this._error) {
            this.stateParams.set('__error', this._error);
            // Also mirror to 'errorMessage' for prompt interpolation
            // (workflows use ${errorMessage} in gather-info prompts)
            if (!this.stateParams.has('errorMessage')) {
                this.stateParams.set('errorMessage', this._error);
            }
        } else {
            this.stateParams.delete('__error');
        }

        // Prioritize error recovery transition
        if (this._error && currentStateObj.errorRecoveryTransition) {
            await this.handleTransition(currentStateObj, { target: currentStateObj.errorRecoveryTransition, errorTransition: true });
            return true;
        }
        // Handle LLM-requested transition
        const nextState = this.stateParams.get('nextState');
        if (nextState) {
            const transition = (currentStateObj.transitions ?? []).find(t => t.target === nextState);
            if (transition) {
                this.stateParams.delete('nextState');
                await this.handleTransition(currentStateObj, transition);
                return true;
            }
        }

        // Evaluate conditional transitions
        for (const transition of currentStateObj.transitions ?? []) {
            if ((!transition.visibleToLLM || currentStateObj.type == 'auto') && transition.condition) {
                // in semi-auto states, only auto-execute the transitions not visible to LLMs
                // in auto states, auto-execute any transitions for which the condition is true
                const conditionResult = await transition.condition(this.stateParams, this);
                if (conditionResult) {
                    await this.handleTransition(currentStateObj, transition);
                    return true;
                }
            }
        }

        // A human-gated state (HumanInTheLoop) reaching this point means no
        // human selection was recorded (nextState above) and no
        // errorRecoveryTransition fired — i.e. the input request failed
        // (e.g. the handler couldn't emit). Such a state must NEVER fall
        // through to a default transition: auto-firing its first option
        // would silently hand control to the next state's LLM, which a HITL
        // must never do. Surface it as a hard error so the human sees the
        // workflow stopped rather than the model quietly taking over.
        if (currentStateObj.humanGated) {
            throw new Error(
                `HumanInTheLoop state '${currentStateObj.name}' could not obtain a human selection ` +
                `(${this._error ?? 'no input was provided'}). A human-gated state never auto-advances; ` +
                `declare an errorTransition if you want a recovery path. Aborting rather than handing control to an LLM.`,
            );
        }

        // Evaluate default transitions if no conditional transition was made
        const defaultTransition = (currentStateObj.transitions ?? []).find(t => !t.condition && (!t.visibleToLLM || currentStateObj.type == 'auto'));
        if (defaultTransition) {
            await this.handleTransition(currentStateObj, defaultTransition);
            return true;
        }

        return false;
    }

    private async handleTransition(currentStateObj: AgentState, transition: StateTransition): Promise<string | void> {
        const fromState = currentStateObj.name;
        const toState = transition.target;

        if (fromState !== toState) {
            await this.executeActions(currentStateObj.exitActions, toState, true);
        }

        await this.executeActions(transition.handlers, undefined, true);

        // Capture interaction history if this transition declares `record`
        if (transition.record) {
            const { conversationId, role } = transition.record;
            const rolesToCapture: Array<'user' | 'agent'> = role
                ? [role]
                : ['user', 'agent']; // Capture both by default
            for (const r of rolesToCapture) {
                const captured = this.captureMessageForRole(r);
                if (captured) {
                    this.storeInteraction(conversationId, r, captured);
                }
            }
        }

        const newParams = new Map(this.stateParams);
        const decisionValue = this.stateParams.get('__decisionValue');
        const lastValue = this.stateParams.get('result');
        for (const [target, expression] of Object.entries(transition.parameterMapping || {})) {
            newParams.set(target, await evaluateParameterMapping(
                expression, this.stateParams, decisionValue, lastValue, this.expressionOptions()));
        }
        this.stateParams = newParams;

        // Clean up transient parameters
        this.stateParams.delete('prompt');
        this.stateParams.delete('result');
        // Clear errorMessage unless this transition explicitly forwarded it
        if (!transition.parameterMapping?.['errorMessage']) {
            this.stateParams.delete('errorMessage');
        }
        this.previousState = this.currentState;
        this.currentState = toState;
        this.transitionEpoch++;
        this.lastLLMInvocationState = null; // Reset so the new state gets its full prompt
        this.consecutiveErrors = 0; // Reset error count on state transition
        // Only a real state change resets the stuck-recovery machinery:
        // drop any pending corrective nudge (it was scoped to the state
        // we're leaving) and refill the recovery budget for the next
        // state. We deliberately keep BOTH across self-loops — a Foreach
        // worker re-entering itself is the very path the detector watches,
        // and a nudge armed mid-self-loop must survive the self-transition
        // that fires between arming it and the next invokeLLM consuming it
        // (the default self-transition runs every iteration). Same
        // rationale as the responseHistory handling just below.
        if (fromState !== toState) {
            this.recoveryNudge = null;
            this.stuckRecoveries = 0;
        }
        // Stuck detection (3 identical responses in a row, no tool
        // calls) is per-state. Clear the history only when the state
        // actually CHANGES, not on self-loops: a worker state in a
        // Foreach pipeline legitimately produces structurally similar
        // replies for each item (e.g. "no issues here") — but it's
        // running in a NEW state context (worker → gateway →
        // worker), which is real progress. A state self-looping
        // (loop → loop) with three identical no-tool replies IS the
        // stuck case the detector exists to catch, so we preserve
        // the history across that path.
        if (fromState !== toState) {
            this.responseHistory = [];
        }
        // A transition just fired — every transition path goes through
        // here (auto-decision conditions, default fall-through, error
        // recovery, LLM-invoked transition tools, HITL option
        // callbacks). The main loop's entry-actions gate reads this
        // flag on the next iteration and re-runs entry actions even
        // when toState === fromState (Foreach-style self-loops via a
        // worker subgraph that returns through a `next` edge).
        this.pendingEntryActions = true;

        // Emit state transition event. The UI consumes this to update
        // the workflow graph and inspector panels — including the live
        // stateParams + memory snapshots so a viewer that connects
        // mid-run sees the current values without polling.
        this.instrumentation?.emit({
            type: InstrumentationEventType.AgentProgress,
            data: {
                fromState,
                toState,
                transition: transition.name ?? `to_${toState}`,
                stateParams: this.toStateParamsSnapshot(),
                memory: this.workflowMemory.toObject(),
            },
            emitter: this.name,
        });
        // The new state's tools are registered by the main loop before its
        // first turn. Registering them here, mid-batch, would hand the rest
        // of the batch the new state's tools before it has shown its prompt.
    }

    private async executeActions(
        actions: Array<EntryActionFunction | ExitActionFunction | TransitionHandler> | undefined,
        nextState?: string,
        propagate = false,
    ): Promise<string | void> {
        if (!actions) return;
        const retVals = [];
        for (const action of actions) {
            try {
                if (nextState) {
                    const ret = await (action as ExitActionFunction)(this.stateParams, this, nextState);
                    if (ret !== undefined) {
                        retVals.push(ret);
                    }
                } else {
                    const ret = await (action as EntryActionFunction)(this.stateParams, this);
                    if (ret !== undefined) {
                        retVals.push(ret);
                    }
                }
            } catch (error) {
                this._error = error instanceof Error ? error.message : String(error);
                if (propagate) throw error;
            }
        }
        if (retVals.length > 0) {
            return retVals.join("\n");
        }
    }

    public async getPromptForState(currentState: AgentState): Promise<string> {
        // Memory substitution runs as a post-pass on every prompt branch so
        // user-supplied generators, factory-built prompts, and inline strings
        // all support `$memory()` / `$memory("key")` uniformly. We run it
        // after `${...}` substitution so memory contents are inserted
        // verbatim, not re-evaluated as JS expressions.
        const withMemory = (s: string) => {
            const missing = findMissingMemoryRefs(s, this.workflowMemory);
            if (missing.length > 0) {
                throw new MissingMemoryReferenceError(
                    currentState.name,
                    missing,
                    this.workflowMemory.entries().map(([k]) => k),
                );
            }
            return substituteMemoryRefs(s, this.workflowMemory);
        };
        if (currentState.promptGenerator) {
            return withMemory(await currentState.promptGenerator(this.stateParams));
        }
        if (this.globalPromptGenerator) {
            return withMemory(await this.globalPromptGenerator(currentState, this.stateParams, this.workflowMemory));
        }
        if (this.stateParams.has('prompt')) {
            return withMemory(String(this.stateParams.get('prompt')));
        }
        if (currentState.prompt) {
            return withMemory(await substituteExpressions(currentState.prompt, this.stateParams, this.expressionOptions()));
        }
        return `You are in state '${this.currentState}'. What do you want to do?`;
    }

    /**
     * Why the transition into `targetName` must not be taken right now, or
     * null. Checks the target's prompt template for `$memory("key")` reads of
     * keys nothing has written — the same check {@link getPromptForState}
     * enforces, but made at the moment the model can still do something
     * about it. Only inspects a literal `prompt` (which is what the factory's
     * global generator renders): a state-level generator's output is not
     * known until it runs, and the prompt-time check still covers it.
     */
    private memoryRefusalForTransition(targetName: string, toolName: string): string | null {
        const target = this.states.get(targetName);
        if (!target || target.promptGenerator || !target.prompt) return null;
        let template = target.prompt;
        try {
            template = substituteParams(target.prompt, this.stateParams);
        } catch {
            // Unresolvable `${param}` is the prompt path's problem, not ours.
        }
        const missing = findMissingMemoryRefs(template, this.workflowMemory);
        if (missing.length === 0) return null;
        const reason = new MissingMemoryReferenceError(
            targetName,
            missing,
            this.workflowMemory.entries().map(([k]) => k),
        ).message;
        let canWrite = false;
        try { canWrite = this.getExecutor().listTools().some(t => t.name === 'memory_set'); } catch { /* optional */ }
        const fix = canWrite
            ? `Write the missing key(s) with memory_set — if you already stored that content under a ` +
              `different name, store it again under the expected key — and then call '${toolName}' again.`
            : `This state cannot write memory, so the workflow definition itself is inconsistent; ` +
              `report that as a blocker instead of retrying.`;
        return `[TRANSITION_REFUSED] '${toolName}' was NOT taken; you are still in state '${this.currentState}'. ${reason} ${fix}`;
    }

    /** Live handle to the workflow's per-run key→value memory. */
    public getWorkflowMemory(): WorkflowMemory {
        return this.workflowMemory;
    }

    /**
     * Replace this agent's workflow memory with a shared store. Used by
     * the parallel Foreach dispatch: each per-element child agent is
     * pointed at the PARENT's memory before `execute()`, so the worker's
     * `memory_set("finding_<i>", ...)` lands where the parent's compose
     * states will read it. Memory tools bind to `this.workflowMemory`
     * live per state, so swapping the reference is sufficient. Safe for
     * concurrent children as long as they write DISTINCT keys (the
     * documented parallel-Foreach contract).
     */
    public setWorkflowMemory(memory: WorkflowMemory): void {
        this.workflowMemory = memory;
        // A shared store must survive this agent's own run lifecycle:
        // execute() clears workflowMemory at the start of a fresh run,
        // which would wipe the PARENT's findings (and race with sibling
        // children doing the same). Flag it so the run-start reset skips
        // the clear.
        this.usesSharedMemory = true;
    }

    /**
     * True only while a transition tool is resolving a HumanInTheLoop
     * state's entry action inline (mid-tool-loop). HITL entry-action side
     * effects that would corrupt the in-flight tool turn — clearing history,
     * echoing the human's selection as a `user` message — consult this and
     * skip; they run normally when the main loop re-enters the state after
     * the turn completes. See {@link resolvingHumanGatedInline}.
     */
    public isResolvingHumanGatedInline(): boolean {
        return this.resolvingHumanGatedInline;
    }

    /**
     * One-shot check used by a HumanInTheLoop entry action: returns true (and
     * clears the marker) when this state's human interaction was already
     * resolved inline by the transition tool that entered it, so the main
     * loop's re-entry must NOT prompt again. Returns false otherwise (a fresh
     * visit, including after resume — where re-prompting is the safe default).
     */
    public consumeInlineHumanGate(stateName: string): boolean {
        if (this.inlineResolvedHitlState === stateName) {
            this.inlineResolvedHitlState = null;
            return true;
        }
        return false;
    }

    private isTerminalState(stateName: string): boolean {
        const state = this.states.get(stateName);
        return !state || !state.transitions || state.transitions.length === 0;
    }

    public abort(): void {
        this.abortOnError = true;
    }

    /**
     * Immediately interrupt this agent's run.
     *
     * - Sets the in-memory `interrupted` flag so the main execute loop
     *   bails out at the next opportunity (checked at the top of every
     *   iteration AND immediately after every LLM call returns or
     *   throws — so we don't have to wait for the next iteration to
     *   exit).
     * - Calls `executor.interrupt(reason)` to kill any in-flight LLM
     *   call via the executor's AbortController. This is what makes
     *   the interrupt feel instant: an LLM request that would
     *   otherwise stream for tens of seconds returns immediately with
     *   an "Execution aborted" error.
     *
     * Any subsequent exception caught inside `invokeLLM` will be
     * re-thrown immediately when `interrupted` is set, bypassing the
     * normal retry / context-condensation paths so the interrupt
     * actually escapes the loop instead of triggering another LLM
     * call.
     */
    public requestInterrupt(reason?: string): void {
        this.interrupted = true;
        this.interruptReason = reason ?? this.interruptReason ?? 'Interrupted by user';
        if (!this.runAbort.signal.aborted) this.runAbort.abort(this.interruptReason);
        try {
            this.getExecutor().interrupt(this.interruptReason);
        } catch {
            // Some executors may not implement interrupt cleanly; swallow.
            // The flag check inside invokeLLM still ensures we bail out
            // promptly on the next loop tick.
        }
        // Forward to any in-flight child agents (parallel subagents run on
        // their own executors, so aborting ours above does not touch them).
        for (const child of this.interruptChildren) {
            try {
                child.requestInterrupt(this.interruptReason);
            } catch {
                // Best-effort: a child that can't be interrupted still gets
                // its result discarded when the parent loop throws.
            }
        }
    }

    /**
     * Register a child agent (running on its own executor) so a later
     * `requestInterrupt` on this agent is forwarded to it. If this agent
     * is ALREADY interrupted, the child is interrupted immediately so a
     * cancel that raced ahead of the child's creation still lands.
     * Callers MUST pair this with `unregisterInterruptChild` in a finally.
     */
    public registerInterruptChild(child: { requestInterrupt: (reason?: string) => void }): void {
        this.interruptChildren.add(child);
        if (this.interrupted) {
            try {
                child.requestInterrupt(this.interruptReason ?? undefined);
            } catch {
                // best-effort
            }
        }
    }

    public unregisterInterruptChild(child: { requestInterrupt: (reason?: string) => void }): void {
        this.interruptChildren.delete(child);
    }

    public isInterrupted(): boolean {
        return this.interrupted;
    }

    /** The run's abort signal: aborted when the run is interrupted. */
    public getAbortSignal(): AbortSignal {
        return this.runAbort.signal;
    }

    public getInterruptReason(): string | null {
        return this.interruptReason;
    }

    /**
     * Counterpart to `requestInterrupt`. Resets the interrupt flag so
     * a resume path (WorkflowManager.resumeWorkflow) can re-enter the
     * loop without the first iteration immediately throwing
     * WorkflowInterruptedError. Also clears the executor's abort
     * controller so the next LLM call gets a fresh signal.
     */
    public clearInterrupt(): void {
        this.interrupted = false;
        this.interruptReason = null;
        if (this.runAbort.signal.aborted) this.runAbort = new AbortController();
        try {
            const exec = this.getExecutor() as unknown as { clearInterrupt?: () => void };
            if (typeof exec.clearInterrupt === 'function') {
                exec.clearInterrupt();
            }
        } catch {
            // Executors without a clearInterrupt implementation just
            // re-create their AbortController on the next call.
        }
    }

    public toJSON(): string {
        return JSON.stringify({
            // v5 adds `descriptiveMode`; v6 adds `interactionHistory` so a
            // resumed run keeps the cross-state conversation captured by
            // `record` transitions (history: "clear" workflows otherwise
            // lose it). Older snapshots (3/4/5) lack these fields and
            // fromJSON defaults them. Bump when adding fields the loader
            // must interpret differently.
            version: 6,
            currentState: this.currentState,
            stateParams: Array.from(this.stateParams.entries()),
            iterationCount: this.iterationCount,
            previousState: this.previousState,
            error: this._error,
            workflowMemory: this.workflowMemory.toObject(),
            descriptiveMode: this.descriptiveMode,
            interactionHistory: Array.from(this.interactionHistoryMap.entries()),
        });
    }

    public async fromJSON(json: string): Promise<void> {
        const data = JSON.parse(json);
        if (data.version !== 3 && data.version !== 4 && data.version !== 5 && data.version !== 6) {
            throw new Error('Invalid serialization version for StateMachineAgent');
        }
        this.currentState = data.currentState;
        this.stateParams = new Map(data.stateParams);
        this.iterationCount = data.iterationCount ?? 0;
        this.previousState = data.previousState ?? null;
        this._error = data.error ?? null;
        this.workflowMemory = new WorkflowMemory();
        if (data.workflowMemory && typeof data.workflowMemory === 'object') {
            this.workflowMemory.loadObject(data.workflowMemory as Record<string, string>);
        }
        // v6+: restore the recorded cross-state interaction history. Older
        // snapshots omit it → start empty. Defensive Array guard so a
        // malformed field can't throw mid-rehydrate.
        this.interactionHistoryMap = new Map(
            Array.isArray(data.interactionHistory) ? data.interactionHistory : [],
        );
        // Mark this as a resumed run so execute()'s init preserves the
        // restored state (memory / params / interaction history) instead
        // of wiping it on the first tick.
        this.resuming = true;
        // Descriptive mode wraps each registered tool with a
        // `wfDescription` parameter. Restoring the flag has to happen
        // BEFORE registerStateTools runs so the wrapping is applied
        // to every tool the new state registers — otherwise the
        // resumed agent silently loses tool descriptions until the
        // next state transition re-registers tools.
        this.descriptiveMode = data.descriptiveMode === true;
        // A resumed agent is about to re-enter its (restored)
        // currentState on the next execute() tick. Treat that re-entry
        // the same as any other transition: entry actions must fire so
        // entry-side bookkeeping (Foreach iterator advancement,
        // history-mode clear, etc.) runs against the restored params.
        this.pendingEntryActions = true;
        await this.registerStateTools();
    }
}
