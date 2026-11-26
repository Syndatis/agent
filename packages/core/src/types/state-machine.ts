/**
 * State Machine Configuration Types
 *
 * Defines the configuration structure for state machine workflows.
 * Uses 6 generic state types with ability-based tool filtering and provider system.
 */

import type { AbilityIdentifier } from './ability.js';
import type { Provider } from './provider.js';

/** The single runtime and type-level source of truth for workflow state types. */
export const STATE_TYPES = [
  'SimpleTask',
  'Foreach',
  'Decision',
  'HumanInTheLoop',
  'Operation',
  'Subagent',
  'ParallelSubagents',
  'End',
] as const;

export type StateType = (typeof STATE_TYPES)[number];

export function isStateType(value: unknown): value is StateType {
  return typeof value === 'string' && (STATE_TYPES as readonly string[]).includes(value);
}

/**
 * History management modes: `clear` empties the conversation on entering the
 * state, `retain` keeps it. `spawn` is accepted for older definitions and
 * behaves as `retain`; nothing isolates a state's history.
 */
export type HistoryMode = 'clear' | 'retain' | 'spawn';

/**
 * Transition configuration.
 */
export interface TransitionConfig {
  /** Unique name for the transition (used as tool name if LLM visible) */
  name: string;
  /** Target state name */
  target: string;
  /** Description shown to LLM */
  description?: string;
  /** Whether this transition is visible to the LLM as a tool */
  llmVisible?: boolean;
  /** Condition expression (for auto-decision mode) */
  condition?: string;
  /** Parameter mappings from source to target state */
  parameterMappings?: Record<string, string>;
  /**
   * When this transition fires, capture the last message of the given role
   * from the executor's message history and store it under `conversationId`.
   * Use this to preserve conversation context across history: "clear" transitions.
   */
  record?: {
    conversationId: string;
    role?: 'user' | 'agent';
  };
}

/**
 * @deprecated Not used by the runtime; a Subagent state runs a workflow in isolation.
 */
export interface SpawnConfig {
  /** Parameters to inherit from parent */
  inheritParams?: string[];
  /** Parameters to return to parent */
  returnParams?: string[];
  /** Maximum iterations for the spawned agent */
  maxIterations?: number;
}

/**
 * Base state configuration shared by all state types.
 */
export interface BaseStateConfig {
  /** State type */
  type: StateType;
  /** Unique state name */
  name: string;
  /** Human-readable description */
  description: string;
  /** History management mode */
  historyMode?: HistoryMode;
  /** Error transition state name */
  errorTransition?: string;
  /** @deprecated Not used by the runtime; for a retry path use `errorTransition`. */
  maxRetries?: number;
  /** HumanInTheLoop states only: how long to wait for the human, in milliseconds. */
  timeout?: number;
  /** @deprecated Not used by the runtime. */
  spawnConfig?: SpawnConfig;
}

/**
 * SimpleTask state - LLM performs a task with specific abilities.
 */
export interface SimpleTaskStateConfig extends BaseStateConfig {
  type: 'SimpleTask';
  /** Prompt with ${paramName} substitution */
  prompt: string;
  /** Required abilities for tool filtering */
  abilities: AbilityIdentifier[];
  /** Available transitions */
  transitions: TransitionConfig[];
  /**
   * Optional connection to run THIS state's LLM calls on, overriding the
   * workflow's default executor. Accepts a connection id or a `${param}`
   * reference resolved against the run's parameters (e.g. `${mainConnection}`).
   * Lets individual tasks in one workflow run on different models.
   */
  connectionId?: string;
}

/**
 * Foreach state - Iterates over a collection.
 */
