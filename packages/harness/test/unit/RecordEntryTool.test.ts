import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { createRecordEntryTool } from '../../src/tools/RecordEntryTool.js';

/**
 * record_entry is the object-record sibling of record_ids: it merges ONE
 * key→value entry into a JSON object file server-side, so an LLM never
 * has to rewrite the whole (growing) file — the anti-pattern that
 * truncates large streamed tool calls mid-string and loops forever.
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
    const res = JSON.parse(resultText(await tool.executor({ file, key: 'pfbid1', value: 'Wednesday, June 10, 2026 at 7:54 AM' })));
    expect(res.ok).toBe(true);
    expect(res.count).toBe(1);
    const stored = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(stored).toEqual({ pfbid1: 'Wednesday, June 10, 2026 at 7:54 AM' });
  });

  it('parses a JSON-string value into structure (the ${post_record} case)', async () => {
    const file = tmpFile();
    const record = { datetime: 'x', title: 't', content: 'c', type: 'text_post', links: ['http://a'], url: 'http://p/posts/1' };
    await tool.executor({ file, key: 'pfbidA', value: JSON.stringify(record) });
    const stored = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(stored.pfbidA).toEqual(record);
    expect(Array.isArray(stored.pfbidA.links)).toBe(true);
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

  it('refuses a store that is a JSON array rather than an object', async () => {
    const file = tmpFile();
    await fs.writeFile(file, '[1,2,3]', 'utf8');
    await expect(tool.executor({ file, key: 'a', value: 'v' })).rejects.toThrow(/not a JSON object/);
  });
});
