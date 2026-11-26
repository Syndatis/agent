/**
 * Structured graph mutation API for the LLM-driven workflow editor.
 *
 * Each export takes a `StateGraphConfig` (the draft) plus structured
 * arguments and returns the updated config along with validation
 * issues. The editor session turns each export into a Tool the LLM can
 * call — keeping the contract narrow ("add_state", "update_transition")
 * means the LLM never sees raw JSON paths.
 */

import {
  STATE_TYPES,
  type StateGraphConfig,
  type StateConfig,
  type StateType,
  type TransitionConfig,
  type HumanOption,
  type WorkflowParameter,
} from '../types/state-machine.js';

import { applyRecordUpdates, type RecordUpdates } from './merge-updates.js';
import { getOutgoingEdges, hasTargetState, normalizeHumanOption, STATE_TYPE_COLORS } from './workflow-graph.js';
import { WorkflowService } from './WorkflowService.js';

export { getOutgoingEdges, hasTargetState, normalizeHumanOption, type OutgoingEdge } from './workflow-graph.js';

export interface EditResult {
  success: boolean;
  config: StateGraphConfig;
  message?: string;
  error?: string;
  validation: { isValid: boolean; issues: string[] };
}

const VALID_STATE_TYPES: readonly StateType[] = STATE_TYPES;

function clone(config: StateGraphConfig): StateGraphConfig {
  return JSON.parse(JSON.stringify(config));
}

function ok(config: StateGraphConfig, message?: string): EditResult {
  return { success: true, config, message, validation: WorkflowService.validate(config) };
}

function fail(config: StateGraphConfig, error: string): EditResult {
  return { success: false, config, error, validation: WorkflowService.validate(config) };
}

function findState(config: StateGraphConfig, name: string): StateConfig | undefined {
  return config.states.find((s) => s.name === name);
}

/**
 * Backfill, on every state, the fields the strict `isStateGraphConfig`
 * guard requires (idempotent). Used when seeding a draft
 * so the LLM never starts a session with a configuration that already
 * fails `isStateGraphConfig` (which would mean Save is disabled before
 * the user even types anything).
 */
export function normalizeStateGraphConfig(config: StateGraphConfig): StateGraphConfig {
  if (!config?.states) return config;
  // A model writes `"version": 1` as often as `"1.0.0"`; the strict guard
  // wants a string, and the number carries the same meaning.
  const version: unknown = config.version;
  return {
    ...config,
    ...(typeof version === 'number' ? { version: String(version) } : {}),
    description: config.description ?? '',
    states: config.states.map((s) => ensureDefaults(s)),
  };
}

function ensureDefaults(state: StateConfig): StateConfig {
  // Fill in the bare minimum so the result satisfies the discriminated
  // union AND the strict isStateGraphConfig type guard. The guard
  // requires `description: string` on every state — if the LLM omits it,
  // saves silently disable (the Save button gates on validation.isValid).
  // Default it here so that's never the failure mode again.
  if (!state || typeof state !== 'object') return state;
  const description = state.description ?? '';
  switch (state.type) {
    case 'SimpleTask':
      return {
        ...state,
        description,
        prompt: state.prompt ?? '',
        abilities: state.abilities ?? [],
        transitions: state.transitions ?? [],
      };
    case 'Foreach':
      return {
        ...state,
        description,
        collectionProvider: state.collectionProvider ?? { type: 'expression', expression: '[]' },
        iteratorParam: state.iteratorParam ?? 'item',
        repeatTransition: state.repeatTransition ?? '',
        finishTransition: state.finishTransition ?? '',
      };
    case 'Decision':
      return {
        ...state,
        description,
        mode: state.mode ?? 'auto',
        transitions: state.transitions ?? [],
      };
    case 'HumanInTheLoop':
      return {
        ...state,
        description,
        prompt: state.prompt ?? '',
        // Loose option shapes (a `target` for `transition`, no `name`) are
        // read through normalizeHumanOption, so the factory never wires a
        // `target: undefined` transition.
        options: (state.options ?? []).map((opt) => {
          const { transition, name } = normalizeHumanOption(opt);
          return { ...opt, name: name || transition || 'option', transition };
        }),
      };
    case 'Operation':
      return {
        ...state,
        description,
        prompt: state.prompt ?? '',
        requiredTransition: state.requiredTransition ?? 'complete',
        requiredParams: state.requiredParams ?? [],
        targetState: state.targetState ?? '',
      };
    case 'Subagent':
      return {
        ...state,
        description,
        workflowId: state.workflowId ?? '',
        targetState: state.targetState ?? '',
      };
    case 'ParallelSubagents':
      return {
        ...state,
        description,
        agents: state.agents ?? [],
        targetState: state.targetState ?? '',
      };
    case 'End':
      return { ...state, description };
    default:
      // A missing or misspelt type: keep the state as written, so the
      // validator can name it rather than crash on a hole in the array.
      return { ...(state as StateConfig), description };
  }
}