export interface ForeachStateConfig extends BaseStateConfig {
  type: 'Foreach';
  /** Provider that returns the collection */
  collectionProvider: Provider;
  /** Parameter name for current item */
  iteratorParam: string;
  /** Parameter name for current index */
  indexParam?: string;
  /** Transition to take for each item */
  repeatTransition: string;
  /** Transition to take when done */
  finishTransition: string;
  /**
   * Opt in to concurrent processing. When true, up to the effective
   * parallelism width (see `maxParallel`) elements run at once, the next
   * starting as soon as one finishes; each element runs the worker
   * subgraph on its own child agent + executor, sharing the parent's
   * workflow memory. IMPORTANT: parallel workers must persist their
   * results to workflow memory keyed by the index param (e.g.
   * `finding_${source_index}`), NOT to stateParams — per-element
   * stateParams are not merged back. Default false = sequential.
   */
  parallel?: boolean;
  /**
   * Connection to read `maxParallel` from and to run per-element child
   * executors on when `parallel` is true. A connection id or a
   * `${param}` reference. Omit to use the workflow's default connection.
   */
  connectionId?: string;
  /**
   * Optional state-level cap on the width. Effective width = the minimum of
   * this, the gateway connection's `maxParallel` and that of every
   * connection the worker states name; when that resolves to 1 or less the
   * loop degrades to sequential processing.
   */
  maxParallel?: number;
}

/**
 * Decision state - Branches based on conditions or LLM choice.
 */
export interface DecisionStateConfig extends BaseStateConfig {
  type: 'Decision';
  /** Decision mode: auto (condition-based) or manual (LLM choice) */
  mode: 'auto' | 'manual';
  /** Provider for auto-decision (returns value to match conditions) */
  decisionProvider?: Provider;
  /** Prompt for manual decision */
  decisionPrompt?: string;
  /** Abilities for gathering information (manual mode) */
  abilities?: AbilityIdentifier[];
  /** Available transitions with conditions */
  transitions: TransitionConfig[];
  /**
   * Optional connection to run THIS state's LLM calls on, overriding the
   * workflow's default executor. Accepts a connection id or a `${param}`
   * reference resolved against the run's parameters.
   */
  connectionId?: string;
}

/**
 * Human input parameter definition.
 */
export interface HumanInputParam {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'text';
  label: string;
  placeholder?: string;
  required?: boolean;
  defaultValue?: unknown;
}

/**
 * Human option configuration.
 */
export interface HumanOption {
  /** Unique option identifier */
  name: string;
  /** Display label */
  label: string;
  /** Optional description */
  description?: string;
  /** Target state when selected */
  transition: string;
  /** Parameters required from user */
  requiredParams?: HumanInputParam[];
  /** Parameter mappings to apply when transitioning to the target state.
   * Maps target parameter names to expressions evaluated against the current params.
   */
  parameterMappings?: Record<string, string>;
}

/**
 * HumanInTheLoop state - Pauses for human interaction.
 */
export interface HumanInTheLoopStateConfig extends BaseStateConfig {
  type: 'HumanInTheLoop';
  /** Message shown to user */
  prompt: string;
  /** Available options */
  options: HumanOption[];
  /** Default option on timeout */
  defaultOption?: string;
  /** Notification channels */
  notifications?: string[];
  /**
   * When set, all option transitions from this HITL state will record
   * the user's selection (role: 'user') under this conversationId,
   * preserving it across subsequent history: "clear" boundaries.
   */
  conversationId?: string;
  /**
   * Rendering hint for the host UI.
   *
   * - `select` (default): show the options as buttons; the user picks one.
   * - `form`: the prompt expects a free-text answer. The runtime
   *   automatically collapses to a single multi-line text input when
   *   every option lands at the same target (the typical form shape);
   *   when targets differ this hint is informational and the picker is
   *   still rendered. Set on `define_goals`-style states where the
   *   prompt itself asks the user to write paragraphs.
   */
  mode?: 'select' | 'form';
  /**
   * Cache the user's recent answers to this HITL prompt so the UI can
   * offer them as a "recent responses" picker. The cache is scoped by
   * the workflow's initialParams (so a `define_goals` answer recorded
   * against `projectFolder=/a` does not appear when running against
   * `projectFolder=/b`).
   *
   * - `true`  — enable with the default capacity (5 entries).
   * - `<n>`   — keep the most recent N entries (clamped to ≥ 1).
   * - `false` / undefined — disabled.
   */
  cacheResponses?: boolean | number;
}

