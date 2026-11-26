import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createRecordEntryTool } from '../../src/tools/RecordEntryTool.js';

/**
 * record_entry is the object-record sibling of record_ids: it merges ONE
 * key→value entry into a JSON object file server-side, so an LLM never
 * has to rewrite the whole (growing) file.
 */
const tool = createRecordEntryTool();
const tmp: string[] = [];

function resultText(result: string | { content: string }): string {
  return typeof result === 'string' ? result : result.content;
}

function tmpFile(): string {
  const f = path.join(os.tmpdir(), `record-entry-${process.pid}-${tmp.length}.json`);
  tmp.push(f);
  return f;
}

afterEach(async () => {
  await Promise.all(tmp.splice(0).map((f) => fs.rm(f, { force: true })));
});

describe('record_entry', () => {
  it('creates the file and stores a scalar string value', async () => {
    const file = tmpFile();
    const res = JSON.parse(resultText(await tool.executor({ file, key: 'item-1', value: 'Wednesday, June 10, 2026 at 7:54 AM' })));
    expect(res.ok).toBe(true);
    expect(res.count).toBe(1);
    const stored = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(stored).toEqual({ 'item-1': 'Wednesday, June 10, 2026 at 7:54 AM' });
  });

  it('parses a JSON-string value into structure (the ${item_record} case)', async () => {
    const file = tmpFile();
    const record = { datetime: 'x', title: 't', content: 'c', type: 'note', links: ['https://example.com/a'], url: 'https://example.com/items/1' };
    await tool.executor({ file, key: 'item-a', value: JSON.stringify(record) });
    const stored = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(stored['item-a']).toEqual(record);
    expect(Array.isArray(stored['item-a'].links)).toBe(true);
  });

  it('accepts a value that is already an object', async () => {
    const file = tmpFile();
    await tool.executor({ file, key: 'k', value: { a: 1 } });
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ k: { a: 1 } });
  });

  it('merges successive keys without disturbing earlier ones (one bounded write each)', async () => {
    const file = tmpFile();
    await tool.executor({ file, key: 'a', value: '1' });
    await tool.executor({ file, key: 'b', value: '2' });
    const res = JSON.parse(resultText(await tool.executor({ file, key: 'c', value: '3' })));
    expect(res.count).toBe(3);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ a: '1', b: '2', c: '3' });
  });

  it('overwrites an existing key (idempotent resume)', async () => {
    const file = tmpFile();
    await tool.executor({ file, key: 'a', value: 'first' });
    await tool.executor({ file, key: 'a', value: 'second' });
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ a: 'second' });
  });

  it('op=get returns the value and presence; op=count returns the key count', async () => {
    const file = tmpFile();
    await tool.executor({ file, key: 'a', value: 'v' });
    const got = JSON.parse(resultText(await tool.executor({ file, op: 'get', key: 'a' })));
    expect(got).toMatchObject({ found: true, value: 'v' });
    const missing = JSON.parse(resultText(await tool.executor({ file, op: 'get', key: 'zzz' })));
    expect(missing).toMatchObject({ found: false, value: null });
    const count = JSON.parse(resultText(await tool.executor({ file, op: 'count' })));
    expect(count.count).toBe(1);
  });

  it('op=count on a missing file returns 0 (no throw)', async () => {
    const file = tmpFile();
    const res = JSON.parse(resultText(await tool.executor({ file, op: 'count' })));
    expect(res.count).toBe(0);
  });

  it('requires file, and key for set/get', async () => {
    await expect(tool.executor({ key: 'a', value: 'v' })).rejects.toThrow(/file/);
    await expect(tool.executor({ file: tmpFile(), value: 'v' })).rejects.toThrow(/key/);
  });

  it('keeps every entry when calls on one file overlap, and leaves no temporary file', async () => {
    const file = tmpFile();
    const keys = Array.from({ length: 20 }, (_, i) => `k${i}`);
    const results = await Promise.allSettled(keys.map((key) => tool.executor({ file, key, value: key })));
    expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    const stored = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(Object.keys(stored).sort()).toEqual([...keys].sort());
    const leftovers = (await fs.readdir(path.dirname(file))).filter((name) => name.includes(path.basename(file)) && name.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it('refuses a store that is a JSON array rather than an object', async () => {
    const file = tmpFile();
    await fs.writeFile(file, '[1,2,3]', 'utf8');
    await expect(tool.executor({ file, key: 'a', value: 'v' })).rejects.toThrow(/not a JSON object/);
  });
});