export function emptyWorkflow(name: string): StateGraphConfig {
  return {
    name: name || 'Untitled Workflow',
    description: '',
    version: '1.0.0',
    initialState: '',
    states: [],
    defaultHistoryMode: 'retain',
  };
}

export function addState(
  current: StateGraphConfig,
  args: { state: StateConfig; setAsInitial?: boolean },
): EditResult {
  if (!args.state || typeof args.state !== 'object') {
    return fail(current, 'state argument is required and must be an object');
  }
  if (!VALID_STATE_TYPES.includes(args.state.type)) {
    return fail(current, `Unknown state type '${args.state.type}'`);
  }
  if (!args.state.name?.trim()) {
    return fail(current, 'state.name is required');
  }
  const next = clone(current);
  if (next.states.some((s) => s.name === args.state.name)) {
    return fail(current, `State '${args.state.name}' already exists`);
  }
  next.states.push(ensureDefaults(args.state));
  if (args.setAsInitial || !next.initialState) {
    next.initialState = args.state.name;
  }
  return ok(next, `Added state '${args.state.name}'`);
}

export function updateState(
  current: StateGraphConfig,
  args: { name: string; updates: RecordUpdates<StateConfig> & { type?: StateType } },
): EditResult {
  const next = clone(current);
  const idx = next.states.findIndex((s) => s.name === args.name);
  if (idx < 0) return fail(current, `State '${args.name}' not found`);

  // Renames have to be applied across initialState and any transition
  // targets so the graph stays consistent.
  const updates = args.updates ?? {};
  for (const key of ['name', 'type'] as const) {
    if (updates[key] === null) return fail(current, `Cannot remove '${key}' from state '${args.name}'`);
  }
  const newName = typeof updates.name === 'string' ? updates.name.trim() : args.name;
  if (!newName) return fail(current, `Cannot rename '${args.name}' to a blank name`);
  if (newName !== args.name) {
    if (next.states.some((s) => s.name === newName)) {
      return fail(current, `Cannot rename to '${newName}': state already exists`);
    }
    if (next.initialState === args.name) next.initialState = newName;
    for (const s of next.states) {
      const sa = s as unknown as Record<string, unknown>;
      if (sa.errorTransition === args.name) sa.errorTransition = newName;
      if (Array.isArray((s as { transitions?: TransitionConfig[] }).transitions)) {
        for (const t of (s as { transitions: TransitionConfig[] }).transitions) {
          if (t.target === args.name) t.target = newName;
        }
      }
      if (s.type === 'Foreach') {
        if (s.repeatTransition === args.name) s.repeatTransition = newName;
        if (s.finishTransition === args.name) s.finishTransition = newName;
      }
      if (s.type === 'HumanInTheLoop' && Array.isArray(s.options)) {
        for (const o of s.options) {
          if (o.transition === args.name) o.transition = newName;
        }
      }
      if (hasTargetState(s) && s.targetState === args.name) s.targetState = newName;
    }
  }
  // A field left out is kept; a field set to null is removed (merge-updates).
  next.states[idx] = ensureDefaults({ ...applyRecordUpdates(next.states[idx], updates as RecordUpdates<StateConfig>), name: newName } as StateConfig);
  return ok(next, `Updated state '${newName}'`);
}

export function deleteState(current: StateGraphConfig, args: { name: string }): EditResult {
  const next = clone(current);
  const idx = next.states.findIndex((s) => s.name === args.name);
  if (idx < 0) return fail(current, `State '${args.name}' not found`);
  next.states.splice(idx, 1);
  // Strip dangling references so the graph stays valid.
  for (const s of next.states) {
    const sa = s as unknown as Record<string, unknown>;
    if (sa.errorTransition === args.name) delete sa.errorTransition;
    if (Array.isArray((s as { transitions?: TransitionConfig[] }).transitions)) {
      (s as { transitions: TransitionConfig[] }).transitions = (
        s as { transitions: TransitionConfig[] }
      ).transitions.filter((t) => t.target !== args.name);
    }
    if (s.type === 'Foreach') {
      if (s.repeatTransition === args.name) s.repeatTransition = '';
      if (s.finishTransition === args.name) s.finishTransition = '';
    }
    if (s.type === 'HumanInTheLoop' && Array.isArray(s.options)) {
      s.options = s.options.filter((o) => o.transition !== args.name);
    }
    if (hasTargetState(s) && s.targetState === args.name) s.targetState = '';
  }
  if (next.initialState === args.name) {
    next.initialState = next.states[0]?.name ?? '';
  }
  return ok(next, `Deleted state '${args.name}'`);
}

