/**
 * Record Entry Tool
 *
 * Deterministic, atomic per-key merge into a JSON object file:
 *
 *   { "<key>": <value>, "<key2>": <value2>, ... }
 *
 * The object-record sibling of `record_ids`. Designed so an LLM only
 * ever REPORTS one entry (e.g. one item's record via an Operation
 * state's transition parameter) and the read-modify-write of the whole
 * file stays here: a model that rewrites an ever-growing file as one
 * streamed tool-call argument eventually runs out of output tokens
 * mid-write, while one bounded entry per call always fits.
 *
 * Use from a Decision.decisionProvider / Foreach.collectionProvider as a
 * `{ type: 'harness', tool: 'record_entry', args: { ... } }` provider.
 * Calls on the same file are serialised, so a parallel Foreach can record
 * one entry per element.
 *
 * Operations:
 * - set    — merge value into the object at `key` (file created on
 *            demand; an existing key is overwritten, so retries/resumes
 *            are idempotent). Default op.
 * - get    — return the value at `key` (and whether it was present)
 *            without modifying anything.
 * - count  — return the number of keys in the file (0 if it is missing).
 *
 * `value` may arrive as a real object/array (passed straight through),
 * as a JSON string (e.g. an object substituted via `${item_record}`,
 * which the param substitution JSON-stringifies), or as a plain scalar
 * string (e.g. a date `${item_date}`). JSON-looking strings are parsed;
 * everything else is stored verbatim.
 */

import { promises as fs } from 'node:fs';

import type { Tool } from '@syndatis-agent/core/classes/LLMExecutor';

import { withFileLock, writeFileAtomic } from '../lib/atomic-file.js';
import { harnessPath } from '../lib/working-directory.js';

type JsonObject = Record<string, unknown>;

async function readObject(file: string): Promise<JsonObject> {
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
    // Refuse rather than coerce: the next set rewrites the whole file, so
    // silently treating a hand-edited/truncated store as {} would erase it.
    throw new Error(`record_entry store ${file} is not a JSON object`);
  }
  return parsed as JsonObject;
}

/**
 * Interpret the reported value. Objects/arrays pass through. Strings
 * that look like JSON (`{`/`[`) are parsed — that is the common case,
 * since substituting an object param (`${item_record}`) renders it as a
 * JSON string. A parse failure (or a non-JSON-looking string such as a
 * date) is stored verbatim.
 */
function coerceValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Not valid JSON after all — store the raw string.
    }
  }
  return value;
}

/**
 * Create the record_entry tool.
 *
 * @returns Tool definition for use in state machine workflows
 */
export function createRecordEntryTool(): Tool {
  return {
    name: 'record_entry',
    description:
      'Deterministically merge ONE key→value entry into a JSON object file ({ "<key>": <value>, ... }), atomically (read-modify-write via a temporary file + rename; calls on one file run one at a time). The object-record sibling of record_ids: the LLM reports a single entry and storage stays server-side, so the model never rewrites the whole file (a large streamed write runs out of output tokens mid-string). op=set (default) writes file[key]=value (overwrites → resume-safe); op=get reads file[key]; op=count returns the number of keys. value may be a JSON object/array, a JSON string, or a plain scalar string — JSON-looking strings are parsed, everything else is stored verbatim.',
    parameters: [
      {
        name: 'file',
        type: 'string',
        description: 'Path of the JSON object store ({ "<key>": <value>, ... }), absolute or relative to the run\'s working directory. Created on demand by op=set.',
        required: true,
      },
      {
        name: 'op',
        type: 'string',
        description: 'Operation: "set" (default) merges value at key; "get" reads the value at key; "count" returns the number of keys.',
        required: false,
      },
      {
        name: 'key',
        type: 'string',
        description: 'Which entry to operate on. Required for set and get; ignored by count.',
        required: false,
      },
      {
        name: 'value',
        type: 'string',
        description: 'For op=set: the entry value. A JSON object/array, a JSON string, or a plain scalar string. JSON-looking strings are parsed and stored as structure; other strings are stored verbatim.',
        required: false,
      },
    ],
    executor: async (params: Record<string, unknown>): Promise<string> => {
      const { file, op = 'set', key, value } = params as {
        file?: string;
        op?: string;
        key?: string;
        value?: unknown;
      };
      if (!file || typeof file !== 'string') {
        throw new Error('record_entry requires a "file" path');
      }
      const store = harnessPath(file);

      return withFileLock(store, async () => {
        const obj = await readObject(store);

        if (op === 'count') {
          return JSON.stringify({ ok: true, op, file, count: Object.keys(obj).length });
        }

        if (!key || typeof key !== 'string') {
          throw new Error(`record_entry op=${op} requires a "key"`);
        }

        if (op === 'get') {
          const found = Object.prototype.hasOwnProperty.call(obj, key);
          return JSON.stringify({ ok: true, op, file, key, found, value: found ? obj[key] : null, count: Object.keys(obj).length });
        }

        if (op !== 'set') {
          throw new Error(`record_entry: unknown op '${op}' (expected set, get or count)`);
        }

        if (value === undefined) {
          throw new Error('record_entry op=set requires a "value"');
        }

        obj[key] = coerceValue(value);
        await writeFileAtomic(store, JSON.stringify(obj, null, 2) + '\n');
        return JSON.stringify({ ok: true, op, file, key, count: Object.keys(obj).length });
      });
    },
  };
}
