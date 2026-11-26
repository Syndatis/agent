import * as fs from 'fs';
import * as path from 'path';

import type { StateGraphConfig } from '../types/state-machine.js';
import { isStateGraphConfig, isStateType, STATE_TYPES } from '../types/state-machine.js';

import { invalidInput, notFoundError } from './client-error.js';
import { FileService } from './FileService.js';
import { configId } from './ids.js';
import { ensurePrivateDirectory, resolveRegistryFile, writePrivateFile } from './secure-files.js';
import { checkStateFields, danglingEdgeIssues } from './workflow-checks.js';
import { normalizeHumanOption } from './workflow-graph.js';

/**
 * Workflow registry stored under `~/.synagent/workflows/<id>.json`.
 *
 * Mirrors PersonaService / FileService idioms so the desktop, server and
 * CLI all see the same workflows. The shipped workflows are provisioned
 * into it by `packages/core/scripts/install.js` (core's install script), not
 * at runtime, so a shipped workflow the user deleted stays deleted.
 */
export class WorkflowService {
  /** Resolve the user's workflows directory, creating it on demand. */
  static getWorkflowsDir(): string {
    const dir = path.join(FileService.getSynagentDir(), 'workflows');
    ensurePrivateDirectory(dir);
    return dir;
  }

  static getWorkflowFilePath(id: string): string {
    return resolveRegistryFile(this.getWorkflowsDir(), id);
  }

  /** A new id from the workflow's name; a name with no ASCII letter or digit gets `workflow-<hash>`. */
  static generateId(name: string): string {
    if (!name?.trim()) throw invalidInput('Workflow name is required for ID generation');
    return configId(name, 'workflow');
  }