export function addTransition(
  current: StateGraphConfig,
  args: {
    fromState: string;
    transition: TransitionConfig | HumanOption;
    /** Used for Foreach; "repeat" or "finish". Ignored for other state types. */
    foreachSlot?: 'repeat' | 'finish';
  },
): EditResult {
  const next = clone(current);
  const state = findState(next, args.fromState);
  if (!state) return fail(current, `State '${args.fromState}' not found`);
  const t = args.transition as TransitionConfig & HumanOption;
  if (!t || typeof t !== 'object') return fail(current, 'transition is required and must be an object');
  // A HumanInTheLoop option names its target `transition`; `target` is accepted on every state.
  const target = (typeof t.target === 'string' ? t.target.trim() : '') ||
    (state.type === 'HumanInTheLoop' ? normalizeHumanOption(t).transition.trim() : '');
  if (!target) {
    return fail(current, state.type === 'HumanInTheLoop' ? 'transition.transition (or target) is required' : 'transition.target is required');
  }
  if (!findState(next, target)) {
    return fail(current, `Target state '${target}' does not exist`);
  }
  const named = state.type === 'SimpleTask' || state.type === 'Decision' || state.type === 'HumanInTheLoop';
  const name = typeof t.name === 'string' ? t.name.trim() : '';
  if (named && !name && !(state.type === 'HumanInTheLoop' && t.label)) {
    return fail(current, 'transition.name is required');
  }

  switch (state.type) {
    case 'SimpleTask':
    case 'Decision': {
      state.transitions = state.transitions ?? [];
      if (state.transitions.some((tt) => tt.name === t.name)) {
        return fail(current, `Transition '${t.name}' already exists on '${state.name}'`);
      }
      state.transitions.push({
        name,
        target,
        description: t.description,
        llmVisible: t.llmVisible,
        condition: t.condition,
        parameterMappings: t.parameterMappings as Record<string, string> | undefined,
        record: t.record,
      });
      break;
    }
    case 'HumanInTheLoop': {
      state.options = state.options ?? [];
      const optionName = name || t.label;
      if (state.options.some((o) => o.name === optionName)) {
        return fail(current, `Option '${optionName}' already exists on '${state.name}'`);
      }
      state.options.push({
        name: optionName,
        label: t.label ?? optionName,
        description: t.description,
        transition: target,
        requiredParams: t.requiredParams,
        parameterMappings: t.parameterMappings as Record<string, string> | undefined,
      });
      break;
    }
    case 'Foreach': {
      const slot = args.foreachSlot ?? 'repeat';
      if (slot === 'repeat') state.repeatTransition = target;
      else state.finishTransition = target;
      break;
    }
    case 'Operation':
    case 'Subagent':
    case 'ParallelSubagents': {
      state.targetState = target;
      break;
    }
    case 'End':
      return fail(current, 'End states cannot have outgoing transitions');
  }
  return ok(next, `Added transition on '${state.name}'`);
}

export function updateTransition(
  current: StateGraphConfig,
  args: { fromState: string; transitionName: string; updates: Partial<TransitionConfig & HumanOption> },
): EditResult {
  const next = clone(current);
  const state = findState(next, args.fromState);
  if (!state) return fail(current, `State '${args.fromState}' not found`);
  const u = { ...(args.updates ?? {}) };
  // A HumanInTheLoop option's target is its `transition`; either spelling works.
  if (state.type === 'HumanInTheLoop' && u.target === undefined && typeof u.transition === 'string') {
    u.target = u.transition;
  }
  delete (u as { transition?: unknown }).transition;
  if (u.target !== undefined) {
    if (typeof u.target !== 'string' || !u.target.trim()) {
      return fail(current, 'updates.target cannot be blank; use delete_transition to remove the edge');
    }
    u.target = u.target.trim();
    if (!findState(next, u.target)) return fail(current, `Target state '${u.target}' does not exist`);
  }
  if (u.name !== undefined) {
    if (typeof u.name !== 'string' || !u.name.trim()) return fail(current, 'updates.name cannot be blank');
    u.name = u.name.trim();
  }
  switch (state.type) {
    case 'SimpleTask':
    case 'Decision': {
      const transitions = state.transitions ?? [];
      const t = transitions.find((tt) => tt.name === args.transitionName);
      if (!t) return fail(current, `Transition '${args.transitionName}' not found`);
      if (u.name && u.name !== t.name && transitions.some((tt) => tt.name === u.name)) {
        return fail(current, `Transition '${u.name}' already exists on '${state.name}'`);
      }
      Object.assign(t, u);
      break;
    }
    case 'HumanInTheLoop': {
      const options = state.options ?? [];
      const o = options.find((oo) => oo.name === args.transitionName);
      if (!o) return fail(current, `Option '${args.transitionName}' not found`);
      if (u.name && u.name !== o.name) {
        if (options.some((oo) => oo.name === u.name)) {
          return fail(current, `Option '${u.name}' already exists on '${state.name}'`);
        }
        o.name = u.name;
      }
      if (u.target) o.transition = u.target;
      if (u.label) o.label = u.label;
      if (u.description !== undefined) o.description = u.description;
      if (u.parameterMappings) o.parameterMappings = u.parameterMappings as Record<string, string>;
      if (u.requiredParams) o.requiredParams = u.requiredParams;
      break;
    }
    default:
      return fail(current, `Cannot update transitions by name on a ${state.type} state — use update_state instead`);
  }
  return ok(next, `Updated transition '${args.transitionName}' on '${state.name}'`);
}

