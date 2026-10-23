import * as crypto from 'crypto';
import * as fs from 'fs';
import { createRequire } from 'module';
import * as path from 'path';

import type { StateGraphConfig } from '../types/state-machine.js';
import { isStateGraphConfig, isStateType, STATE_TYPES } from '../types/state-machine.js';

import { FileService } from './FileService.js';
import { ensurePrivateDirectory, resolveRegistryFile } from './secure-files.js';

/**
 * Workflow registry stored under `~/.synagent/workflows/<id>.json`.
 *
 * Mirrors PersonaService / FileService idioms so the desktop, server and
 * CLI all see the same workflows. The first call to `getWorkflowsDir()`
 * also runs a one-time migration of the bundled workflow JSONs (under
 * `packages/cli/workflows/` and `packages/core/workflows/`) into the user
 * dir, so the distributed workflows surface in the
 * registry without manual copy. The migration is idempotent — it skips
 * files that already exist in the target directory.
 */
export class WorkflowService {
  private static migrationAttempted = false;

  /**
   * Resolve the user's workflows directory, creating it on demand and
   * migrating bundled CLI workflow JSONs the first time we touch it.
   */
  static getWorkflowsDir(): string {
    const dir = path.join(FileService.getSynagentDir(), 'workflows');
    ensurePrivateDirectory(dir);
    if (!this.migrationAttempted) {
      this.migrationAttempted = true;
      this.migrateBundledWorkflows(dir);
    }
    return dir;
  }

