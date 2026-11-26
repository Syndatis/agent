import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';

import { FileService } from './FileService.js';
import { readJsonFile, writeJsonFile } from './json-store.js';
import { stableStringify } from './stable-json.js';

const DEFAULT_LIMIT = 5;
const MAX_PREVIEW_CHARS = 240;

/** Recordings in progress per cache file, so two answers recorded at once both land. */
const recordings = new Map<string, Promise<unknown>>();

/**
 * One recalled answer to a HumanInTheLoop prompt — exactly what the user
 * submitted, plus a short preview the UI can show as a list item.
 */
export interface HitlCachedEntry {
  /** ISO-8601 timestamp the response was recorded. */
  timestamp: string;
  /** The `option` name the user picked. */
  option: string;
  /** The params they submitted (same shape as the input POST body). */
  params: Record<string, unknown>;
  /**
   * A short, single-line preview suitable for a "recent responses"
   * picker. Drawn from the longest text-shaped value in `params`.
   */
  preview: string;
}

interface CacheFilePayload {
  version: 1;
  workflowName: string;
  stateName: string;
  initialParamsHash: string;
  initialParamsSummary: string;
  entries: HitlCachedEntry[];
}

/**
 * Persistent, per-workflow + per-state + per-input-set cache of recent
 * HumanInTheLoop answers. Lets the UI offer "pick from a recent response"
 * for long free-text forms (e.g. the `define_goals` state of the C++
 * optimisation workflow).
 *
 * Storage layout: `~/.synagent/hitl-cache/<sha256-prefix>.json`. The hash
 * is over `workflowName::stateName::sortedJSON(initialParams)` so two
 * runs of the same workflow with different input parameters keep
 * separate caches — a `define_goals` answer recorded against
 * `projectFolder=/home/user/src/app` does not leak into a run against
 * `projectFolder=/home/user/src/app-v2`.
 */
export class HitlResponseCache {
  private readonly cacheDir: string;

  constructor(cacheDir?: string) {
    this.cacheDir = cacheDir ?? path.join(FileService.getSynagentDir(), 'hitl-cache');
  }

  /**
   * Retrieve cached responses (most recent first) for a given
   * workflow + state + initial params combination.
   *
   * Returns at most `limit` entries (default 5). Errors are swallowed
   * — a missing or malformed cache file means "no history".
   */
  async get(
    workflowName: string,
    stateName: string,
    initialParams: Record<string, unknown>,
    limit: number = DEFAULT_LIMIT,
  ): Promise<HitlCachedEntry[]> {
    const filePath = this.filePath(workflowName, stateName, initialParams);
    try {
      const raw = await fs.readFile(filePath, 'utf-8');
      const payload = JSON.parse(raw) as CacheFilePayload;
      if (!payload || !Array.isArray(payload.entries)) return [];
      return payload.entries.slice(0, Math.max(0, limit));
    } catch {
      return [];
    }
  }

  /**
   * Record a new response. Prepends to the entries list; trims to
   * `limit` (default 5). Idempotent on identical payloads — saving the
   * same params back-to-back collapses to a single entry whose timestamp
   * is the latest write. Recordings of one file run one at a time and
   * replace it atomically; a file that does not parse is started afresh
   * (it only holds answers the user can give again).
   */
  async record(
    workflowName: string,
    stateName: string,
    initialParams: Record<string, unknown>,
    response: { option: string; params?: Record<string, unknown> },
    limit: number = DEFAULT_LIMIT,
  ): Promise<void> {
    const filePath = this.filePath(workflowName, stateName, initialParams);
    const cap = Math.max(1, limit);
    const params = response.params ?? {};
    const newEntry: HitlCachedEntry = {
      timestamp: new Date().toISOString(),
      option: response.option,
      params,
      preview: buildPreview(params),
    };

    const run = (recordings.get(filePath) ?? Promise.resolve()).then(async () => {
      const read = await readJsonFile(filePath);
      const stored = read.state === 'ok' ? (read.value as CacheFilePayload | undefined) : undefined;
      if (read.state === 'damaged') console.warn(`[HitlResponseCache] ${filePath} could not be read; starting it afresh:`, read.error);
      const payload: CacheFilePayload = stored && Array.isArray(stored.entries)
        ? stored
        : {
            version: 1,
            workflowName,
            stateName,
            initialParamsHash: this.keyFor(workflowName, stateName, initialParams),
            initialParamsSummary: summariseParams(initialParams),
            entries: [],
          };

      // De-duplicate against the most-recent entry when the option +
      // params land identically. Update its timestamp instead of growing
      // the list.
      const matchIndex = payload.entries.findIndex(
        (e) => e.option === newEntry.option && stableStringify(e.params) === stableStringify(params),
      );
      if (matchIndex >= 0) {
        payload.entries.splice(matchIndex, 1);
      }
      payload.entries.unshift(newEntry);
      if (payload.entries.length > cap) {
        payload.entries.length = cap;
      }

      await writeJsonFile(filePath, payload);
    });
    const settled = run.catch(() => undefined);
    recordings.set(filePath, settled);
    void settled.then(() => {
      if (recordings.get(filePath) === settled) recordings.delete(filePath);
    });
    return run;
  }

  private keyFor(
    workflowName: string,
    stateName: string,
    initialParams: Record<string, unknown>,
  ): string {
    const paramsJson = stableStringify(initialParams);
    return createHash('sha256')
      .update(`${workflowName}::${stateName}::${paramsJson}`)
      .digest('hex')
      .slice(0, 24);
  }

  private filePath(
    workflowName: string,
    stateName: string,
    initialParams: Record<string, unknown>,
  ): string {
    return path.join(this.cacheDir, `${this.keyFor(workflowName, stateName, initialParams)}.json`);
  }
}

/**
 * Pick the longest string-typed value as the basis for a preview;
 * collapse whitespace and clip to `MAX_PREVIEW_CHARS`. Falls back to a
 * compact JSON rendering if no obvious text field exists.
 */
function buildPreview(params: Record<string, unknown>): string {
  let best = '';
  for (const v of Object.values(params)) {
    if (typeof v === 'string' && v.length > best.length) best = v;
  }
  if (!best) {
    try {
      best = JSON.stringify(params);
    } catch {
      best = '';
    }
  }
  const flat = best.replace(/\s+/g, ' ').trim();
  if (flat.length <= MAX_PREVIEW_CHARS) return flat;
  return `${flat.slice(0, MAX_PREVIEW_CHARS - 1)}…`;
}

function summariseParams(initialParams: Record<string, unknown>): string {
  const keys = Object.keys(initialParams).sort();
  if (keys.length === 0) return '(no initial params)';
  return keys
    .map((k) => {
      const v = initialParams[k];
      const text = typeof v === 'string' ? v : JSON.stringify(v);
      const trimmed = String(text).slice(0, 80);
      return `${k}=${trimmed}`;
    })
    .join('; ');
}