export function deleteTransition(
  current: StateGraphConfig,
  args: { fromState: string; transitionName: string },
): EditResult {
  const next = clone(current);
  const state = findState(next, args.fromState);
  if (!state) return fail(current, `State '${args.fromState}' not found`);
  switch (state.type) {
    case 'SimpleTask':
    case 'Decision': {
      const before = state.transitions?.length ?? 0;
      state.transitions = (state.transitions ?? []).filter((t) => t.name !== args.transitionName);
      if ((state.transitions?.length ?? 0) === before) {
        return fail(current, `Transition '${args.transitionName}' not found`);
      }
      break;
    }
    case 'HumanInTheLoop': {
      const before = state.options?.length ?? 0;
      state.options = (state.options ?? []).filter((o) => o.name !== args.transitionName);
      if ((state.options?.length ?? 0) === before) {
        return fail(current, `Option '${args.transitionName}' not found`);
      }
      break;
    }
    default:
      return fail(current, `Cannot delete transitions by name on a ${state.type} state — use update_state instead`);
  }
  return ok(next, `Deleted transition '${args.transitionName}' on '${state.name}'`);
}

export function setInitialState(current: StateGraphConfig, args: { name: string }): EditResult {
  if (!findState(current, args.name)) {
    return fail(current, `State '${args.name}' does not exist`);
  }
  const next = clone(current);
  next.initialState = args.name;
  return ok(next, `Initial state set to '${args.name}'`);
}

/** The top-level fields `set_workflow_metadata` may change; states and the initial state have tools of their own. */
const METADATA_FIELDS = [
  'name', 'description', 'version', 'tags', 'allowTrustedExpressions', 'defaultHistoryMode', 'maxIterations',
  'timeout', 'metadata', 'inputParameters', 'outputParameters', 'delegates', 'iterative', 'descriptiveModeDefault',
  'persistentMemory', 'defaultParams',
] as const;

type MetadataUpdate = Partial<Pick<StateGraphConfig, (typeof METADATA_FIELDS)[number]>>;

export function setWorkflowMetadata(current: StateGraphConfig, args: MetadataUpdate): EditResult {
  const input = (args && typeof args === 'object' ? args : {}) as Record<string, unknown>;
  const unknown = Object.keys(input).filter(
    (key) => input[key] !== undefined && !(METADATA_FIELDS as readonly string[]).includes(key),
  );
  if (unknown.length > 0) {
    return fail(
      current,
      `set_workflow_metadata cannot set ${unknown.map((k) => `"${k}"`).join(', ')}; it sets ${METADATA_FIELDS.join(', ')}. ` +
        'States, transitions and the initial state have their own tools.',
    );
  }
  const next = clone(current);
  const target = next as unknown as Record<string, unknown>;
  for (const key of METADATA_FIELDS) {
    if (input[key] === undefined) continue;
    if (key === 'inputParameters' || key === 'outputParameters') {
      const validated = validateParamArray(input[key]);
      if (typeof validated === 'string') return fail(current, `${key}: ${validated}`);
      target[key] = validated;
    } else {
      target[key] = input[key];
    }
  }
  return ok(next, 'Workflow metadata updated');
}

/**
 * Set (or clear) a state's `errorTransition` — the runtime's error-recovery
 * edge. When a state records an error, the machine jumps here with TOP
 * priority (before the LLM-requested / conditional / default transitions).
 * Available on every state type. Pass an empty `target` to clear.
 *
 * This is a first-class, validated alternative to poking `errorTransition`
 * through `update_state`'s freeform `updates` object (which skips the
 * target-exists check below).
 */
export function setErrorTransition(
  current: StateGraphConfig,
  args: { fromState: string; target: string },
): EditResult {
  const next = clone(current);
  const state = findState(next, args.fromState);
  if (!state) return fail(current, `State '${args.fromState}' not found`);
  const target = typeof args.target === 'string' ? args.target.trim() : '';
  if (target && !findState(next, target)) {
    return fail(current, `Target state '${target}' does not exist`);
  }
  const sa = state as unknown as Record<string, unknown>;
  if (target) {
    sa.errorTransition = target;
    return ok(next, `Set error transition on '${state.name}' → '${target}'`);
  }
  delete sa.errorTransition;
  return ok(next, `Cleared error transition on '${state.name}'`);
}

/**
 * Replace the entire `inputParameters` declaration on the workflow.
 * Pass an empty array to clear; pass undefined to leave untouched.
 * Validates each entry has a name + valid type before committing.
 */
export function setInputParameters(
  current: StateGraphConfig,
  args: { parameters: WorkflowParameter[] },
): EditResult {
  const validated = validateParamArray(args?.parameters);
  if (typeof validated === 'string') return fail(current, validated);
  const next = clone(current);
  next.inputParameters = validated;
  return ok(next, `Set ${validated.length} input parameter(s)`);
}

