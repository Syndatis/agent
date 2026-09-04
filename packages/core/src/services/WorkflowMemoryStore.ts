import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import type { PersistentMemoryConfig } from '../types/state-machine.js';

import { FileService } from './FileService.js';


/**
 * Durable, cross-run key/value memory for ITERATIVE workflows.
 *
 * Where `WorkflowMemory` (packages/core/src/agents/workflow-memory.ts) is an
 * in-process map reset on every `execute()`, this store persists that map to
 * disk between runs so an iterative workflow (e.g. the coding council) can
 * accumulate findings and conclusions across separate queries — and across
 * separate sessions / app restarts.
 *
 * Storage follows the existing file-per-id convention (connections,
 * workflows, personas): one JSON file per memory key under
 * `~/.synagent/iterative-memory/`. Each file holds exactly the shape of
 * `WorkflowMemory.toObject()` — a flat `Record<string,string>` — so the
 * agent can `loadObject()` / `toObject()` straight in and out.
 */
export class WorkflowMemoryStore {
  private static getDir(): string {
    const dir = path.join(FileService.getSynagentDir(), 'iterative-memory');
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
  }

  /**
   * Build the storage key for a workflow run. For `workflow+project` scope
   * the project directory is folded in as a short stable hash so different
   * projects keep separate memory (and the filename stays filesystem-safe).
   * Returns null when the scope needs a project folder but none was given —
   * callers then skip persistence (fall back to per-run memory).
   */
  static computeKey(
    workflowId: string,
    config: PersistentMemoryConfig | undefined,
    projectFolder?: string,
  ): string | null {
    if (!config) return null;
    const safeId = WorkflowMemoryStore.sanitize(workflowId);
    if (config.scope === 'workflow') {
      return safeId;
    }
    // workflow+project
    if (!projectFolder || !projectFolder.trim()) return null;
    const hash = crypto
      .createHash('sha1')
      .update(path.resolve(projectFolder))
      .digest('hex')
      .slice(0, 12);
    return `${safeId}__${hash}`;
  }

  private static sanitize(value: string): string {
    return value.replace(/[^a-zA-Z0-9._-]/g, '_') || 'workflow';
  }

  private static filePath(key: string): string {
    return path.join(WorkflowMemoryStore.getDir(), `${WorkflowMemoryStore.sanitize(key)}.json`);
  }

  /** Load the persisted memory object for `key`; empty object if none/corrupt. */
  static async load(key: string): Promise<Record<string, string>> {
    const file = WorkflowMemoryStore.filePath(key);
    try {
      if (!fs.existsSync(file)) return {};
      const raw = await fs.promises.readFile(file, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        // Coerce every value to string to match WorkflowMemory's contract.
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
          out[k] = typeof v === 'string' ? v : JSON.stringify(v);
        }
        return out;
      }
      return {};
    } catch {
      // A corrupt memory file must never sink a run — start empty.
      return {};
    }
  }

  /** Persist `obj` as the memory for `key` (pretty-printed, atomic-ish write). */
  static async save(key: string, obj: Record<string, string>): Promise<void> {
    const file = WorkflowMemoryStore.filePath(key);
    const tmp = `${file}.tmp`;
    const data = JSON.stringify(obj, null, 2);
    await fs.promises.writeFile(tmp, data, 'utf8');
    await fs.promises.rename(tmp, file);
  }
}
