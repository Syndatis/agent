import * as path from 'path';

import { McpService } from '../services/McpService.js';
import { WorkflowMemoryStore } from '../services/WorkflowMemoryStore.js';
import { matchesAbility } from '../types/ability.js';
import type { PersistentMemoryConfig } from '../types/state-machine.js';

/** Ability declared by MCP servers (such as Serena) whose tools fail until a project is activated. */
export const PROJECT_ACTIVATION_ABILITY = 'code:activate-project';

/**
 * What starting a workflow run takes from its definition alone, for every
 * launcher (the server's WorkflowManager, the CLI runner): the MCP servers
 * its abilities call for, and the key its persistent memory is kept under.
 */

/** The part of a workflow definition these helpers read. */
export interface WorkflowLaunchConfig {
  id?: unknown;
  name?: unknown;
  states?: unknown;
  persistentMemory?: PersistentMemoryConfig;
}

function statesOf(config: WorkflowLaunchConfig | null | undefined): Array<Record<string, unknown>> {
  return Array.isArray(config?.states) ? config.states as Array<Record<string, unknown>> : [];
}

/**
 * Whether the workflow declares abilities, a state's or a ParallelSubagents
 * agent's, so its tools come through them (MCP servers, native plugins).
 */
export function workflowUsesAbilities(config: WorkflowLaunchConfig | null | undefined): boolean {
  return workflowAbilities(config).size > 0;
}

/**
 * Every ability declared by any state of the workflow, the abilities of a
 * ParallelSubagents state's agents included.
 */
export function workflowAbilities(config: WorkflowLaunchConfig | null | undefined): Set<string> {
  const abilities = new Set<string>();
  const addAll = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const a of list) if (typeof a === 'string') abilities.add(a);
  };
  for (const state of statesOf(config)) {
    addAll(state?.abilities);
    if (Array.isArray(state?.agents)) for (const agent of state.agents) addAll((agent as { abilities?: unknown } | null)?.abilities);
  }
  return abilities;
}

/**
 * The servers in mcp.json whose declared abilities meet `needed`. A server
 * without an `abilities` block is eligible: nothing proves it unneeded.
 * None when the config is missing or unreadable.
 */
export function mcpServersForAbilities(needed: ReadonlySet<string>): string[] {
  if (needed.size === 0) return [];
  const neededList = [...needed];
  const grantsActivation = neededList.some((pattern) => matchesAbility(PROJECT_ACTIVATION_ABILITY, pattern));
  return McpService.readServers()
    .filter((s) => {
      const declared = s.abilities && typeof s.abilities === 'object' ? Object.keys(s.abilities) : null;
      if (!declared) return true;
      if (declared.includes(PROJECT_ACTIVATION_ABILITY) && !grantsActivation) return false;
      return declared.some((a) => needed.has(a) || neededList.some((p) => matchesAbility(a, p)));
    })
    .map((s) => s.name);
}

/**
 * The MCP servers a run of the workflow brings up: none when no state
 * declares abilities, else the connection's own list when it names any,
 * else the configured servers that serve an ability the workflow uses
 * (bringing up every server for every run is slow when native plugins
 * already cover the simple abilities).
 */
export function mcpServersForWorkflow(config: WorkflowLaunchConfig, connectionServers?: readonly string[]): string[] {
  if (!workflowUsesAbilities(config)) return [];
  return connectionServers && connectionServers.length > 0
    ? [...connectionServers]
    : mcpServersForAbilities(workflowAbilities(config));
}

/** A bare registry id rather than a path to a workflow file. */
export function isRegistryId(workflowPath: string): boolean {
  return !workflowPath.includes('/') && !workflowPath.includes('\\') && !workflowPath.endsWith('.json');
}

/**
 * The registry id of the workflow a run was started from: the id itself, or
 * a file's own `id` field, else its file name.
 */
export function workflowIdOf(config: { id?: unknown }, workflowPath: string): string {
  if (isRegistryId(workflowPath)) return workflowPath;
  return typeof config.id === 'string' && config.id.trim() ? config.id : path.basename(workflowPath, '.json');
}

/**
 * The key a run's persistent memory is stored under: the workflow's registry
 * id, since a name is neither unique nor stable. Memory kept under the
 * name-based key earlier versions used is copied to the id key the first
 * time the id key has none, so nothing is left behind (for the shipped
 * workflows name and id are the same, and nothing is copied).
 */
export async function persistentMemoryKeyFor(
  config: WorkflowLaunchConfig,
  workflowPath: string,
  projectWorkingDir: string | undefined,
): Promise<string | undefined> {
  const key = WorkflowMemoryStore.computeKey(workflowIdOf(config, workflowPath), config.persistentMemory, projectWorkingDir);
  if (!key) return undefined;
  const name = typeof config.name === 'string' ? config.name : '';
  const nameKey = name ? WorkflowMemoryStore.computeKey(name, config.persistentMemory, projectWorkingDir) : null;
  if (nameKey && nameKey !== key) {
    try {
      if (Object.keys(await WorkflowMemoryStore.load(key)).length === 0) {
        const earlier = await WorkflowMemoryStore.load(nameKey);
        if (Object.keys(earlier).length > 0) await WorkflowMemoryStore.save(key, earlier);
      }
    } catch (error) {
      console.warn(`[workflow-launch] Could not carry persistent memory over from '${nameKey}' to '${key}':`, error);
    }
  }
  return key;
}
