/**
 * Validation for AD-HOC (inline) workflow definitions.
 *
 * An ad-hoc workflow is a `StateGraphConfig` a chat/coder/orchestrator
 * agent writes inline and hands to the `run_adhoc_workflow` tool. Nothing
 * about it is persisted, so the tool is the only gate between a
 * model-authored JSON blob and the workflow runtime — and the runtime's
 * own guards throw at construction time (`StateBasedAgentFactory`), which
 * is a poor way for a model to learn it wrote a broken graph.
 *
 * Three layers run here, cheapest first:
 *
 *  1. `WorkflowService.validate` — the shape linter (names, types,
 *     HumanInTheLoop options, an End state somewhere).
 *  2. `findDanglingStates` — reachability from `initialState` (the factory
 *     throws on unreachable states; better to report than crash).
 *  3. `validateTermination` — the check NOTHING else in the codebase does:
 *     every state must have a path to an End state, and no non-End state
 *     may be a dead end. Without it, a graph whose only reachable states
 *     form a cycle passes every existing check and runs until
 *     `maxIterations` kills it.
 *
 * The result is a static over-approximation: a `Decision` in `manual`
 * mode or an LLM-chosen transition is "reachable" in the graph sense but
 * not guaranteed at runtime. `maxIterations` remains the real backstop.
 */

import type { StateGraphConfig } from '../types/state-machine.js';

import {
  findDanglingStates,
  getOutgoingEdges,
  normalizeStateGraphConfig,
} from './WorkflowEditTools.js';
import { WorkflowService } from './WorkflowService.js';

/** The persona that validates and repairs ad-hoc definitions before a run. */
export const ADHOC_WORKFLOW_PERSONA_ID = 'adhoc-workflow-runner';

export interface AdhocWorkflowValidation {
  ok: boolean;
  /** Blocking problems — the definition must not run. */
  issues: string[];
  /** Non-blocking observations worth passing back to the caller. */
  warnings: string[];
  /** The normalized config (description backfilled), when parsing got that far. */
  config?: StateGraphConfig;
}

/**
 * States from which no End state is reachable, plus non-End states with no
 * outgoing edges at all. Both are non-terminating paths.
 */
export function validateTermination(config: StateGraphConfig): string[] {
  const issues: string[] = [];
  const byName = new Map(config.states.map((s) => [s.name, s]));
  const ends = config.states.filter((s) => s.type === 'End');
  if (ends.length === 0) {
    issues.push('The workflow has no End state, so it can never terminate cleanly.');
    return issues;
  }

  // Reverse adjacency over the canonical edge extractor (transitions, HITL
  // options, Foreach repeat/finish, Operation/Subagent targetState,
  // errorTransition), skipping targets that do not exist — dangling refs
  // are reported by the other layers.
  const reverse = new Map<string, string[]>();
  for (const s of config.states) {
    for (const edge of getOutgoingEdges(s)) {
      if (!byName.has(edge.target)) continue;
      const list = reverse.get(edge.target) ?? [];
      list.push(s.name);
      reverse.set(edge.target, list);
    }
  }

  const canReachEnd = new Set<string>(ends.map((e) => e.name));
  const stack = [...canReachEnd];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const prev of reverse.get(cur) ?? []) {
      if (!canReachEnd.has(prev)) {
        canReachEnd.add(prev);
        stack.push(prev);
      }
    }
  }

  for (const s of config.states) {
    if (s.type === 'End') continue;
    const edges = getOutgoingEdges(s);
    if (edges.length === 0) {
      issues.push(
        `State '${s.name}' (${s.type}) has no outgoing transitions and is not an End state — the workflow dead-ends there.`,
      );
    } else if (!canReachEnd.has(s.name)) {
      issues.push(
        `State '${s.name}' (${s.type}) has no path to any End state — the workflow cannot terminate through it.`,
      );
    }
  }
  return issues;
}

/** Whether the definition contains a HumanInTheLoop state. */
export function containsHumanInTheLoop(config: StateGraphConfig): boolean {
  return config.states.some((s) => s.type === 'HumanInTheLoop');
}

/**
 * Full static validation of an inline definition. Never throws; a
 * malformed blob comes back as issues.
 */