  static async listWorkflowIds(): Promise<string[]> {
    try {
      const dir = this.getWorkflowsDir();
      const files = await fs.promises.readdir(dir);
      return files.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''));
    } catch (err) {
      console.error('[WorkflowService] listWorkflowIds failed:', err);
      return [];
    }
  }

  /**
   * Every workflow that loads. A file that does not parse, or whose name is
   * not a valid id, is logged and left out, so one bad file does not hide
   * the rest.
   */
  static async listWorkflows(): Promise<Array<{ id: string; config: StateGraphConfig }>> {
    const ids = await this.listWorkflowIds();
    const out: Array<{ id: string; config: StateGraphConfig }> = [];
    for (const id of ids) {
      try {
        const config = await this.getWorkflow(id);
        if (config) out.push({ id, config });
      } catch (err) {
        console.warn(`[WorkflowService] Skipping workflow '${id}':`, err instanceof Error ? err.message : err);
      }
    }
    return out;
  }

  static async getWorkflow(id: string): Promise<StateGraphConfig | null> {
    const filePath = this.getWorkflowFilePath(id);
    if (!fs.existsSync(filePath)) return null;
    try {
      const raw = await fs.promises.readFile(filePath, 'utf-8');
      const parsed = JSON.parse(raw);
      return parsed as StateGraphConfig;
    } catch (err) {
      throw new Error(
        `Failed to load workflow '${id}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * Persist a workflow. Returns the id used (callers may pass an empty
   * string to request automatic generation from the workflow name).
   */
  static async saveWorkflow(id: string, config: StateGraphConfig): Promise<string> {
    if (!isStateGraphConfig(config)) {
      throw invalidInput('Configuration does not match StateGraphConfig schema');
    }
    const finalId = id?.trim() ? id : this.generateId(config.name);
    await writePrivateFile(this.getWorkflowFilePath(finalId), JSON.stringify(config, null, 2));
    return finalId;
  }

  static async deleteWorkflow(id: string): Promise<boolean> {
    const filePath = this.getWorkflowFilePath(id);
    if (!fs.existsSync(filePath)) return false;
    await fs.promises.unlink(filePath);
    return true;
  }

  static async duplicateWorkflow(id: string, newName?: string): Promise<{ id: string; config: StateGraphConfig } | null> {
    const source = await this.getWorkflow(id);
    if (!source) return null;
    const renamed: StateGraphConfig = {
      ...source,
      name: newName ?? `${source.name} (Copy)`,
    };
    const newId = this.generateId(renamed.name);
    await this.saveWorkflow(newId, renamed);
    return { id: newId, config: renamed };
  }

  static async exportWorkflow(id: string): Promise<string> {
    const config = await this.getWorkflow(id);
    if (!config) throw notFoundError(`Workflow '${id}' not found`);
    return JSON.stringify(config, null, 2);
  }

  static async importWorkflow(json: string): Promise<{ id: string; config: StateGraphConfig }> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (err) {
      throw invalidInput(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!isStateGraphConfig(parsed)) {
      throw invalidInput('Imported document is not a valid StateGraphConfig');
    }
    const id = this.generateId(parsed.name);
    await this.saveWorkflow(id, parsed);
    return { id, config: parsed };
  }

  /**
   * Every problem with a workflow definition, each naming the state and
   * field: the shape, each state type's fields, and edges to states that do
   * not exist. `asWritten` is the definition before normalisation, when the
   * caller normalised it: the state fields are checked on that, since a
   * backfilled default (an empty collection, a default transition name)
   * would hide a field that was never written.
   */
  static validate(
    config: StateGraphConfig,
    options: { asWritten?: StateGraphConfig } = {},
  ): { isValid: boolean; issues: string[] } {
    const issues: string[] = [];
    if (!config) {
      return { isValid: false, issues: ['Workflow configuration is empty'] };
    }
    if (!config.name) issues.push('Workflow must have a "name"');
    if (!config.version) issues.push('Workflow must have a "version"');
    if (!config.initialState) issues.push('Workflow must have an "initialState"');
    // The strict guard below only says "does not match"; name the field.
    for (const field of ['name', 'version', 'initialState'] as const) {
      const value: unknown = config[field];
      if (value && typeof value !== 'string') {
        issues.push(
          `Workflow "${field}" must be a string${field === 'version' ? ' such as "1.0.0"' : ''}, not the ${typeof value} ${JSON.stringify(value)}`,
        );
      }
    }
    if (!Array.isArray(config.states)) {
      issues.push('Workflow must have a "states" array');
      return { isValid: issues.length === 0, issues };
    }
    const stateNames = new Set<string>();
    let hasEnd = false;
    for (const state of config.states) {
      if (!state || typeof state !== 'object') {
        issues.push(`Every state must be an object, not ${JSON.stringify(state)}`);
        continue;
      }
      if (!state.name) {
        issues.push('All states must have a "name"');
        continue;
      }
      if (stateNames.has(state.name)) {
        issues.push(`Duplicate state name: ${state.name}`);
      }
      stateNames.add(state.name);
      const stateAny = state as unknown as Record<string, unknown>;
      const stateType = stateAny.type as string;
      if (stateType === undefined) {
        const guess = typeof stateAny.prompt === 'string' && Array.isArray(stateAny.transitions)
          ? '; one with a prompt and transitions is "SimpleTask"'
          : '';
        issues.push(`State '${state.name}' has no "type": it is one of ${STATE_TYPES.join(', ')}${guess}`);
      } else if (!isStateType(stateType)) {
        issues.push(`State '${state.name}' has invalid type: ${stateType} (one of ${STATE_TYPES.join(', ')})`);
      }
      // The strict `isStateGraphConfig` guard enforces description as a
      // string on every state. Surface the *specific* offender here so
      // the user can fix it (a generic 'schema mismatch' message used to
      // disable the Save button without explaining why).
      if (typeof stateAny.description !== 'string') {
        issues.push(`State '${state.name}' is missing a "description" (must be a string, even if empty)`);
      }
      if (stateType === 'HumanInTheLoop') {
        const opts = (stateAny.options ?? []) as Array<Record<string, unknown>>;
        if (!Array.isArray(opts) || opts.length === 0) {
          issues.push(`HumanInTheLoop state '${state.name}' must declare at least one option`);
        } else {
          opts.forEach((opt, idx) => {
            const { transition, name } = normalizeHumanOption(opt);
            const label = typeof opt?.label === 'string' ? opt.label : `#${idx}`;
            if (!transition) {
              issues.push(
                `HumanInTheLoop state '${state.name}' option '${label}' is missing a "transition" target`,
              );
            }
            if (!name) {
              issues.push(
                `HumanInTheLoop state '${state.name}' option #${idx} is missing both "name" and "label"`,
              );
            }
          });
        }
      }
      if (Array.isArray(stateAny.transitions)) {
        const seen = new Set<string>();
        for (const t of stateAny.transitions as Array<{ name?: unknown }>) {
          if (typeof t?.name !== 'string' || !t.name) continue;
          // The model calls a transition by name: two of one name are one tool.
          if (seen.has(t.name)) issues.push(`State '${state.name}' has two transitions named '${t.name}'`);
          seen.add(t.name);
        }
      }
      if (stateType === 'End') hasEnd = true;
    }
    if (config.initialState && !stateNames.has(config.initialState)) {
      issues.push(`Initial state '${config.initialState}' does not exist`);
    }
    if (!hasEnd) issues.push('Workflow should have at least one End state');
    issues.push(...danglingEdgeIssues(config));
    const asWritten = options.asWritten ?? config;
    if (Array.isArray(asWritten?.states)) issues.push(...checkStateFields(asWritten));
    // Final structural guard, in case the iteration above missed anything
    // (e.g., entirely non-object state). Suppress the generic message
    // when we already produced something more specific.
    if (issues.length === 0 && !isStateGraphConfig(config)) {
      issues.push('Configuration does not match StateGraphConfig schema');
    }
    return { isValid: issues.length === 0, issues };
  }
}