/**
 * Replace the entire `outputParameters` declaration on the workflow.
 * Same shape and validation as setInputParameters.
 */
export function setOutputParameters(
  current: StateGraphConfig,
  args: { parameters: WorkflowParameter[] },
): EditResult {
  const validated = validateParamArray(args?.parameters);
  if (typeof validated === 'string') return fail(current, validated);
  const next = clone(current);
  next.outputParameters = validated;
  return ok(next, `Set ${validated.length} output parameter(s)`);
}

const PARAM_TYPE_LIST = ['string', 'number', 'boolean', 'object', 'array', 'connection', 'projectDirectory'] as const;
const PARAM_TYPES = new Set<string>(PARAM_TYPE_LIST);
const PARAM_TYPE_TEXT = PARAM_TYPE_LIST.join('|');

function validateParamArray(input: unknown): WorkflowParameter[] | string {
  if (!Array.isArray(input)) return 'parameters must be an array';
  const seen = new Set<string>();
  const out: WorkflowParameter[] = [];
  for (const raw of input) {
    if (!raw || typeof raw !== 'object') return 'each parameter must be an object';
    const p = raw as Record<string, unknown>;
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!name) return 'parameter.name is required';
    if (seen.has(name)) return `Duplicate parameter name: ${name}`;
    seen.add(name);
    const type = typeof p.type === 'string' ? p.type : '';
    if (!PARAM_TYPES.has(type)) {
      return `parameter '${name}': type must be one of ${PARAM_TYPE_TEXT} (got '${type}')`;
    }
    const entry: WorkflowParameter = {
      name,
      type: type as WorkflowParameter['type'],
    };
    if (typeof p.description === 'string') entry.description = p.description;
    if (typeof p.required === 'boolean') entry.required = p.required;
    if ('defaultValue' in p) entry.defaultValue = p.defaultValue;
    if (typeof p.multiline === 'boolean') entry.multiline = p.multiline;
    if (Array.isArray(p.enum)) {
      if (!p.enum.every((v) => typeof v === 'string' || typeof v === 'number')) {
        return `parameter '${name}': enum must be a list of strings or numbers`;
      }
      entry.enum = p.enum as (string | number)[];
    }
    if (typeof p.label === 'string') entry.label = p.label;
    if (typeof p.placeholder === 'string') entry.placeholder = p.placeholder;
    out.push(entry);
  }
  return out;
}

export interface ToolDescriptor {
  name: string;
  description: string;
  parameters: Array<{ name: string; type: string; description: string; required: boolean }>;
}

/**
 * Compact descriptors — used by the editor session to materialise these
 * functions as LLM tools. The `parameters.type` strings are kept loose
 * because the underlying JSON is the source of truth and the LLM has
 * the schema in the system prompt.
 */
