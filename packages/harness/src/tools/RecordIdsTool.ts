/**
 * Record IDs Tool
 *
 * Deterministic, set-based ID accumulator for collection workflows.
 * Maintains a JSON file of named, de-duplicated string-ID sets:
 *
 *   { "<key>": ["id1", "id2", ...], ... }
 *
 * Designed so an LLM only ever has to REPORT IDs (e.g. via an Operation
 * state's transition parameters) — storage, de-duplication and
 * consolidation are plain TypeScript here, never model work. Use from a
 * Decision.decisionProvider / Foreach.collectionProvider as a
 * `{ type: 'harness', tool: 'record_ids', ... }` provider. Calls on the
 * same file are serialised, so concurrent Foreach elements cannot lose
 * each other's IDs.
 *
 * Operations:
 * - add        — merge a batch of IDs into the set at `key` (file and set
 *                are created on demand; insertion order is preserved)
 * - get        — return the set at `key` without modifying anything
 * - llm_verify — record that the MODEL believes the set at `key` is
 *                finished (reserved "__llm_verified__" key); awaiting
 *                human confirmation
 * - complete   — record the HUMAN's confirmation that the set at `key`
 *                is finished (reserved "__completed__" key; clears the
 *                now-subsumed llm_verify mark) so a re-run can skip it
 * - reject     — record a NEGATIVE human verification: clears the
 *                llm_verify (and any complete) mark and adds a sticky
 *                "__rejected__" mark so the workflow knows this set
 *                needs extra care; the IDs themselves are kept
 * - flatten    — return the de-duplicated union of every set in the file
 *
 * Verification model: `llmVerified` and `complete` are the two halves of
 * a four-eyes check (model claim + human confirmation). A set that is
 * `llmVerified` but not `complete` means the run stopped while waiting
 * for the human — resume straight into the confirmation step.
 */

import { promises as fs } from 'node:fs';

import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';

import { withFileLock, writeFileAtomic } from '../lib/atomic-file.js';
import { harnessPath } from '../lib/working-directory.js';

type IdSets = Record<string, string[]>;

/**
 * Reserved bookkeeping keys inside the store. Each lists set keys
 * carrying that mark. Kept inside the same file (and the same string[]
 * shape) so the store stays a single crash-safe ground truth for
 * re-runs: completed = human-confirmed finished; llm_verified = model
 * claims finished, human confirmation pending; rejected = the human
 * rejected a finish claim at least once (sticky — signals extra care).
 */
const COMPLETED_KEY = '__completed__';
const LLM_VERIFIED_KEY = '__llm_verified__';
const REJECTED_KEY = '__rejected__';
/**
 * Per-set pass counter, encoded as "key:N" strings so it fits the
 * string[] store shape. One op=add call = one pass of the collection
 * loop, so N is the loop's true position — unlike the ID count, which
 * diverges from it whenever a pass records several IDs or none. Resume /
 * healing fast-forwards min(ids, passes) passes: never past the cursor,
 * deliberately short when the ID count is the smaller bound.
 */
const PASSES_KEY = '__passes__';
const RESERVED_KEYS = new Set([COMPLETED_KEY, LLM_VERIFIED_KEY, REJECTED_KEY, PASSES_KEY]);

function hasMark(sets: IdSets, markKey: string, key: string): boolean {
  return (sets[markKey] ?? []).includes(key);
}

function addMark(sets: IdSets, markKey: string, key: string): void {
  if (!hasMark(sets, markKey, key)) sets[markKey] = [...(sets[markKey] ?? []), key];
}

function removeMark(sets: IdSets, markKey: string, key: string): void {
  if (hasMark(sets, markKey, key)) sets[markKey] = (sets[markKey] ?? []).filter((k) => k !== key);
}

function marks(sets: IdSets, key: string): { complete: boolean; llmVerified: boolean; rejected: boolean; passes: number } {
  return {
    complete: hasMark(sets, COMPLETED_KEY, key),
    llmVerified: hasMark(sets, LLM_VERIFIED_KEY, key),
    rejected: hasMark(sets, REJECTED_KEY, key),
    passes: getPasses(sets, key),
  };
}

