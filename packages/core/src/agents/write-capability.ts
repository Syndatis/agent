/**
 * What lets a workflow change the user's working tree or state.
 *
 * A read-only run (each `run_subagents` assignment) shares its working
 * directory with others, so it must not run a workflow whose states are
 * granted a write ability or whose providers run a command. Which single
 * tools a read-only run keeps is decided by `allowedInReadOnlyRun`
 * (plugins/builtin/read-only.ts, from each tool's `readOnly`); the persona
 * runner and the ad-hoc workflow tool decide about workflows from here.
 *
 * Knowledge-base and TODO writes are not counted: a read-only run keeps them.
 */
import { matchesAbility } from '../types/ability.js';
import type { Provider } from '../types/provider.js';
import type { StateGraphConfig } from '../types/state-machine.js';

/**
 * Workflow abilities that grant a tool a read-only run does not get: one that
 * writes files or user-visible state (notes, deliverables, artifacts, rules),
 * deletes files, runs commands, or starts work that could (a delegation, an
 * ad-hoc workflow). A state's ability pattern grants a write when it matches
 * any of them, so `*`, `file:*` and `skill:*` count too.
 */
export const WRITE_ABILITIES: readonly string[] = [
  'file:write',
  'file:edit',
  'file:structured_write',
  'shell:exec',
  'project:notes',
  'disk:reclaim',
  'deliverable:write',
  'artifact:write',
  'rules:write',
  'skill:delegate',
  'skill:subagent',
  'skill:adhoc-workflow',
  'mesh:execute',
  'job:write',
];

/** Provider types that run a command on the host. */
const COMMAND_PROVIDERS = new Set<string>(['executable', 'harness']);

/** Whether `abilities` grant a write: a pattern matching one of {@link WRITE_ABILITIES}. */
export function abilitiesCanWrite(abilities: unknown): boolean {
  if (!Array.isArray(abilities)) return false;
  return abilities.some((pattern) =>
    typeof pattern === 'string' && WRITE_ABILITIES.some((ability) => matchesAbility(ability, pattern)));
}

/** Whether `provider` runs a command on the host. */
export function providerRunsCommand(provider: unknown): boolean {
  return !!provider && typeof provider === 'object' && COMMAND_PROVIDERS.has(String((provider as Provider).type));
}

/** The providers a state declares (a Foreach's collection, an auto Decision's decision). */
export function stateProviders(state: Record<string, unknown>): unknown[] {
  return [state.collectionProvider, state.decisionProvider].filter((p) => p !== undefined && p !== null);
}

/** Loads a registry workflow a Subagent state runs; null when there is none. */
export type WorkflowLoader = (id: string) => Promise<StateGraphConfig | null | undefined>;

async function defaultLoader(id: string): Promise<StateGraphConfig | null> {
  const { WorkflowService } = await import('../services/WorkflowService.js');
  return (await WorkflowService.getWorkflow(id)) ?? null;
}

/**
 * Whether running `config` could write: a state (or a ParallelSubagents
 * agent in one) granted a write ability, a provider that runs a command, or
 * a Subagent state whose workflow could write. A Subagent workflow that
 * cannot be loaded counts as writing, since nothing says it does not.
 */
export async function workflowCanWrite(
  config: { states: Array<Record<string, unknown>> },
  load: WorkflowLoader = defaultLoader,
  seen: Set<string> = new Set(),
): Promise<boolean> {
  for (const state of config.states ?? []) {
    if (abilitiesCanWrite(state.abilities)) return true;
    if (stateProviders(state).some(providerRunsCommand)) return true;
    if (Array.isArray(state.agents) && (state.agents as Array<Record<string, unknown>>).some((agent) => abilitiesCanWrite(agent.abilities))) {
      return true;
    }
    if (state.type === 'Subagent' && typeof state.workflowId === 'string') {
      if (seen.has(state.workflowId)) continue;
      seen.add(state.workflowId);
      const child = await load(state.workflowId).catch(() => null);
      if (!child) return true;
      if (await workflowCanWrite(child as unknown as { states: Array<Record<string, unknown>> }, load, seen)) return true;
    }
  }
  return false;
}