export const TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: 'add_state',
    description: 'Append a new state to the workflow. The state must have a unique name and a known type. The `state` object accepts every field for its type (see `update_state` for the per-type field list).',
    parameters: [
      { name: 'state', type: 'object', description: 'StateConfig payload. Always: type, name, description. Plus per type — SimpleTask: prompt, abilities[], transitions[]. Decision: mode("auto"|"manual"), decisionProvider (auto) | decisionPrompt+abilities (manual), transitions[]. Foreach: collectionProvider, iteratorParam, indexParam?, repeatTransition, finishTransition. HumanInTheLoop: prompt, options[], defaultOption?, notifications?, conversationId?, mode?("select"|"form"), cacheResponses?. Operation: prompt, requiredTransition, requiredParams[], targetState, abilities?. Subagent: workflowId, inputMappings?, returnParams?, outputMappings?, connectionId?, targetState. ParallelSubagents: agents[] (each {label, prompt, outputKey, abilities?, connectionId?, optional?}), targetState, maxChildIterations?. End: outputParams?, successMessage?. Any state also: historyMode?("clear"|"retain"), errorTransition? (prefer set_error_transition).', required: true },
      { name: 'setAsInitial', type: 'boolean', description: 'Mark this state as the initial state', required: false },
    ],
  },
  {
    name: 'update_state',
    description: 'Patch an existing state by merging `updates` into it. Renames cascade across initialState and any transition targets. Use this to set any per-type field that lacks a dedicated tool.',
    parameters: [
      { name: 'name', type: 'string', description: 'Current name of the state to modify', required: true },
      { name: 'updates', type: 'object', description: 'Partial StateConfig fields to merge in; a field left out is kept, a field set to null is removed. Settable fields by type — SimpleTask: prompt, abilities[], transitions[]. Decision: mode, decisionProvider, decisionPrompt, abilities[], transitions[]. Foreach: collectionProvider, iteratorParam, indexParam, repeatTransition, finishTransition. HumanInTheLoop: prompt, options[], defaultOption, notifications[], conversationId, mode, cacheResponses. Operation: prompt, requiredTransition, requiredParams[], targetState, abilities[]. Subagent: workflowId, inputMappings, returnParams[], outputMappings, connectionId, targetState. ParallelSubagents: agents[], targetState, maxChildIterations. End: outputParams[], successMessage. Any state: historyMode("clear"|"retain"), errorTransition (or use set_error_transition). NOTE: per-state `timeout` only applies to HumanInTheLoop; `maxRetries`/`spawnConfig` are not honored by the runtime — do not set them.', required: true },
    ],
  },
  {
    name: 'delete_state',
    description: 'Remove a state. Dangling transitions in other states are stripped automatically.',
    parameters: [
      { name: 'name', type: 'string', description: 'Name of the state to remove', required: true },
    ],
  },
  {
    name: 'add_transition',
    description: 'Add an outgoing transition to a state. For Foreach states pass foreachSlot=repeat|finish; Operation/Subagent/ParallelSubagents set targetState.',
    parameters: [
      { name: 'fromState', type: 'string', description: 'Source state name', required: true },
      { name: 'transition', type: 'object', description: 'Transition payload — { name, target, description?, llmVisible?, condition?, parameterMappings?, record? } where record:{ conversationId, role?("user"|"agent") } captures a message into a named bucket that survives historyMode:"clear". For HumanInTheLoop pass HumanOption fields { name, label, transition(target), description?, requiredParams?, parameterMappings? } where requiredParams are typed input fields { name, type("string"|"number"|"boolean"|"text"), label, placeholder?, required?, defaultValue? }.', required: true },
      { name: 'foreachSlot', type: 'string', description: 'For Foreach states only: "repeat" or "finish"', required: false },
    ],
  },
  {
    name: 'update_transition',
    description: 'Patch an outgoing transition on a SimpleTask, Decision, or HumanInTheLoop state.',
    parameters: [
      { name: 'fromState', type: 'string', description: 'Source state name', required: true },
      { name: 'transitionName', type: 'string', description: 'Name of the transition to modify', required: true },
      { name: 'updates', type: 'object', description: 'Fields to merge into the transition', required: true },
    ],
  },
  {
    name: 'delete_transition',
    description: 'Remove a named transition from a SimpleTask, Decision, or HumanInTheLoop state.',
    parameters: [
      { name: 'fromState', type: 'string', description: 'Source state name', required: true },
      { name: 'transitionName', type: 'string', description: 'Name of the transition to remove', required: true },
    ],
  },
  {
    name: 'set_initial_state',
    description: 'Choose which state the workflow should start from.',
    parameters: [
      { name: 'name', type: 'string', description: 'Name of an existing state', required: true },
    ],
  },
  {
    name: 'set_error_transition',
    description: 'Set (or clear) a state\'s error-recovery edge. On a recorded error the runtime jumps here with TOP priority — before the normal/conditional/default transitions — and the target can read the error text as ${__error} in its prompt. Works on every state type. This is the answer to "recover/retry on failure" (NOT maxRetries, which the runtime ignores). Pass an empty target to clear. The target is validated to exist.',
    parameters: [
      { name: 'fromState', type: 'string', description: 'State whose error edge to set', required: true },
      { name: 'target', type: 'string', description: 'Existing state to jump to on error (empty string clears)', required: true },
    ],
  },
  {
    name: 'set_workflow_metadata',
    description: 'Update top-level workflow fields (name, description, version, tags, etc.).',
    parameters: [
      { name: 'name', type: 'string', description: 'Workflow name', required: false },
      { name: 'description', type: 'string', description: 'Workflow description', required: false },
      { name: 'version', type: 'string', description: 'Semver string', required: false },
      { name: 'tags', type: 'array', description: 'Tag strings', required: false },
      { name: 'allowTrustedExpressions', type: 'boolean', description: 'Allow trusted:true expression/decision providers to run with full Node access. Required whenever any provider sets trusted:true (untrusted expressions already have JSON/Math/Array — they do NOT need this).', required: false },
      { name: 'defaultHistoryMode', type: 'string', description: 'Default LLM-history mode for states: clear | retain', required: false },
      { name: 'maxIterations', type: 'number', description: 'The run budget — max state/LLM steps before the run stops (default 100). This is the ONLY run bound (the global `timeout` field is not enforced). Each Foreach item consumes iterations, so raise this for large collections.', required: false },
      { name: 'delegates', type: 'array', description: 'Whitelist of child-workflow ids (filename stems under ~/.synagent/workflows/) the LLM may invoke via the delegate() tool. Required to make the skill:delegate ability usable.', required: false },
      { name: 'metadata', type: 'object', description: 'Additional metadata bag', required: false },
      { name: 'inputParameters', type: 'array', description: `Declared workflow inputs — array of { name, type: ${PARAM_TYPE_TEXT}, description?, required?, defaultValue?, multiline?, enum?, label?, placeholder? }. Pass [] to clear. Use set_input_parameters to manage these in isolation.`, required: false },
      { name: 'outputParameters', type: 'array', description: 'Declared workflow outputs — same shape as inputParameters. End states pick a subset via their outputParams filter.', required: false },
    ],
  },
  {
    name: 'set_input_parameters',
    description: 'Replace the declared input-parameters array. These define what callers (test-run form, CLI runner, Subagent host) MUST or MAY supply when starting the workflow — they are NOT auto-extracted from prompt placeholders. Use this when you want to expose explicit inputs and stop the runner from guessing from `${...}` references.',
    parameters: [
      { name: 'parameters', type: 'array', description: `Array of WorkflowParameter — each: { name, type: ${PARAM_TYPE_TEXT}, description?, required?, defaultValue?, multiline?, enum?, label?, placeholder? }. Use type "connection" for a param holding a connection id — runners render it as a picker of the available connections; use "projectDirectory" for the working-directory param — runners render a directory picker and fill it from the caller's project directory. enum (a list of values) makes runners offer exactly those values. Pass [] to clear declarations and revert to template-extraction behaviour.`, required: true },
    ],
  },
  {
    name: 'set_output_parameters',
    description: 'Replace the declared output-parameters array. These define what the workflow promises to populate before reaching an End state. End states still control which subset to actually emit via their per-state outputParams filter.',
    parameters: [
      { name: 'parameters', type: 'array', description: 'Array of WorkflowParameter — same shape as set_input_parameters. Pass [] to clear.', required: true },
    ],
  },
];

