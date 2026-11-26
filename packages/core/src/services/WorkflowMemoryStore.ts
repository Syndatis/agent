import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { writeFileAtomic } from '../lib/atomic-write.js';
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
   * Build the storage key for a workflow run. Pass the workflow's registry
   * id: a name is not unique, and a renamed workflow would lose its memory.
   * For `workflow+project` scope the project directory is folded in as a
   * short stable hash so different projects keep separate memory.
   * Returns null when the scope needs a project folder but none was given —
   * callers then skip persistence (fall back to per-run memory).
   */
  static computeKey(
    workflowId: string,
    config: PersistentMemoryConfig | undefined,
    projectFolder?: string,
  ): string | null {
    if (!config) return null;
    if (config.scope === 'workflow') {
      return workflowId;
    }
    // workflow+project
    if (!projectFolder || !projectFolder.trim()) return null;
    const hash = crypto
      .createHash('sha1')
      .update(path.resolve(projectFolder))
      .digest('hex')
      .slice(0, 12);
    return `${workflowId}__${hash}`;
  }

  /** The key as written by earlier versions: every unsafe character an underscore. */
  private static legacyStem(key: string): string {
    return key.replace(/[^a-zA-Z0-9._-]/g, '_') || 'workflow';
  }

  /**
   * A file stem that is unique per key: a key made of safe characters is
   * used as it is, any other gets a hash of the original beside its
   * readable form, so "a b" and "a/b" no longer share "a_b".
   */
  private static stem(key: string): string {
    if (/^[a-zA-Z0-9._-]+$/.test(key) && key !== '.' && key !== '..') return key;
    const hash = crypto.createHash('sha1').update(key).digest('hex').slice(0, 8);
    return `${WorkflowMemoryStore.legacyStem(key)}-${hash}`;
  }

  private static filePath(stem: string): string {
    return path.join(WorkflowMemoryStore.getDir(), `${stem}.json`);
  }

  /**
   * Load the persisted memory object for `key`; empty when there is none.
   * A file that does not parse is moved aside (`.corrupt`) with a warning,
   * so the next save does not silently replace what is left of it.
   */
  static async load(key: string): Promise<Record<string, string>> {
    const stem = WorkflowMemoryStore.stem(key);
    let file = WorkflowMemoryStore.filePath(stem);
    if (!fs.existsSync(file)) {
      // Memory saved before keys were made unique lives under the old stem.
      const legacy = WorkflowMemoryStore.filePath(WorkflowMemoryStore.legacyStem(key));
      if (legacy === file || !fs.existsSync(legacy)) return {};
      file = legacy;
    }
    let raw: string;
    try {
      raw = await fs.promises.readFile(file, 'utf8');
    } catch (error) {
      console.warn(`[WorkflowMemoryStore] Could not read ${file}; starting with empty memory:`, error);
      return {};
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      const aside = `${file}.corrupt`;
      await fs.promises.rename(file, aside).catch(() => undefined);
      console.warn(
        `[WorkflowMemoryStore] ${file} does not parse (${error instanceof Error ? error.message : String(error)}); ` +
          `moved it to ${aside} and started with empty memory.`,
      );
      return {};
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    // Coerce every value to string to match WorkflowMemory's contract.
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      out[k] = typeof v === 'string' ? v : JSON.stringify(v);
    }
    return out;
  }

  /**
   * Persist `obj` as the memory for `key`. Saves are fired on every memory
   * change and may overlap; each goes to a temp file of its own and the
   * last one wins.
   */
  static async save(key: string, obj: Record<string, string>): Promise<void> {
    const file = WorkflowMemoryStore.filePath(WorkflowMemoryStore.stem(key));
    await writeFileAtomic(file, JSON.stringify(obj, null, 2));
  }
}
