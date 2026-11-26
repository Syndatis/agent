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
 *     HumanInTheLoop options, an End state somewhere), what each state type
 *     needs field by field (`checkStateFields`, on the definition as
 *     written), and edges to states that do not exist.
 *  2. `findDanglingStates` — reachability from `initialState` (the factory
 *     throws on unreachable states; better to report than crash).
 *  3. `validateTermination` — every state must have a path to an End state
 *     through edges that are not error edges, and no non-End state may be a
 *     dead end. Without it, a graph whose only reachable states form a
 *     cycle passes every other check and runs until `maxIterations` kills it.
 *
 * The result is a static over-approximation: a `Decision` in `manual`
 * mode or an LLM-chosen transition is "reachable" in the graph sense but
 * not guaranteed at runtime. `maxIterations` remains the real backstop.
 */

import { isStateType, type StateConfig, type StateGraphConfig } from '../types/state-machine.js';

import { buildWorkflowFormatReference } from './WorkflowEditorPrompt.js';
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
 * outgoing edges at all. Both are non-terminating paths. Error edges do not
 * count: a state whose only exit is its errorTransition stops the run there
 * when it succeeds, without reaching an End state.
 */
export function validateTermination(config: StateGraphConfig): string[] {
  const issues: string[] = [];
  const byName = new Map(config.states.map((s) => [s.name, s]));
  const ends = config.states.filter((s) => s.type === 'End');
  if (ends.length === 0) {
    issues.push('The workflow has no End state, so it can never terminate cleanly.');
    return issues;
  }
  const exits = (s: StateConfig) => getOutgoingEdges(s).filter((edge) => edge.source !== 'errorTransition');

  // Reverse adjacency over the canonical edge extractor (transitions, HITL
  // options, Foreach repeat/finish, targetState), skipping targets that do
  // not exist — dangling refs are reported by the other layers.
  const reverse = new Map<string, string[]>();
  for (const s of config.states) {
    for (const edge of exits(s)) {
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
    if (exits(s).length === 0) {
      const onlyError = getOutgoingEdges(s).length > 0;
      issues.push(
        `State '${s.name}' (${s.type}) has no outgoing transitions${onlyError ? ' besides its errorTransition' : ''} ` +
          'and is not an End state — the workflow dead-ends there.',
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
  const notStates = (raw.states as unknown[]).flatMap((s, i) =>
    s && typeof s === 'object' && !Array.isArray(s) ? [] : [`states[${i}] must be a state object, not ${JSON.stringify(s)}.`],
  );
  if (notStates.length > 0) return { ok: false, issues: notStates, warnings };

  try {
    return checkDefinition(inferSimpleTasks(raw, warnings), warnings);
  } catch (err) {
    // A shape no check foresaw. Said here, with the advice that fits most,
    // rather than as an "internal" failure naming nothing.
    return {
      ok: false,
      issues: [
        `The definition could not be checked (${err instanceof Error ? err.message : String(err)}). ` +
          'Make sure every state has a "name", a "type" and the fields its type needs.',
      ],
      warnings,
    };
  }
}

/** Fields only a type other than SimpleTask has: a typeless state carrying one is not read as a SimpleTask. */
const OTHER_TYPES_FIELDS = [
  'requiredTransition', 'requiredParams', 'targetState', 'collectionProvider', 'iteratorParam', 'repeatTransition',
  'finishTransition', 'decisionProvider', 'decisionPrompt', 'conditions', 'mode', 'options', 'workflowId', 'agents', 'outputParams',
];

/**
 * A state with a prompt and transitions, no "type" and nothing of another
 * type's, is a SimpleTask, and runs as one, with a warning: some models
 * leave out exactly `"type": "SimpleTask"` in long definitions and keep
 * doing so when told. Anything less certain is refused, by name.
 */
function inferSimpleTasks(raw: StateGraphConfig, warnings: string[]): StateGraphConfig {
  let changed = false;
  const states = raw.states.map((state) => {
    const s = state as unknown as Record<string, unknown>;
    if (s.type !== undefined || typeof s.prompt !== 'string' || !Array.isArray(s.transitions)) return state;
    if (OTHER_TYPES_FIELDS.some((field) => s[field] !== undefined)) return state;
    changed = true;
    warnings.push(`State '${String(s.name)}' had no "type"; it has a prompt and transitions, so it ran as a SimpleTask.`);
    return { ...state, type: 'SimpleTask' } as typeof state;
  });
  return changed ? { ...raw, states } : raw;
}

/**
 * Auto Decisions that can be left with nowhere to go: every transition has a
 * condition and there is no errorTransition, so a value none of them matches
 * fails the run.
 */
export function conditionalDeadEnds(config: StateGraphConfig): string[] {
  const warnings: string[] = [];
  for (const s of config.states) {
    if (s.type !== 'Decision' || s.mode !== 'auto' || s.errorTransition) continue;
    const transitions = s.transitions ?? [];
    if (transitions.length > 0 && transitions.every((t) => typeof t.condition === 'string' && t.condition.trim())) {
      warnings.push(
        `State '${s.name}' (auto Decision) gives every transition a condition and has no errorTransition: ` +
        'a value none of them matches fails the run. Add a transition without a condition as the default, or an errorTransition.',
      );
    }
  }
  return warnings;
}

function checkDefinition(raw: StateGraphConfig, warnings: string[]): AdhocWorkflowValidation {
  // Backfill the fields the strict guard requires (a model-written state
  // routinely omits `description`), then lint.
  const config = normalizeStateGraphConfig(raw);

  // Shape, each state's fields (on the definition as written) and edges
  // to states that do not exist.
  const issues: string[] = [...WorkflowService.validate(config, { asWritten: raw }).issues];

  // A state's edges live in fields its type decides; with a type missing,
  // reachability and termination would only report the consequences.
  if (config.states.every((s) => isStateType(s.type))) {
    for (const name of findDanglingStates(config)) {
      issues.push(
        `State '${name}' is unreachable from the initial state '${config.initialState}' — every state must be reachable via some chain of transitions.`,
      );
    }

    issues.push(...validateTermination(config));
  }

  warnings.push(...conditionalDeadEnds(config));

  if (containsHumanInTheLoop(config)) {
    warnings.push(
      'The definition contains a HumanInTheLoop state; an ad-hoc run has no human to answer it unless the caller supplies an answerer.',
    );
  }

  if (issues.length > 0) return { ok: false, issues, warnings, config };
  return { ok: true, issues: [], warnings, config };
}

function asDefinition(text: string): StateGraphConfig | null {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && Array.isArray((parsed as { states?: unknown }).states)) {
      return parsed as StateGraphConfig;
    }
  } catch {
    // Not JSON.
  }
  return null;
}

/**
 * The top-level `{…}` spans of `text`, brace-balanced with strings skipped
 * (a `}` inside a prompt does not close anything). An unclosed one ends the
 * scan.
 */
function objectSpans(text: string): string[] {
  const spans: string[] = [];
  let i = text.indexOf('{');
  while (i >= 0) {
    let depth = 0;
    let inString = false;
    let end = -1;
    for (let j = i; j < text.length; j++) {
      const c = text[j];
      if (inString) {
        if (c === '\\') j++;
        else if (c === '"') inString = false;
      } else if (c === '"') {
        inString = true;
      } else if (c === '{') {
        depth++;
      } else if (c === '}' && --depth === 0) {
        end = j;
        break;
      }
    }
    if (end < 0) break;
    spans.push(text.slice(i, end + 1));
    i = text.indexOf('{', end + 1);
  }
  return spans;
}

/**
 * Pull the final definition out of the validator persona's report: the
 * LAST ```json fenced block, or else the last bare JSON object with a
 * `states` array. Returns null when there is neither. Models do answer with
 * the JSON unfenced, so the bare form counts too.
 */
export function extractDefinitionFromReport(report: string): StateGraphConfig | null {
  if (!report) return null;
  // Any language tag may open a fence; the capture must be non-empty (`+?`,
  // not `*?`) or an opening fence can be swallowed as the previous block's
  // closer and the real definition is never captured.
  const blocks = [...report.matchAll(/```[a-zA-Z]*[ \t]*\r?\n([\s\S]+?)```/g)];
  for (let i = blocks.length - 1; i >= 0; i--) {
    const fenced = asDefinition(blocks[i][1]);
    if (fenced) return fenced;
  }
  const bare = objectSpans(report);
  for (let i = bare.length - 1; i >= 0; i--) {
    const found = asDefinition(bare[i]);
    if (found) return found;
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
  formatDocs?: string,
  /** The guidelines and knowledge that fit this definition (`withGuidelines`), placed before the contract. */
  briefing?: string,
): string {
  // The reference comes FIRST and the output contract LAST: with a long
  // reference after the contract, a model tends to write a long review and
  // no json block.
  const parts: string[] = [];
  if (formatDocs) {
    parts.push('The workflow format reference (authoritative — it is generated from this deployment):');
    parts.push('');
    parts.push(formatDocs);
    parts.push('');
    parts.push('== YOUR TASK ==');
    parts.push('');
  }
  parts.push(
    'Validate and, if needed, repair the ad-hoc workflow definition below. It has already passed the ' +
      'static checks (shape, each state\'s fields, reachability, termination) — your job is the semantic ' +
      'pass the checks cannot do.',
  );
  parts.push('');
  parts.push('Verify, against the format reference:');
  parts.push(
    '- every state type is used correctly (required fields, edge semantics: transitions, HumanInTheLoop option transitions, Foreach repeat/finish, Operation/Subagent/ParallelSubagents targetState);',
  );
  parts.push(
    '- every ability a state declares is one the system can actually provide (the ability catalogue in the reference — a state with an unknown ability silently gets no tools);',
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
    'Repair what you can (missing fields, wrong edge names, impossible abilities, dead states). Refuse only ' +
      'what must not run at all.',
  );
  if (workingDirectory) {
    parts.push('');
    parts.push(`The workflow will run with working directory: ${workingDirectory}`);
  }
  parts.push('');
  parts.push('The candidate definition:');
  parts.push('```json');
  parts.push(JSON.stringify(config, null, 2));
  parts.push('```');
  if (validation.warnings.length > 0) {
    parts.push('');
    parts.push(`Static-check warnings: ${validation.warnings.join(' ')}`);
  }
  if (briefing?.trim()) {
    parts.push('');
    parts.push(briefing.trim());
  }
  parts.push('');
  parts.push('OUTPUT CONTRACT — your entire reply:');
  parts.push('1. One short paragraph (at most 200 words) saying what you verified and what you changed.');
  parts.push(
    '2. ONLY IF YOU CHANGED SOMETHING: one ```json fenced block with the FINAL, complete StateGraphConfig — the ' +
      'whole definition, not a diff, not a fragment — and nothing after it. Changed nothing: no block, and the ' +
      'definition runs as submitted. A change you describe but do not put in the block is not applied.',
  );
  parts.push(
    '3. If it must not run at all (it needs a command or file that does not exist and has no substitute, or ' +
      'cannot do here what its prompts ask), begin the reply with "REFUSE:" and say why. Nothing runs.',
  );
  parts.push('No headings, no lists of checks.');
  return parts.join('\n');
}

/** What the ad-hoc docs list besides the format itself. */
export interface AdhocDocsContext {
  /** Connections a state or a ParallelSubagents agent may name by id. */
  connections?: Array<{ id: string; name?: string; provider?: string; model?: string }>;
  /** Registry workflows a Subagent state may run. */
  workflows?: Array<{ id: string; description?: string }>;
}

/** The worked example in the docs; a test keeps it passing validation. */
export const ADHOC_WORKFLOW_EXAMPLE: StateGraphConfig = {
  name: 'survey',
  version: '1.0.0',
  initialState: 'explore',
  inputParameters: [{ name: 'topic', type: 'string', required: true, description: 'What to survey' }],
  states: [
    {
      type: 'ParallelSubagents',
      name: 'explore',
      description: 'Two read-only explorers at once',
      agents: [
        {
          label: 'code',
          prompt: 'Map how ${topic} is implemented in this checkout. Cite files and lines.',
          abilities: ['file:read', 'file:search', 'file:list'],
          outputKey: 'codeFindings',
        },
        {
          label: 'web',
          prompt: 'Find how other projects implement ${topic}. Cite your sources.',
          abilities: ['internet:search', 'internet:fetch'],
          outputKey: 'webFindings',
        },
      ],
      targetState: 'write',
    },
    {
      type: 'Operation',
      name: 'write',
      description: 'Merge the findings into one report',
      prompt:
        'Here:\n${codeFindings}\n\nElsewhere:\n${webFindings}\n\nWrite one report comparing them, ' +
        'and hand it in with submit_report.',
      abilities: [],
      requiredTransition: 'submit_report',
      requiredParams: [{ name: 'report', type: 'string', description: 'The whole report', required: true }],
      targetState: 'end',
    },
    { type: 'End', name: 'end', description: 'Done', outputParams: ['report', 'codeFindings', 'webFindings'] },
  ],
};

function listOr(lines: string[], none: string): string {
  return lines.length > 0 ? lines.join('\n') : none;
}

/**
 * The full documentation `run_adhoc_workflow` returns for its
 * `showWorkflowDocs` action: how an ad-hoc run behaves, the connections and
 * workflows a definition may name here, a worked example, and the workflow
 * format reference the editor works from (with this deployment's abilities
 * and harness nodes), so a model writes each state type's real shape.
 */
export function buildAdhocWorkflowDocs(ctx: AdhocDocsContext = {}): string {
  const connections = listOr(
    (ctx.connections ?? []).map((c) => {
      const what = [c.provider, c.model].filter(Boolean).join(' ');
      return `- ${c.id}${c.name && c.name !== c.id ? ` — ${c.name}` : ''}${what ? ` (${what})` : ''}`;
    }),
    '(none listed)',
  );
  const workflows = listOr(
    (ctx.workflows ?? []).map((w) => {
      const about = (w.description ?? '').split(/(?<=\.)\s/)[0].slice(0, 160);
      return `- ${w.id}${about ? ` — ${about}` : ''}`;
    }),
    '(none listed)',
  );
  return [
    '# Writing a workflow for run_adhoc_workflow',
    '',
    'Pass the whole StateGraphConfig as `definition`, and its inputs as `params`. The reference after the ' +
      'example is the one the workflow editor works from: where it names an editor tool (set_input_parameters, ' +
      'set_error_transition, …), write that field into the definition directly.',
    '',
    '== AD-HOC RUNS ==',
    '- Before anything runs, the definition is checked (shape, each state\'s fields, reachability, termination), ' +
      'then the adhoc-workflow-runner persona checks it semantically (abilities, workflow ids, commands that must ' +
      'exist): it may repair it, or refuse it.',
    '- `params` are the run\'s inputs: declare them in inputParameters and use them as ${name} in prompts. An ' +
      'input of type projectDirectory you leave out is set to your working directory.',
    '- No human is present: HumanInTheLoop is refused. Use a manual Decision, or a SimpleTask that decides.',
    '- Every state runs on YOUR model unless it names a connectionId (a SimpleTask, Decision, Operation or ' +
      'Subagent state, a parallel Foreach, or one ParallelSubagents agent). Connections here:',
    connections,
    '- A Subagent state\'s workflowId names a registry workflow. Workflows here:',
    workflows,
    '- What comes back: the End state\'s outputParams, one section each — so list there everything the caller ' +
      'needs (every ParallelSubagents outputKey you want to see, the final report). Without outputParams the run ' +
      'returns all of its parameters as JSON.',
    '- To run several PERSONAS side by side, call run_subagents. A ParallelSubagents agent is a prompt with ' +
      'abilities, not a persona.',
    '- Nothing is saved: the definition lives as long as the run.',
    '',
    '== EXAMPLE: two explorers at once, then one report ==',
    '```json',
    JSON.stringify(ADHOC_WORKFLOW_EXAMPLE, null, 2),
    '```',
    '',
    buildWorkflowFormatReference(),
  ].join('\n');
}