export type EditFn = (current: StateGraphConfig, args: any) => EditResult;

export const EDIT_FUNCTIONS: Record<string, EditFn> = {
  add_state: (c, a) => addState(c, a),
  update_state: (c, a) => updateState(c, a),
  delete_state: (c, a) => deleteState(c, a),
  add_transition: (c, a) => addTransition(c, a),
  update_transition: (c, a) => updateTransition(c, a),
  delete_transition: (c, a) => deleteTransition(c, a),
  set_initial_state: (c, a) => setInitialState(c, a),
  set_error_transition: (c, a) => setErrorTransition(c, a),
  set_workflow_metadata: (c, a) => setWorkflowMetadata(c, a),
  set_input_parameters: (c, a) => setInputParameters(c, a),
  set_output_parameters: (c, a) => setOutputParameters(c, a),
};

// ---------------------------------------------------------------------------
// Graph traversal helpers (used by view tools and dangling-state detection)
// ---------------------------------------------------------------------------

/**
 * GraphViz DOT representation of the workflow. Useful in the TUI editor
 * (`/dot` command) and anywhere else a static rendering is needed. Each
 * state becomes a node coloured by type; each transition becomes a
 * labelled directed edge. The initial state gets a bold border. Pipe
 * the output to `dot -Tsvg -o graph.svg` (or `xdot`) to view.
 */
export function buildGraphDot(config: StateGraphConfig): string {
  const safe = (id: string) => `"${id.replace(/"/g, '\\"')}"`;
  const escapeLabel = (s: string) =>
    s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
  const lines: string[] = [];
  const graphId = (config.name || 'workflow').replace(/[^a-zA-Z0-9_]/g, '_') || 'workflow';
  lines.push(`digraph ${graphId} {`);
  lines.push('  rankdir=LR;');
  lines.push('  node [shape=box, style="rounded,filled", fontname="sans-serif"];');
  lines.push('  edge [fontname="sans-serif", fontsize=10];');
  lines.push(`  labelloc=t; label=${safe(config.name ?? 'workflow')};`);
  for (const state of config.states ?? []) {
    const type = (state as unknown as { type: string }).type ?? 'SimpleTask';
    const fill = (STATE_TYPE_COLORS as Record<string, string>)[type] ?? '#cbd5e0';
    const isInitial = state.name === config.initialState;
    const penwidth = isInitial ? 3 : 1;
    const label = `${state.name}\\n[${type}]${isInitial ? '\\n(initial)' : ''}`;
    lines.push(
      `  ${safe(state.name)} [label="${escapeLabel(label)}", fillcolor="${fill}", penwidth=${penwidth}];`,
    );
  }
  for (const state of config.states ?? []) {
    for (const edge of getOutgoingEdges(state)) {
      const isError = edge.source === 'errorTransition';
      const style = isError ? ', style=dashed, color="#e53e3e"' : '';
      lines.push(
        `  ${safe(state.name)} -> ${safe(edge.target)} [label="${escapeLabel(edge.label)}"${style}];`,
      );
    }
  }
  lines.push('}');
  return lines.join('\n');
}

/**
 * Compact graph outline: state list (name + type) plus a single edge list,
 * no prompts/abilities/parameters. For LLM context refreshes between edits.
 */
