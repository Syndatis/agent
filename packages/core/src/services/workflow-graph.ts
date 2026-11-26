/**
 * Reading a workflow graph's edges, and how a drawn graph colours its states.
 * Kept apart from the edit tools so the validator (WorkflowService) can use it
 * without importing the editor, which imports the validator. Type imports
 * only, so the desktop's graph view imports it in the browser.
 */

import type {
  HumanOption,
  OperationStateConfig,
  ParallelSubagentsStateConfig,
  StateConfig,
  StateType,
  SubagentStateConfig,
  TransitionConfig,
} from '../types/state-machine.js';

export interface OutgoingEdge {
  target: string;
  /** Human-friendly label: transition name, "repeat"/"finish", "complete", "<option>". */
  label: string;
  /** Where this edge lives on the state config (for view_transition lookup). */
  source: 'transition' | 'option' | 'foreachRepeat' | 'foreachFinish' | 'targetState' | 'errorTransition';
}

/**
 * The state types whose one exit is `targetState`. Every place that follows
 * or rewrites edges goes through this, so a new type of that kind is added
 * in one place.
 */
export function hasTargetState(
  state: StateConfig,
): state is OperationStateConfig | SubagentStateConfig | ParallelSubagentsStateConfig {
  return state.type === 'Operation' || state.type === 'Subagent' || state.type === 'ParallelSubagents';
}

/**
 * A HumanInTheLoop option's target and name, read the loose ways a model
 * writes them: `target` for `transition`, `label` for a missing `name`.
 * Each is '' when neither spelling is there.
 */
export function normalizeHumanOption(option: unknown): { transition: string; name: string } {
  const o = (option && typeof option === 'object' ? option : {}) as Record<string, unknown>;
  const text = (v: unknown): string => (typeof v === 'string' && v.length > 0 ? v : '');
  return {
    transition: text(o.transition) || text(o.target),
    name: text(o.name) || text(o.label),
  };
}

export function getOutgoingEdges(state: StateConfig): OutgoingEdge[] {
  const edges: OutgoingEdge[] = [];
  const sa = state as unknown as Record<string, unknown>;
  const transitions = sa.transitions as TransitionConfig[] | undefined;
  if (Array.isArray(transitions)) {
    for (const t of transitions) {
      if (t?.target) edges.push({ target: t.target, label: t.name ?? t.target, source: 'transition' });
    }
  }
  if (state.type === 'HumanInTheLoop' && Array.isArray(state.options)) {
    for (const opt of state.options as HumanOption[]) {
      if (opt?.transition) edges.push({ target: opt.transition, label: opt.name ?? opt.label ?? opt.transition, source: 'option' });
    }
  }
  if (state.type === 'Foreach') {
    const repeat = (state as unknown as { repeatTransition?: string }).repeatTransition;
    const finish = (state as unknown as { finishTransition?: string }).finishTransition;
    if (repeat) edges.push({ target: repeat, label: 'repeat', source: 'foreachRepeat' });
    if (finish) edges.push({ target: finish, label: 'finish', source: 'foreachFinish' });
  }
  if (hasTargetState(state) && state.targetState) {
    edges.push({ target: state.targetState, label: 'complete', source: 'targetState' });
  }
  const errorTransition = sa.errorTransition as string | undefined;
  if (errorTransition) edges.push({ target: errorTransition, label: 'error', source: 'errorTransition' });
  return edges;
}

/** Each state type's colour in a drawn graph (the editor's view and `buildGraphDot`). */
export const STATE_TYPE_COLORS: Readonly<Record<StateType, string>> = {
  SimpleTask: '#4299e1',
  Foreach: '#9f7aea',
  Decision: '#f6ad55',
  HumanInTheLoop: '#48bb78',
  Operation: '#ed64a6',
  Subagent: '#7c5fc2',
  ParallelSubagents: '#5a67d8',
  End: '#fc8181',
};