/**
 * Operation parameter definition.
 */
export interface OperationParam {
  name: string;
  type: 'string' | 'number' | 'boolean' | 'array' | 'object';
  description: string;
  required: boolean;
  validation?: string;
  /** JSON Schema for array elements when type is 'array' (e.g. { type: 'string' }). */
  items?: Record<string, unknown>;
}

/**
 * Operation state - LLM must call a specific transition with parameters.
 */
export interface OperationStateConfig extends BaseStateConfig {
  type: 'Operation';
  /** Task prompt */
  prompt: string;
  /** Available abilities */
  abilities?: AbilityIdentifier[];
  /** Required transition name (tool name) */
  requiredTransition: string;
  /** Required parameters for the transition */
  requiredParams: OperationParam[];
  /** Target state */
  targetState: string;
  /**
   * Optional connection to run THIS state's LLM calls on, overriding the
   * workflow's default executor. Accepts a connection id or a `${param}`
   * reference resolved against the run's parameters.
   */
  connectionId?: string;
}

/**
 * Subagent state - Launches another workflow as a child agent and waits
 * for its result. Inherits the parent executor unless connectionId is
 * given. Selected output params from the child are written back into the
 * parent's stateParams under the keys listed in returnParams.
 */
export interface SubagentStateConfig extends BaseStateConfig {
  type: 'Subagent';
  /** ID of the workflow to run (resolved via WorkflowService). */
  workflowId: string;
  /** Optional connection ID override. If absent, the parent executor is reused. */
  connectionId?: string;
  /** Parameters to pass into the child workflow. Maps childParamName -> expression
   * evaluated against the parent's params (raw value if not a valid expression). */
  inputMappings?: Record<string, string>;
  /** Names of child stateParams to copy back into the parent on completion. */
  returnParams?: string[];
  /** Optional rename map: childParamName -> parentParamName. Wins over returnParams. */
  outputMappings?: Record<string, string>;
  /** State to transition to when the child completes successfully. */
  targetState: string;
}

/**
 * One participant in a ParallelSubagents state.
 */
export interface ParallelAgentSpec {
  /** Short label used in progress output and to disambiguate the child. */
  label: string;
  /**
   * Connection this agent runs on: a connection id or a `${param}`
   * reference resolved against the parent's params (e.g. `${mainConnection}`).
   * Omitted, the agent runs on the workflow's default connection (an ad-hoc
   * workflow's caller's, a registry run's chosen one).
   */
  connectionId?: string;
  /**
   * Abilities granted to this agent. For a read-only "explore" phase,
   * declare only read abilities (file:read/search/list/structured,
   * internet:fetch, …) so write tools are never loaded.
   */
  abilities?: AbilityIdentifier[];
  /** Prompt with ${paramName} substitution driving this agent's work. */
  prompt: string;
  /** Parent stateParams key to write this agent's findings under. */
  outputKey: string;
  /**
   * When true, this agent is skipped (rather than erroring) if its
   * `connectionId` cannot be resolved — e.g. it references a `${param}`
   * that the caller left unset. Its `outputKey` is still written, with a
   * short note explaining it was skipped, so downstream `${outputKey}`
   * references still substitute cleanly. Use for optional participants
   * (e.g. a third council member that only runs when a third connection
   * is configured).
   */
  optional?: boolean;
}

/**
 * ParallelSubagents state - runs several child agents CONCURRENTLY, each on
 * its own connection with its own abilities, then writes each one's findings
 * back into the parent's stateParams under its `outputKey`. Each child gets
 * an independent executor + agent instance (the only safe way to run agents
 * in parallel, since a StateMachineAgent mutates its executor per state).
 * Each child is a minimal one-shot agent that must call `report(findings)`.
 */