export function validateAdhocWorkflowDefinition(input: unknown): AdhocWorkflowValidation {
  const warnings: string[] = [];
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {
      ok: false,
      issues: ['The definition must be a JSON object (a StateGraphConfig).'],
      warnings,
    };
  }
  const raw = input as StateGraphConfig;
  if (!Array.isArray(raw.states)) {
    return {
      ok: false,
      issues: ['The definition must have a "states" array.'],
      warnings,
    };
  }

  // Backfill the fields the strict guard requires (a model-written state
  // routinely omits `description`), then lint.
  const config = normalizeStateGraphConfig(raw);

  const issues: string[] = [];
  const v = WorkflowService.validate(config);
  issues.push(...v.issues);

  // Dangling edge targets. Nothing between here and the factory's throwing
  // constructor checks them, and a throw is a poor way for a model to learn
  // it misspelled a state name.
  const known = new Set(config.states.map((s) => s.name));
  for (const s of config.states) {
    for (const edge of getOutgoingEdges(s)) {
      if (!known.has(edge.target)) {
        issues.push(
          `State '${s.name}' has a ${edge.source} edge to '${edge.target}', which is not a state in this workflow.`,
        );
      }
    }
  }

  for (const name of findDanglingStates(config)) {
    issues.push(
      `State '${name}' is unreachable from the initial state '${config.initialState}' — every state must be reachable via some chain of transitions.`,
    );
  }

  issues.push(...validateTermination(config));

  if (containsHumanInTheLoop(config)) {
    warnings.push(
      'The definition contains a HumanInTheLoop state; an ad-hoc run has no human to answer it unless the caller supplies an answerer.',
    );
  }

  if (issues.length > 0) return { ok: false, issues, warnings, config };
  return { ok: true, issues: [], warnings, config };
}

/**
 * Pull the final definition out of the validator persona's report: the
 * LAST ```json fenced block. Returns null when there is none or it does
 * not parse.
 */
export function extractDefinitionFromReport(report: string): StateGraphConfig | null {
  if (!report) return null;
  // Any language tag may open a fence; the capture must be non-empty (`+?`,
  // not `*?`) or an opening fence can be swallowed as the previous block's
  // closer and the real definition is never captured.
  const blocks = [...report.matchAll(/```[a-zA-Z]*[ \t]*\r?\n([\s\S]+?)```/g)];
  for (let i = blocks.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(blocks[i][1]);
      if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { states?: unknown }).states)) {
        return parsed as StateGraphConfig;
      }
    } catch {
      // Not JSON — keep looking at earlier blocks.
    }
  }
  return null;
}

/**
 * The instruction handed to the validator persona. The persona's own
 * prompt carries the full format documentation; this carries the
 * candidate, the static-validation verdict, and the output contract.
 */
export function buildValidatorInstruction(
  config: StateGraphConfig,
  validation: AdhocWorkflowValidation,
  workingDirectory?: string,
): string {
  const parts: string[] = [];
  parts.push(
    'Validate and, if needed, repair the ad-hoc workflow definition below. It has already passed the ' +
      'static checks (shape, reachability, termination) — your job is the semantic pass the checks cannot do.',
  );
  parts.push('');
  parts.push('Verify, against the workflow format documentation in your system prompt:');
  parts.push(
    '- every state type is used correctly (required fields, edge semantics: transitions, HumanInTheLoop option transitions, Foreach repeat/finish, Operation/Subagent targetState);',
  );
  parts.push(
    '- every ability a state declares is one the system can actually provide (file:read, file:write, internet:fetch, shell:exec, file:structured:*, skill:subagent, knowledge:*, hardware:queue);',
  );
  parts.push(
    '- every Subagent state\'s workflowId names a workflow that exists (list ~/.synagent/workflows or the repo\'s packages/core/workflows to check);',
  );
  parts.push(
    '- any shell command, script or path a prompt tells a state to run actually exists — TEST it with your shell tool (`command -v <cmd>`, `ls <path>`) rather than assuming;',
  );
  parts.push('- prompts are concrete enough for a model to execute without asking questions.');
  parts.push('');
  parts.push(
    'Repair what you can (missing fields, wrong edge names, impossible abilities, dead states). If the ' +
      'definition is fundamentally unsalvageable, say so in one sentence and return it unchanged.',
  );
  if (workingDirectory) {
    parts.push('');
    parts.push(`The workflow will run with working directory: ${workingDirectory}`);
  }
  parts.push('');
  parts.push('OUTPUT CONTRACT — your entire reply must be exactly:');
  parts.push('1. One short paragraph (at most 200 words) saying what you verified and what you changed.');
  parts.push(
    '2. ONE ```json fenced block containing the FINAL, complete StateGraphConfig — the whole definition, ' +
      'not a diff, not a fragment. Nothing after the block.',
  );
  parts.push('');
  parts.push('The candidate definition:');
  parts.push('```json');
  parts.push(JSON.stringify(config, null, 2));
  parts.push('```');
  if (validation.warnings.length > 0) {
    parts.push('');
    parts.push(`Static-check warnings: ${validation.warnings.join(' ')}`);
  }
  return parts.join('\n');
}