function getPasses(sets: IdSets, key: string): number {
  const entry = (sets[PASSES_KEY] ?? []).find((e) => e.startsWith(`${key}:`));
  const n = entry ? Number(entry.slice(key.length + 1)) : 0;
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function setPasses(sets: IdSets, key: string, n: number): void {
  const rest = (sets[PASSES_KEY] ?? []).filter((e) => !e.startsWith(`${key}:`));
  if (n > 0) rest.push(`${key}:${n}`);
  sets[PASSES_KEY] = rest;
}

/**
 * Recursively collect ID strings out of an arbitrarily shaped value:
 * nested arrays are flattened (weak models sometimes emit
 * [["id1","id2"]], which String() would mangle into one comma-joined
 * token), objects contribute their `id` field if present, null /
 * undefined are dropped.
 */
function collectIds(value: unknown, out: string[]): void {
  if (value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const v of value) collectIds(v, out);
    return;
  }
  if (typeof value === 'string') {
    const t = value.trim();
    if (t) out.push(t);
    return;
  }
  if (typeof value === 'object') {
    const id = (value as Record<string, unknown>).id;
    if (typeof id === 'string' && id.trim()) out.push(id.trim());
    return;
  }
  const s = String(value).trim();
  if (s) out.push(s);
}

/**
 * Accept the batch in whatever shape the provider substitution produced:
 * a real (possibly nested) array, a JSON-array string (params render
 * through JSON.stringify), or a loose whitespace/comma-separated list.
 * Quotes and brackets left over from a half-JSON paste are treated as
 * separators so a sloppy report still yields clean IDs.
 */
function parseIds(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (typeof raw !== 'string') {
    const out: string[] = [];
    collectIds(raw, out);
    return out;
  }
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) {
        const out: string[] = [];
        collectIds(arr, out);
        return out;
      }
    } catch {
      // Fall through to separator splitting.
    }
  }
  return trimmed.split(/[\s,;"'[\]]+/).filter(Boolean);
}

async function readSets(file: string): Promise<IdSets> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
  if (!text.trim()) return {};
  const parsed = JSON.parse(text) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`record_ids store ${file} is not a JSON object of sets`);
  }
  const sets: IdSets = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!Array.isArray(value)) {
      // Refuse rather than coerce to []: the next mutating op rewrites the
      // whole file, so silently reading a hand-edited/truncated set as
      // empty would permanently erase it on disk.
      throw new Error(`record_ids store ${file}: value at key "${key}" is not an array`);
    }
    sets[key] = value.map((v) => String(v));
  }
  return sets;
}

async function writeSets(file: string, sets: IdSets): Promise<void> {
  await writeFileAtomic(file, JSON.stringify(sets, null, 2) + '\n');
}

/**
 * Create the record_ids tool.
 *
 * @returns Tool definition for use in state machine workflows
 */
