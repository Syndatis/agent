import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ProviderContext } from '@syndatis-agent/core/types/provider';
import { afterEach, describe, expect, it } from 'vitest';

import { HarnessProviderExecutor } from '../../src/lib/HarnessProviderExecutor.js';

/**
 * End-to-end check of record_entry as a collection workflow wires it: an
 * Operation reports `item_record` (an object) and `item_date` (a string);
 * a Decision with a record_entry harness provider substitutes them into
 * args and merges ONE bounded entry into items.json / dates.json. This
 * exercises the real substitution path (object param →
 * coerceSubstitutionValue JSON → record_entry parse).
 */
const exec = new HarnessProviderExecutor();
const dirs: string[] = [];

async function tmpDir(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'record-entry-provider-'));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

function ctx(params: Record<string, unknown>): ProviderContext {
  return { params: new Map(Object.entries(params)), memory: undefined } as unknown as ProviderContext;
}

describe('record_entry through the harness provider', () => {
  it('merges a reported object into an object store', async () => {
    const projectFolder = await tmpDir();
    const item = {
      datetime: 'Wednesday, June 10, 2026 at 7:54 AM',
      title: 'First item',
      content: 'item text',
      type: 'note',
      links: ['https://example.com/a'],
      url: 'https://example.com/items/abc123',
    };
    const provider = {
      type: 'harness',
      tool: 'record_entry',
      args: {
        file: '${projectFolder}/items.json',
        key: '${current_item_id}',
        value: '${item_record}',
      },
    };
    const res = await exec.execute(provider as never, ctx({ projectFolder, current_item_id: 'item-xyz', item_record: item }));
    expect(res.success).toBe(true);

    const stored = JSON.parse(await fs.readFile(path.join(projectFolder, 'items.json'), 'utf8'));
    // The object round-trips through ${item_record} → JSON → parsed structure.
    expect(stored['item-xyz']).toEqual(item);
    expect(Array.isArray(stored['item-xyz'].links)).toBe(true);
  });

  it('merges a date string into a second store and returns the running count', async () => {
    const projectFolder = await tmpDir();
    const provider = {
      type: 'harness',
      tool: 'record_entry',
      args: {
        file: '${projectFolder}/dates.json',
        key: '${current_item_id}',
        value: '${item_date}',
      },
    };
    await exec.execute(provider as never, ctx({ projectFolder, current_item_id: 'item-1', item_date: 'Sunday, May 31, 2026 at 3:08 PM' }));
    const res = await exec.execute(provider as never, ctx({ projectFolder, current_item_id: 'item-2', item_date: 'unknown' }));
    expect(res.success).toBe(true);
    // result.count reflects all entries so far.
    expect((res.data as { count: number }).count).toBe(2);

    const stored = JSON.parse(await fs.readFile(path.join(projectFolder, 'dates.json'), 'utf8'));
    expect(stored).toEqual({ 'item-1': 'Sunday, May 31, 2026 at 3:08 PM', 'item-2': 'unknown' });
  });
});