  /**
   * Copy any workflow JSONs shipped under packages/cli/workflows/ that
   * aren't yet present in the user dir. Failures are logged but never
   * thrown — the registry must remain usable even if the source dir is
   * missing (e.g. when the desktop app runs from an installed bundle).
   */
  private static migrateBundledWorkflows(targetDir: string): void {
    const candidates = this.candidateBundleDirs();
    const existing = new Set<string>();
    try {
      for (const f of fs.readdirSync(targetDir)) existing.add(f);
    } catch {
      return;
    }
    for (const src of candidates) {
      let entries: string[];
      try {
        entries = fs.readdirSync(src);
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.endsWith('.json')) continue;
        if (existing.has(entry)) continue;
        try {
          const raw = fs.readFileSync(path.join(src, entry), 'utf-8');
          const parsed = JSON.parse(raw) as Partial<StateGraphConfig>;
          if (!parsed.name) continue;
          if (!parsed.version) parsed.version = '1.0.0';
          const id = this.deriveIdFromFilename(entry, parsed.name);
          const target = path.join(targetDir, `${id}.json`);
          if (fs.existsSync(target)) continue;
          fs.writeFileSync(target, JSON.stringify(parsed, null, 2), 'utf-8');
          existing.add(`${id}.json`);
        } catch (err) {
          console.warn(`[WorkflowService] Migration skipped ${entry}:`, err);
        }
      }
    }
  }

  private static candidateBundleDirs(): string[] {
    const cwd = process.cwd();
    const candidates = [
      path.join(cwd, 'packages', 'cli', 'workflows'),
      path.join(cwd, 'packages', 'core', 'workflows'),
      path.join(cwd, 'workflows'),
    ];
    // Likewise probe the core package's bundled workflows (file-researcher,
    // internet-researcher, security-auditor) when core runs as an installed
    // dependency rather than a monorepo checkout.
    try {
      const req = createRequire(import.meta.url);
      const pkgJson = req.resolve('@syndatis-agent/core/package.json');
      const pkgDir = path.dirname(pkgJson);
      candidates.push(
        path.join(pkgDir, 'workflows'),
        path.join(pkgDir, 'dist', 'workflows'),
      );
    } catch {
      /* core package not resolvable standalone; ignore */
    }
    // Proprietary or third-party bundles register through configuration,
    // never through a package name embedded in open core. A path-delimited
    // list supports several independently installed extensions.
    const configured = process.env.WORKFLOW_BUNDLE_DIRS
      ?.split(path.delimiter)
      .map((p) => p.trim())
      .filter(Boolean) ?? [];
    if (process.env.WORKFLOWS_DIR) configured.unshift(process.env.WORKFLOWS_DIR);
    candidates.unshift(...configured);
    return candidates.filter((p) => {
      try {
        return fs.statSync(p).isDirectory();
      } catch {
        return false;
      }
    });
  }

  private static deriveIdFromFilename(filename: string, fallbackName: string): string {
    const stem = filename.replace(/\.json$/i, '');
    const cleaned = stem.replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    if (cleaned) return cleaned;
    return this.generateId(fallbackName);
  }

  static getWorkflowFilePath(id: string): string {
    return resolveRegistryFile(this.getWorkflowsDir(), id);
  }

  static generateId(name: string): string {
    if (!name?.trim()) throw new Error('Workflow name is required for ID generation');
    const baseId = name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '');
    const hash = crypto
      .createHash('md5')
      .update(`${name}${Date.now()}`)
      .digest('hex')
      .substring(0, 6);
    return `${baseId || 'workflow'}-${hash}`;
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

  static async listWorkflows(): Promise<Array<{ id: string; config: StateGraphConfig }>> {
    const ids = await this.listWorkflowIds();
    const out: Array<{ id: string; config: StateGraphConfig }> = [];
    for (const id of ids) {
      const config = await this.getWorkflow(id);
      if (config) out.push({ id, config });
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
      throw new Error('Configuration does not match StateGraphConfig schema');
    }
    const finalId = id?.trim() ? id : this.generateId(config.name);
    const filePath = this.getWorkflowFilePath(finalId);
    await fs.promises.writeFile(filePath, JSON.stringify(config, null, 2), 'utf-8');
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
    if (!config) throw new Error(`Workflow '${id}' not found`);
    return JSON.stringify(config, null, 2);
  }

  static async importWorkflow(json: string): Promise<{ id: string; config: StateGraphConfig }> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (err) {
      throw new Error(`Invalid JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!isStateGraphConfig(parsed)) {
      throw new Error('Imported document is not a valid StateGraphConfig');
    }
    const id = this.generateId(parsed.name);
    await this.saveWorkflow(id, parsed);
    return { id, config: parsed };
  }

  /**
   * Detailed validation matching the existing validateGeneratedConfig
   * surface, so the editor can surface issues without dragging in the
   * generator service.
   */
  static validate(config: StateGraphConfig): { isValid: boolean; issues: string[] } {
    const issues: string[] = [];
    if (!config) {
      return { isValid: false, issues: ['Workflow configuration is empty'] };
    }
    if (!config.name) issues.push('Workflow must have a "name"');
    if (!config.version) issues.push('Workflow must have a "version"');
    if (!config.initialState) issues.push('Workflow must have an "initialState"');
    // The strict guard below only says "does not match"; name the field. A
    // numeric version got exactly that, and nothing else, back.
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
            const label = typeof opt.label === 'string' ? opt.label : `#${idx}`;
            const transition =
              typeof opt.transition === 'string' && opt.transition.length > 0
                ? opt.transition
                : typeof opt.target === 'string' && (opt.target as string).length > 0
                  ? (opt.target as string)
                  : '';
            if (!transition) {
              issues.push(
                `HumanInTheLoop state '${state.name}' option '${label}' is missing a "transition" target`,
              );
            }
            const name =
              typeof opt.name === 'string' && opt.name.length > 0
                ? opt.name
                : typeof opt.label === 'string' && opt.label.length > 0
                  ? opt.label
                  : '';
            if (!name) {
              issues.push(
                `HumanInTheLoop state '${state.name}' option #${idx} is missing both "name" and "label"`,
              );
            }
          });
        }
      }
      if (stateType === 'End') hasEnd = true;
    }
    if (config.initialState && !stateNames.has(config.initialState)) {
      issues.push(`Initial state '${config.initialState}' does not exist`);
    }
    if (!hasEnd) issues.push('Workflow should have at least one End state');
    // Final structural guard, in case the iteration above missed anything
    // (e.g., entirely non-object state). Suppress the generic message
    // when we already produced something more specific.
    if (issues.length === 0 && !isStateGraphConfig(config)) {
      issues.push('Configuration does not match StateGraphConfig schema');
    }
    return { isValid: issues.length === 0, issues };
  }
}