export function createRecordIdsTool(): Tool {
  return {
    name: 'record_ids',
    description:
      'Maintain named, de-duplicated string-ID sets in a JSON file. op=add merges a reported batch into the set at `key`; op=get returns one set with its verification marks; op=llm_verify records the model\'s claim that a set is finished; op=complete records the human\'s confirmation (re-runs skip the set); op=reject records a negative human verification (clears llm_verify, sticky rejected mark, keeps the IDs); op=flatten returns the union of all sets. Workflow-side service node — storage, de-duplication and resume bookkeeping stay deterministic so an LLM only has to report IDs.',
    parameters: [
      {
        name: 'file',
        type: 'string',
        description: 'Path of the JSON store holding the sets ({ "<key>": ["id", ...] }), absolute or relative to the run\'s working directory. Created on demand by op=add.',
        required: true,
      },
      {
        name: 'op',
        type: 'string',
        description: 'Operation: "add" (default) merges ids into the set at key; "get" reads the set at key; "llm_verify" records the model\'s finish claim; "complete" records the human confirmation (for resume-skip); "reject" records a negative human verification; "flatten" returns the de-duplicated union of every set.',
        required: false,
      },
      {
        name: 'key',
        type: 'string',
        description: 'Which set to operate on. Required for every op except flatten.',
        required: false,
      },
      {
        name: 'ids',
        type: 'string',
        description: 'The batch to merge for op=add: a JSON array, or a whitespace/comma-separated list. An empty batch is valid (it still initialises the set).',
        required: false,
      },
      {
        name: 'pattern',
        type: 'string',
        description: 'Optional regex (full-match recommended, e.g. "^[A-Z]{3}-\\d+$"); reported IDs that do not match are dropped and counted as invalid.',
        required: false,
      },
      {
        name: 'excludeFile',
        type: 'string',
        description: 'For op=flatten: path of a JSON object file (absolute or relative to the run\'s working directory); union IDs present as keys in it are dropped (reported as `excluded`). Lets incremental runs skip already-processed IDs. Missing file = no exclusions.',
        required: false,
      },
    ],
    executor: async (params: Record<string, unknown>): Promise<string> => {
      const { file, op = 'add', key, ids, pattern, excludeFile } = params as {
        file: string;
        op?: string;
        key?: string;
        ids?: unknown;
        pattern?: string;
        excludeFile?: string;
      };
      if (!file || typeof file !== 'string') {
        throw new Error('record_ids requires a "file" path');
      }
      const store = harnessPath(file);

      return withFileLock(store, async () => {
        const sets = await readSets(store);

        if (op === 'flatten') {
          let union: string[] = [];
          const seen = new Set<string>();
          const counts: Record<string, number> = {};
          for (const [setKey, setIds] of Object.entries(sets)) {
            if (RESERVED_KEYS.has(setKey)) continue;
            counts[setKey] = setIds.length;
            for (const id of setIds) {
              if (!seen.has(id)) {
                seen.add(id);
                union.push(id);
              }
            }
          }
          // Incremental runs: drop IDs already present as keys in the
          // exclusion file (e.g. a record_entry store of the items a previous
          // run already processed). Missing/empty exclusion file = no exclusions.
          let excluded = 0;
          if (excludeFile && typeof excludeFile === 'string') {
            let done: Record<string, unknown> = {};
            try {
              const text = await fs.readFile(harnessPath(excludeFile), 'utf8');
              const parsed = text.trim() ? JSON.parse(text) : {};
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) done = parsed as Record<string, unknown>;
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
            }
            const before = union.length;
            union = union.filter((id) => !(id in done));
            excluded = before - union.length;
          }
          return JSON.stringify({
            op, file, sets: counts,
            completed: sets[COMPLETED_KEY] ?? [],
            llmVerified: sets[LLM_VERIFIED_KEY] ?? [],
            rejected: sets[REJECTED_KEY] ?? [],
            excluded,
            count: union.length,
            ids: union,
          });
        }

        if (!key || typeof key !== 'string') {
          throw new Error(`record_ids op=${op} requires a "key"`);
        }
        if (RESERVED_KEYS.has(key)) {
          throw new Error(`record_ids: "${key}" is a reserved key`);
        }

        if (op === 'get') {
          const existing = sets[key] ?? [];
          return JSON.stringify({ op, file, key, ...marks(sets, key), count: existing.length, ids: existing });
        }

        if (op === 'llm_verify' || op === 'complete' || op === 'reject') {
          const existing = sets[key] ?? [];
          sets[key] = existing;
          if (op === 'llm_verify') {
            addMark(sets, LLM_VERIFIED_KEY, key);
          } else if (op === 'complete') {
            // Human confirmation subsumes (and clears) the model's claim.
            addMark(sets, COMPLETED_KEY, key);
            removeMark(sets, LLM_VERIFIED_KEY, key);
          } else {
            // Negative human verification: the finish claim was wrong.
            // Clear both verification marks, leave a sticky rejected mark,
            // and KEEP the collected IDs — collection resumes past them.
            removeMark(sets, LLM_VERIFIED_KEY, key);
            removeMark(sets, COMPLETED_KEY, key);
            addMark(sets, REJECTED_KEY, key);
            // The healing pass will fast-forward min(ids, passes) passes;
            // reset the cursor to that value so the counter keeps matching
            // the loop's real position across repeated rejects.
            // Legacy stores without a pass record fall back to the ID count.
            const passes = getPasses(sets, key) || existing.length;
            setPasses(sets, key, Math.min(existing.length, passes));
          }
          await writeSets(store, sets);
          return JSON.stringify({ op, file, key, ...marks(sets, key), count: existing.length, ids: existing });
        }

        if (op !== 'add') {
          throw new Error(`record_ids: unknown op '${op}' (expected add, get, llm_verify, complete, reject or flatten)`);
        }

        const matcher = pattern ? new RegExp(pattern) : null;
        const existing = sets[key] ?? [];
        const set = new Set(existing);
        let added = 0;
        let duplicates = 0;
        let invalid = 0;
        for (const id of parseIds(ids)) {
          if (matcher && !matcher.test(id)) {
            invalid++;
            continue;
          }
          if (set.has(id)) {
            duplicates++;
            continue;
          }
          set.add(id);
          existing.push(id);
          added++;
        }
        sets[key] = existing;
        // Every add call is one pass of the collection loop (batches with
        // zero new IDs included) — advance the persisted cursor so
        // resume/healing can replay the true distance.
        setPasses(sets, key, getPasses(sets, key) + 1);
        await writeSets(store, sets);

        return JSON.stringify({
          op, file, key, added, duplicates, invalid,
          ...marks(sets, key),
          count: existing.length,
          ids: existing,
        });
      });
    },
  };
}