export interface ParallelSubagentsStateConfig extends BaseStateConfig {
  type: 'ParallelSubagents';
  /** The concurrent agents to run. */
  agents: ParallelAgentSpec[];
  /** State to transition to once all agents complete. */
  targetState: string;
  /** Per-child iteration cap (default 30). */
  maxChildIterations?: number;
}

/**
 * End state - Terminal state that finalizes the workflow.
 */
export interface EndStateConfig extends BaseStateConfig {
  type: 'End';
  /** Parameters to include in output */
  outputParams?: string[];
  /** Success message */
  successMessage?: string;
}

/**
 * Union of all state configuration types.
 */
export type StateConfig =
  | SimpleTaskStateConfig
  | ForeachStateConfig
  | DecisionStateConfig
  | HumanInTheLoopStateConfig
  | OperationStateConfig
  | SubagentStateConfig
  | ParallelSubagentsStateConfig
  | EndStateConfig;

/**
 * Declarative parameter contract for a workflow. Distinct from the
 * implicit `${...}` template variables found in prompts: those can be
 * intermediate working values written by tools, derivations of other
 * params, etc. The declarations here define the *interface* of the
 * workflow:
 *
 *   - `inputParameters`  — what callers must (or may) supply when starting
 *                          a run. The desktop test-run form and CLI runner
 *                          render fields strictly from this list when it's
 *                          present, instead of grepping every prompt for
 *                          `${...}` references.
 *   - `outputParameters` — what the workflow promises to populate before
 *                          ending. End states pick a subset of these to
 *                          actually emit via their `outputParams` filter.
 *
 * Any other state-param key referenced in prompts/providers/tool args is
 * an internal "working variable" — it lives in the runtime stateParams
 * map but is not part of the workflow's external contract.
 */
export interface WorkflowParameter {
  /** Param name as it appears in `stateParams` (and `${...}` templates). */
  name: string;
  /**
   * Primitive shape — drives form widgets and validation. `'connection'`
   * is a string underneath (it holds a connection id) but tells runners
   * to render a picker of the available connections instead of a free
   * text field. `'projectDirectory'` is likewise a string underneath (an
   * absolute filesystem path) but marks the workflow's working-directory
   * param, so runners render a directory selector and callers can
   * auto-fill it from the current chat's project directory.
   */
  type: 'string' | 'number' | 'boolean' | 'object' | 'array' | 'connection' | 'projectDirectory';
  /** Human-readable description shown in the UI. */
  description?: string;
  /** Whether the runner must collect a value before starting. */
  required?: boolean;
  /** Default applied when the caller omits the param. */
  defaultValue?: unknown;
  /** For `type: 'string'` — render as a multi-line textarea. */
  multiline?: boolean;
  /**
   * Allowed values. When present, runners render a combo box (single
   * select) of exactly these values instead of a free-text field,
   * regardless of `type`, and the value is constrained to one of them.
   * The values are the raw param values (strings for `type: 'string'`).
   * Also forwarded to the LLM tool schema when the workflow is attached
   * to a chat as a tool, so the model picks a valid option.
   */
  enum?: (string | number)[];
  /** Optional UI label (defaults to `name`). */
  label?: string;
  /** Placeholder text for input widgets. */
  placeholder?: string;
}

/**
 * Complete state machine configuration.
 */
