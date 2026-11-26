/**
 * Checks on a workflow definition that the shape linter alone does not
 * make: what each state type needs, field by field, and edges that point at
 * no state. `WorkflowService.validate` runs them, so a definition saved
 * through the API or the editor is held to the same rules as an ad-hoc one.
 */

import type { StateGraphConfig } from '../types/state-machine.js';

import { getOutgoingEdges } from './workflow-graph.js';

/** Edges whose target is not a state of the workflow; the run would fail on its first step through one. */
export function danglingEdgeIssues(config: StateGraphConfig): string[] {
  const issues: string[] = [];
  const known = new Set(config.states.map((s) => s?.name));
  for (const s of config.states) {
    if (!s || typeof s !== 'object') continue;
    for (const edge of getOutgoingEdges(s)) {
      if (!known.has(edge.target)) {
        issues.push(
          `State '${s.name}' has a ${edge.source} edge to '${edge.target}', which is not a state in this workflow.`,
        );
      }
    }
  }
  return issues;
}

const isText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/** Where a model that wrote a transition's target under another name put it. */
const TARGET_ALIASES = ['to', 'targetState', 'state', 'next', 'transition'];

function checkTransitions(where: string, transitions: unknown): string[] {
  if (transitions === undefined) return [];
  if (!Array.isArray(transitions)) return [`${where}: "transitions" must be a list of {name, target}.`];
  const issues: string[] = [];
  transitions.forEach((t, i) => {
    const label = `${where} transition #${i + 1}`;
    if (!t || typeof t !== 'object') {
      issues.push(`${label} is not an object — a transition is {name, target, description?, condition?}.`);
      return;
    }
    const r = t as Record<string, unknown>;
    if (!isText(r.target)) {
      const alias = TARGET_ALIASES.find((k) => isText(r[k]));
      issues.push(
        `${label} has no "target"` +
          (alias ? ` (it says "${alias}": ${JSON.stringify(r[alias])} — the field is "target")` : '') +
          '. A transition is {name, target, description?, condition?}.',
      );
    }
    if (!isText(r.name)) issues.push(`${label} has no "name" — the model takes a transition by calling it by name.`);
  });
  return issues;
}

function checkAbilities(where: string, abilities: unknown): string[] {
  if (abilities === undefined) return [];
  if (!Array.isArray(abilities) || abilities.some((a) => typeof a !== 'string')) {
    return [`${where}: "abilities" is a list of strings such as "file:read".`];
  }
  const toolNames = (abilities as string[]).filter((a) => a !== '*' && !a.includes(':'));
  if (toolNames.length === 0) return [];
  return [
    `${where} lists ${toolNames.map((a) => `"${a}"`).join(', ')} as abilities; those look like tool names. ` +
      'Abilities are namespace:action — file:read, file:search, shell:exec, internet:fetch… (the ' +
      'workflow format reference lists the ones available here).',
  ];
}

function checkParallelAgents(where: string, agents: unknown): string[] {
  const shape = '{label, prompt, outputKey, abilities?, connectionId?}';
  if (!Array.isArray(agents) || agents.length === 0) {
    return [`${where} has no "agents" — a list of ${shape}.`];
  }
  const issues: string[] = [];
  const personas: number[] = [];
  const keys = new Map<string, number>();
  agents.forEach((a, i) => {
    const label = `${where} agent #${i + 1}`;
    if (!a || typeof a !== 'object') {
      issues.push(`${label} is not an object — an agent is ${shape}.`);
      return;
    }
    const r = a as Record<string, unknown>;
    if ((isText(r.persona) || isText(r.instruction)) && !isText(r.prompt)) {
      personas.push(i + 1);
      return;
    }
    for (const field of ['label', 'prompt', 'outputKey']) {
      if (!isText(r[field])) issues.push(`${label} has no "${field}" — an agent is ${shape}.`);
    }
    if (isText(r.outputKey)) {
      const first = keys.get(r.outputKey);
      if (first !== undefined) {
        issues.push(`${label} writes outputKey "${r.outputKey}" like agent #${first}; one would overwrite the other.`);
      } else {
        keys.set(r.outputKey, i + 1);
      }
    }
    issues.push(...checkAbilities(label, r.abilities));
  });
  if (personas.length > 0) {
    issues.unshift(
      `${where} agent${personas.length > 1 ? 's' : ''} #${personas.join(', #')} name a persona and an instruction, ` +
        `but these agents are not personas: each is ${shape} and does its prompt with those abilities. ` +
        'To run personas side by side, call run_subagents instead.',
    );
  }
  return issues;
}

/**
 * What each state needs that the graph checks cannot see, named field by
 * field. Runs on the definition AS WRITTEN: normalisation backfills empty
 * defaults (an empty Foreach collection, a blank targetState), which would
 * turn a missing field into a silent no-op.
 */
export function checkStateFields(config: StateGraphConfig): string[] {
  const issues: string[] = [];
  for (const state of config.states) {
    if (!state || typeof state !== 'object' || !isText(state.name)) continue;
    const s = state as unknown as Record<string, unknown>;
    const where = `State '${state.name}' (${String(s.type)})`;
    const need = (field: string, what: string) => {
      if (!isText(s[field])) issues.push(`${where} has no "${field}" — ${what}.`);
    };
    issues.push(...checkTransitions(where, s.transitions));
    issues.push(...checkAbilities(where, s.abilities));
    switch (state.type) {
      case 'SimpleTask':
        need('prompt', 'what the model does in this state');
        break;
      case 'Decision':
        if (s.mode !== undefined && s.mode !== 'auto' && s.mode !== 'manual') {
          issues.push(`${where}: "mode" is "auto" (decisionProvider + conditions) or "manual" (decisionPrompt).`);
        }
        break;
      case 'Foreach':
        if (!s.collectionProvider || typeof s.collectionProvider !== 'object') {
          issues.push(`${where} has no "collectionProvider" — the provider that returns the list to iterate.`);
        }
        need('iteratorParam', 'the param each item is bound to');
        need('repeatTransition', 'the worker state run for each item');
        need('finishTransition', 'the state to go to when the list is done');
        break;
      case 'Operation':
        need('prompt', 'what the model does in this state');
        need('requiredTransition', 'the tool name the model must call to finish');
        if (!Array.isArray(s.requiredParams)) {
          issues.push(`${where} has no "requiredParams" — a list of {name, type, description, required}.`);
        }
        need('targetState', 'the state to go to once it is called');
        break;
      case 'Subagent':
        need('workflowId', 'the registry workflow to run');
        need('targetState', 'the state to go to when it finishes');
        break;
      case 'ParallelSubagents':
        issues.push(...checkParallelAgents(where, s.agents));
        need('targetState', 'the state to go to once every agent has reported');
        break;
      case 'End':
        if (
          s.outputParams !== undefined &&
          !(Array.isArray(s.outputParams) && s.outputParams.every((p) => typeof p === 'string'))
        ) {
          issues.push(
            `${where}: "outputParams" is a list of parameter names such as ["report"], not ` +
              `${Array.isArray(s.outputParams) ? 'a list of non-strings' : s.outputParams && typeof s.outputParams === 'object' ? 'a map' : `a ${typeof s.outputParams}`}. ` +
              'Name the params the run should return; set them earlier (an outputKey, parameterMappings).',
          );
        }
        break;
      default:
        break;
    }
  }
  return issues;
}