export function buildGraphOutline(config: StateGraphConfig): {
  name: string;
  initialState: string;
  states: Array<{ name: string; type: string; isInitial: boolean; isTerminal: boolean }>;
  edges: Array<{ from: string; to: string; label: string }>;
} {
  const states = (config.states ?? []).map((s) => ({
    name: s.name,
    type: (s as unknown as { type: string }).type,
    isInitial: s.name === config.initialState,
    isTerminal: getOutgoingEdges(s).length === 0,
  }));
  const edges: Array<{ from: string; to: string; label: string }> = [];
  for (const s of config.states ?? []) {
    for (const e of getOutgoingEdges(s)) {
      edges.push({ from: s.name, to: e.target, label: e.label });
    }
  }
  return {
    name: config.name,
    initialState: config.initialState,
    states,
    edges,
  };
}

/**
 * Find states unreachable from `initialState` via any outgoing edge. These
 * are the typical "dangling" states the LLM forgets to wire up after a
 * rename/restructure. Excludes the initial state itself even if it has no
 * incoming edges (which is normal). States that don't exist are silently
 * skipped — broken refs are surfaced by the regular validate() step.
 */
export function findDanglingStates(config: StateGraphConfig): string[] {
  if (!config?.initialState || !Array.isArray(config.states) || config.states.length === 0) {
    return [];
  }
  const known = new Set(config.states.map((s) => s.name));
  if (!known.has(config.initialState)) return [];
  const reachable = new Set<string>();
  const stack = [config.initialState];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (reachable.has(cur)) continue;
    reachable.add(cur);
    const state = config.states.find((s) => s.name === cur);
    if (!state) continue;
    for (const edge of getOutgoingEdges(state)) {
      if (known.has(edge.target) && !reachable.has(edge.target)) {
        stack.push(edge.target);
      }
    }
  }
  return config.states.map((s) => s.name).filter((n) => !reachable.has(n));
}

// ---------------------------------------------------------------------------
// Read-only view tools (separate from edit tools — no draft mutation, no
// graph_updated broadcast). Returned strings are JSON for the LLM to read.
// ---------------------------------------------------------------------------

export const VIEW_TOOL_DESCRIPTORS: ToolDescriptor[] = [
  {
    name: 'view_graph_outline',
    description:
      'Return a compact outline of the current draft: state names + types and a flat list of edges (from → to with the transition label). Use this to refresh your understanding of the graph instead of relying on memory or reconstructing it after edits.',
    parameters: [],
  },
  {
    name: 'view_state',
    description:
      'Return the full StateConfig JSON for a single state (prompt, abilities, transitions, mode, providers, etc.). Cheaper than asking the user to paste the workflow JSON.',
    parameters: [
      { name: 'name', type: 'string', description: 'Name of the state to inspect', required: true },
    ],
  },
  {
    name: 'view_transition',
    description:
      'Return the full configuration of a single outgoing transition (or HumanInTheLoop option) from a state. Looks up by transition/option name.',
    parameters: [
      { name: 'fromState', type: 'string', description: 'Source state name', required: true },
      { name: 'transitionName', type: 'string', description: 'Transition or option name', required: true },
    ],
  },
];

export type ViewFn = (current: StateGraphConfig, args: any) => string;

export const VIEW_FUNCTIONS: Record<string, ViewFn> = {
  view_graph_outline: (config) => JSON.stringify(buildGraphOutline(config), null, 2),
  view_state: (config, args: { name: string }) => {
    const state = findState(config, args?.name);
    if (!state) return JSON.stringify({ error: `State '${args?.name}' not found` });
    return JSON.stringify(state, null, 2);
  },
  view_transition: (config, args: { fromState: string; transitionName: string }) => {
    const state = findState(config, args?.fromState);
    if (!state) return JSON.stringify({ error: `State '${args?.fromState}' not found` });
    const sa = state as unknown as Record<string, unknown>;
    const transitions = sa.transitions as TransitionConfig[] | undefined;
    if (Array.isArray(transitions)) {
      const t = transitions.find((tr) => tr.name === args.transitionName);
      if (t) return JSON.stringify(t, null, 2);
    }
    if (state.type === 'HumanInTheLoop' && Array.isArray(state.options)) {
      const opt = (state.options as HumanOption[]).find(
        (o) => o.name === args.transitionName || o.label === args.transitionName,
      );
      if (opt) return JSON.stringify(opt, null, 2);
    }
    if (state.type === 'Foreach') {
      if (args.transitionName === 'repeat') {
        return JSON.stringify({
          slot: 'repeatTransition',
          target: (state as unknown as { repeatTransition?: string }).repeatTransition ?? null,
        });
      }
      if (args.transitionName === 'finish') {
        return JSON.stringify({
          slot: 'finishTransition',
          target: (state as unknown as { finishTransition?: string }).finishTransition ?? null,
        });
      }
    }
    if (hasTargetState(state) && args.transitionName === 'complete') {
      return JSON.stringify({
        slot: 'targetState',
        target: (state as unknown as { targetState?: string }).targetState ?? null,
      });
    }
    return JSON.stringify({
      error: `Transition '${args.transitionName}' not found on state '${args.fromState}'`,
    });
  },
};