export interface StateGraphConfig {
  /** Workflow name */
  name: string;
  /** Optional description */
  description?: string;
  /** Configuration version */
  version: string;
  /** Initial state name */
  initialState: string;
  /** State definitions */
  states: StateConfig[];
  /**
   * Declared input parameters — the workflow's external contract. When
   * present, runners render forms from this list and ignore template
   * references for prompting. When absent or empty, runners fall back to
   * scanning prompts for `${...}` placeholders (legacy behaviour).
   */
  inputParameters?: WorkflowParameter[];
  /**
   * Declared output parameters — what the workflow promises to populate
   * before reaching an End state. Drives downstream consumers (subagent
   * `returnParams`, callers reading `WorkflowResult.outputParams`).
   */
  outputParameters?: WorkflowParameter[];
  /**
   * Whitelist of child-workflow ids that the LLM may invoke via the
   * built-in `delegate` tool. Combined with the `skill:delegate`
   * ability on a state, this gates which workflows can be spawned
   * as sub-agents. Each id must resolve to a workflow registered in
   * the WorkflowService (i.e. `~/.synagent/workflows/<id>.json`).
   * The catalogue is pre-loaded at agent setup time so the
   * `delegate` tool's description can enumerate each entry with its
   * declared `inputParameters` / `outputParameters` — the LLM sees
   * the contract of every callable sub-workflow without a separate
   * "list" round-trip.
   */
  delegates?: string[];
  /** Allow trusted expressions (security risk) */
  allowTrustedExpressions?: boolean;
  /** Default history mode for all states */
  defaultHistoryMode?: HistoryMode;
  /** Maximum iterations before timeout */
  maxIterations?: number;
  /** @deprecated Not used: a run has no global timeout; `maxIterations` bounds it. */
  timeout?: number;
  /** Tags for categorization */
  tags?: string[];
  /** Additional metadata */
  metadata?: Record<string, unknown>;
  /**
   * Marks this as an ITERATIVE workflow: driven turn-by-turn from the chat
   * surface (each user message is one iteration), rather than run once from
   * the workflow launcher. Iterative workflows persist memory across runs
   * (see `persistentMemory`) and default to descriptive mode on.
   */
  iterative?: boolean;
  /**
   * When true, runs default to descriptive mode on (tool calls carry a
   * one-sentence natural-language description). Iterative workflows set
   * this by convention. Callers may still override per run.
   */
  descriptiveModeDefault?: boolean;
  /**
   * Cross-run persistent memory configuration. When set, the workflow's
   * `workflowMemory` is seeded from (and flushed to) a durable store keyed
   * per the chosen scope, instead of being cleared on every run. Reads use
   * the usual `$memory()` template; writes use the `memory_set` tool.
   */
  persistentMemory?: PersistentMemoryConfig;
  /**
   * Saved first-run defaults for this workflow's `inputParameters`, offered
   * to the user as pre-filled values. Populated when the user opts to
   * "save as defaults" after a first run. Keyed by parameter name.
   */
  defaultParams?: Record<string, unknown>;
}

/**
 * Cross-run persistent-memory configuration for an iterative workflow.
 */
export interface PersistentMemoryConfig {
  /**
   * Memory scope. `workflow` shares one memory per workflow id; `workflow+project`
   * additionally partitions by the run's `projectFolder` so different
   * projects keep separate findings.
   */
  scope: 'workflow' | 'workflow+project';
}

/**
 * Type guard to check if an object is a valid StateGraphConfig.
 */
export function isStateGraphConfig(obj: unknown): obj is StateGraphConfig {
  if (!obj || typeof obj !== 'object') return false;

  const config = obj as Record<string, unknown>;

  return (
    typeof config.name === 'string' &&
    typeof config.version === 'string' &&
    typeof config.initialState === 'string' &&
    Array.isArray(config.states) &&
    config.states.every((state: unknown) => {
      if (!state || typeof state !== 'object') return false;
      const s = state as Record<string, unknown>;
      return (
        typeof s.type === 'string' &&
        typeof s.name === 'string' &&
        typeof s.description === 'string' &&
        isStateType(s.type)
      );
    })
  );
}

/**
 * Result returned from workflow execution.
 */
export interface WorkflowResult {
  /** Whether the workflow completed successfully */
  success: boolean;
  /** Final state name */
  finalState: string;
  /** Output parameters from the workflow */
  outputParams: Record<string, unknown>;
  /** Total iterations executed */
  iterations: number;
  /** Error message if failed */
  error?: string;
  /** Execution duration in milliseconds */
  duration?: number;
}

/**
 * Legacy type aliases for backward compatibility during migration.
 * @deprecated Use StateConfig and StateGraphConfig instead.
 */
export type State = StateConfig;
export type Transition = TransitionConfig;
