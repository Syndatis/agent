/**
 * record_ids — deterministic, set-based ID storage for workflows.
 *
 * A collection workflow must not
 * delegate storage/de-duplication to the LLM: the model only REPORTS
 * IDs (via an Operation transition param) and this tool merges them
 * into named sets in a JSON file. These tests pin the whole contract:
 * batch parsing (array / JSON string / loose list), set semantics,
 * regex validity filtering, get/flatten ops, and the end-to-end
 * harness-provider path with `${param}` substitution as a workflow
 * provider invokes it.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { HarnessProviderExecutor } from '../../src/lib/HarnessProviderExecutor.js';
import { createRecordIdsTool } from '../../src/tools/RecordIdsTool.js';

const tool = createRecordIdsTool();

async function run(args: Record<string, unknown>): Promise<any> {
  const raw = await tool.executor(args);
  return JSON.parse(raw as string);
}

// Valid item IDs are three capitals, a dash and digits.
const ITEM_PATTERN = '^[A-Z]{3}-\\d+$';
const itemId = (seed: string) => `ITM-${seed.charCodeAt(0)}`;

describe('record_ids harness tool', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'record-ids-'));
    file = join(dir, 'collected_ids.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('creates the store on demand and de-duplicates within and across batches', async () => {
    const [a, b, c] = [itemId('a'), itemId('b'), itemId('c')];

    const first = await run({ file, key: 'june2026', ids: [a, b, a] });
    expect(first).toMatchObject({ op: 'add', key: 'june2026', added: 2, duplicates: 1, invalid: 0, count: 2 });
    expect(first.ids).toEqual([a, b]);

    const second = await run({ file, key: 'june2026', ids: [b, c] });
    expect(second).toMatchObject({ added: 1, duplicates: 1, count: 3 });
    expect(second.ids).toEqual([a, b, c]); // insertion order preserved

    // The store is plain JSON on disk — crash-safe ground truth. Every
    // add call is one collection pass, tracked as the pass cursor.
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      june2026: [a, b, c],
      __passes__: ['june2026:2'],
    });
  });

  it('accepts a JSON-array STRING (how provider substitution renders an array param)', async () => {
    const [a, b] = [itemId('d'), itemId('e')];
    const res = await run({ file, key: 'may2026', ids: JSON.stringify([a, b], null, 2) });
    expect(res).toMatchObject({ added: 2, count: 2 });
    expect(res.ids).toEqual([a, b]);
  });

  it('accepts a loose comma/whitespace-separated list', async () => {
    const [a, b] = [itemId('f'), itemId('g')];
    const res = await run({ file, key: 'k', ids: `${a}, ${b}\n` });
    expect(res.ids).toEqual([a, b]);
  });

  it('drops IDs failing the validity pattern and counts them as invalid', async () => {
    const good = itemId('h');
    const res = await run({ file, key: 'k', ids: [good, 'ITM-short', 'garbage'], pattern: ITEM_PATTERN });
    expect(res).toMatchObject({ added: 1, invalid: 2, count: 1 });
    expect(res.ids).toEqual([good]);
  });

  it('an empty batch still initialises the set and still counts as a pass', async () => {
    const res = await run({ file, key: 'june2026', ids: '[]' });
    expect(res).toMatchObject({ added: 0, duplicates: 0, count: 0, ids: [], passes: 1 });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ june2026: [], __passes__: ['june2026:1'] });
  });

  it('nested arrays and {id} objects in a batch are flattened, not String()-mangled', async () => {
    const [a, b, c] = [itemId('v'), itemId('w'), itemId('z')];
    // A weak model emitting [[a, b], {id: c}, null] must yield all three
    // IDs, not one comma-joined token that fails the validity pattern.
    const res = await run({ file, key: 'k', ids: [[a, b], { id: c }, null], pattern: ITEM_PATTERN });
    expect(res).toMatchObject({ added: 3, invalid: 0 });
    expect(res.ids).toEqual([a, b, c]);
  });

  it('op=get reads one set without modifying; op=flatten unions all sets', async () => {
    const [a, b, c] = [itemId('i'), itemId('j'), itemId('k')];
    await run({ file, key: 'june2026', ids: [a, b] });
    await run({ file, key: 'may2026', ids: [b, c] }); // b spans the month boundary

    const got = await run({ file, op: 'get', key: 'may2026' });
    expect(got).toMatchObject({ op: 'get', count: 2, ids: [b, c] });

    const flat = await run({ file, op: 'flatten' });
    expect(flat).toMatchObject({ op: 'flatten', count: 3, sets: { june2026: 2, may2026: 2 } });
    expect(flat.ids).toEqual([a, b, c]);
  });

  it('flatten/get on a missing store are empty, not errors', async () => {
    expect(await run({ file, op: 'flatten' })).toMatchObject({ count: 0, ids: [] });
    expect(await run({ file, op: 'get', key: 'nope' })).toMatchObject({ count: 0, ids: [] });
  });

  it('rejects unknown ops and a missing key for add/get', async () => {
    await expect(run({ file, op: 'destroy', key: 'k' })).rejects.toThrow(/unknown op/);
    await expect(run({ file, op: 'add' })).rejects.toThrow(/requires a "key"/);
  });

  it('op=complete marks a month finished for resume-skip; get/add report the flag', async () => {
    const a = itemId('n');
    await run({ file, key: 'june2026', ids: [a] });
    expect(await run({ file, op: 'get', key: 'june2026' })).toMatchObject({ complete: false });

    const done = await run({ file, op: 'complete', key: 'june2026' });
    expect(done).toMatchObject({ op: 'complete', complete: true, count: 1, ids: [a] });
    expect(await run({ file, op: 'get', key: 'june2026' })).toMatchObject({ complete: true, ids: [a] });

    // Idempotent — no duplicate completion entries on disk.
    await run({ file, op: 'complete', key: 'june2026' });
    expect(JSON.parse(readFileSync(file, 'utf8')).__completed__).toEqual(['june2026']);

    // A late add still works and carries the flag.
    expect(await run({ file, key: 'june2026', ids: [itemId('o')] })).toMatchObject({ complete: true, count: 2 });
  });

  it('op=complete initialises a missing set; the reserved key is protected and excluded from flatten', async () => {
    const a = itemId('p');
    await run({ file, op: 'complete', key: 'april2026' }); // finished empty month
    await run({ file, key: 'may2026', ids: [a] });

    const flat = await run({ file, op: 'flatten' });
    expect(flat).toMatchObject({ count: 1, ids: [a], sets: { april2026: 0, may2026: 1 }, completed: ['april2026'] });
    expect(flat.sets.__completed__).toBeUndefined();

    await expect(run({ file, key: '__completed__', ids: [] })).rejects.toThrow(/reserved key/);
  });

  it('op=llm_verify records the model claim; op=complete subsumes (clears) it', async () => {
    const a = itemId('q');
    await run({ file, key: 'june2026', ids: [a] });

    const claimed = await run({ file, op: 'llm_verify', key: 'june2026' });
    expect(claimed).toMatchObject({ op: 'llm_verify', llmVerified: true, complete: false, rejected: false, count: 1 });
    expect(await run({ file, op: 'get', key: 'june2026' })).toMatchObject({ llmVerified: true, complete: false });
    expect(JSON.parse(readFileSync(file, 'utf8')).__llm_verified__).toEqual(['june2026']);

    // Human confirmation: complete=true, the now-redundant claim is cleared.
    const confirmed = await run({ file, op: 'complete', key: 'june2026' });
    expect(confirmed).toMatchObject({ complete: true, llmVerified: false });
    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    expect(onDisk.__completed__).toEqual(['june2026']);
    expect(onDisk.__llm_verified__).toEqual([]);
  });

  it('op=reject clears both verification marks, keeps the IDs, and leaves a sticky rejected mark', async () => {
    const [a, b] = [itemId('r'), itemId('s')];
    await run({ file, key: 'may2026', ids: [a, b] });
    await run({ file, op: 'llm_verify', key: 'may2026' });

    const rejected = await run({ file, op: 'reject', key: 'may2026' });
    expect(rejected).toMatchObject({
      op: 'reject', llmVerified: false, complete: false, rejected: true,
      count: 2, ids: [a, b], // IDs survive — healing resumes past them
    });
    const onDisk = JSON.parse(readFileSync(file, 'utf8'));
    expect(onDisk.__llm_verified__).toEqual([]);
    expect(onDisk.__rejected__).toEqual(['may2026']);
    expect(onDisk.may2026).toEqual([a, b]);

    // The sticky mark survives later adds and a successful second pass.
    expect(await run({ file, key: 'may2026', ids: [itemId('t')] })).toMatchObject({ rejected: true, count: 3 });
    expect(await run({ file, op: 'complete', key: 'may2026' })).toMatchObject({ complete: true, rejected: true });
  });

  it('all bookkeeping keys are reserved and excluded from flatten', async () => {
    const a = itemId('u');
    await run({ file, key: 'june2026', ids: [a] });
    await run({ file, op: 'llm_verify', key: 'june2026' });
    await run({ file, op: 'reject', key: 'march2026' });

    const flat = await run({ file, op: 'flatten' });
    expect(flat).toMatchObject({ count: 1, ids: [a], llmVerified: ['june2026'], rejected: ['march2026'] });
    expect(Object.keys(flat.sets).sort()).toEqual(['june2026', 'march2026'].sort());

    for (const reserved of ['__completed__', '__llm_verified__', '__rejected__', '__passes__']) {
      await expect(run({ file, op: 'get', key: reserved })).rejects.toThrow(/reserved key/);
    }
  });

  it('refuses to treat a corrupt (non-object) store as empty', async () => {
    writeFileSync(file, '["not", "an", "object"]');
    await expect(run({ file, key: 'k', ids: [] })).rejects.toThrow(/not a JSON object/);
  });

  it('refuses a corrupt set VALUE instead of silently erasing it on the next write', async () => {
    writeFileSync(file, '{"june2026": "ITM-1 ITM-2"}');
    await expect(run({ file, key: 'may2026', ids: [] })).rejects.toThrow(/not an array/);
    // The store was never rewritten — the corrupt-but-recoverable data survives.
    expect(readFileSync(file, 'utf8')).toBe('{"june2026": "ITM-1 ITM-2"}');
  });

  it('tracks passes as the loop cursor: add increments, reject resets to min(ids, passes)', async () => {
    const [a, b, c] = [itemId('1'), itemId('2'), itemId('3')];
    // Sparse set: 4 passes but only 1 unique ID.
    await run({ file, key: 'k', ids: [a] });
    await run({ file, key: 'k', ids: [] });
    await run({ file, key: 'k', ids: [a] });
    const sparse = await run({ file, key: 'k', ids: [] });
    expect(sparse).toMatchObject({ count: 1, passes: 4 });
    // Reject: the heal replays min(1, 4) = 1 pass — cursor resets to match.
    expect(await run({ file, op: 'reject', key: 'k' })).toMatchObject({ passes: 1, rejected: true });

    // Dense set: 1 pass records 3 IDs → passes stays the small bound.
    const dense = await run({ file, key: 'dense', ids: [a, b, c] });
    expect(dense).toMatchObject({ count: 3, passes: 1 });
    expect(await run({ file, op: 'reject', key: 'dense' })).toMatchObject({ passes: 1 });
    expect(await run({ file, op: 'get', key: 'dense' })).toMatchObject({ passes: 1, count: 3 });
  });

  it('op=flatten with excludeFile drops IDs already present as keys (incremental runs)', async () => {
    const [a, b] = [itemId('4'), itemId('5')];
    await run({ file, key: 'june2026', ids: [a, b] });
    const processed = join(dir, 'processed.json');
    writeFileSync(processed, JSON.stringify({ [a]: '2026-06-01' })); // a already processed

    const flat = await run({ file, op: 'flatten', excludeFile: processed });
    expect(flat).toMatchObject({ count: 1, ids: [b], excluded: 1 });

    // Missing exclusion file = no exclusions, not an error.
    const noFile = await run({ file, op: 'flatten', excludeFile: join(dir, 'nope.json') });
    expect(noFile).toMatchObject({ count: 2, excluded: 0 });
  });

  it('concurrent adds to one set lose no IDs and count every pass', async () => {
    const batches = Array.from({ length: 20 }, (_, i) => [`ITM-${i}`, `ITM-${i + 100}`]);
    const results = await Promise.allSettled(batches.map((ids) => run({ file, key: 'june2026', ids })));
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const got = await run({ file, op: 'get', key: 'june2026' });
    expect(got).toMatchObject({ count: 40, passes: 20 });
    expect([...got.ids].sort()).toEqual(batches.flat().sort());
  });

  it('end-to-end through HarnessProviderExecutor with ${param} substitution (the workflow path)', async () => {
    const a = itemId('m');
    const executor = new HarnessProviderExecutor();
    const params = new Map<string, unknown>([
      ['projectFolder', dir],
      ['current_month', { label: 'June 2026', file: 'june2026' }],
      ['reported_ids', [a, a, 'bogus']],
    ]);

    // A record_ids provider as a collection workflow declares it.
    const result = await executor.execute(
      {
        type: 'harness',
        tool: 'record_ids',
        args: {
          op: 'add',
          file: '${projectFolder}/collected_ids.json',
          key: '${current_month.file}',
          ids: '${reported_ids}',
          pattern: ITEM_PATTERN,
        },
      } as never,
      { params, allowTrusted: true },
    );

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ key: 'june2026', added: 1, duplicates: 1, invalid: 1, count: 1, passes: 1 });
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ june2026: [a], __passes__: ['june2026:1'] });
  });
});
