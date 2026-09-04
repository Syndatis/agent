import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { ProviderContext } from '@syndatis-agent/core/types/provider';
import { afterEach, describe, expect, it } from 'vitest';

import { HarnessProviderExecutor } from '../../src/lib/HarnessProviderExecutor.js';

/**
 * End-to-end check of the merge mitigation as a collection workflow
 * wires it: an Operation reports `post_record` (an object) and
 * `post_datetime` (a string); a Decision with a record_entry harness
 * provider substitutes them into args and merges ONE bounded entry into
 * post_contents.json / all_dates.json. This exercises the real
 * substitution path (object param → coerceSubstitutionValue JSON →
 * record_entry parse), which is what makes the whole-file-rewrite (and
 * its mid-stream truncation loop) unnecessary.
 */
const exec = new HarnessProviderExecutor();
const dirs: string[] = [];

async function tmpDir(): Promise<string> {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'scraper-merge-'));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
});

function ctx(params: Record<string, unknown>): ProviderContext {
  return { params: new Map(Object.entries(params)), memory: undefined } as unknown as ProviderContext;
}

describe('scraper merge wiring — record_entry via harness provider', () => {
  it('record_post_content merges the reported object into post_contents.json', async () => {
    const projectFolder = await tmpDir();
    const post = {
      datetime: 'Wednesday, June 10, 2026 at 7:54 AM',
      title: 'Ależ ripost',
      content: 'full post text here',
      type: 'text_post',
      links: ['https://example.com/a'],
      url: 'https://example.com/p/posts/abc123',
    };
    const provider = {
      type: 'harness',
      tool: 'record_entry',
      args: {
        file: '${projectFolder}/post_contents.json',
        key: '${current_post_id}',
        value: '${post_record}',
      },
    };
    const res = await exec.execute(provider as never, ctx({ projectFolder, current_post_id: 'pfbidXYZ', post_record: post }));
    expect(res.success).toBe(true);

    const stored = JSON.parse(await fs.readFile(path.join(projectFolder, 'post_contents.json'), 'utf8'));
    // The object round-trips through ${post_record} → JSON → parsed structure.
    expect(stored.pfbidXYZ).toEqual(post);
    expect(Array.isArray(stored.pfbidXYZ.links)).toBe(true);
  });

  it('record_post_date merges the datetime string into all_dates.json and returns the running count', async () => {
    const projectFolder = await tmpDir();
    const provider = {
      type: 'harness',
      tool: 'record_entry',
      args: {
        file: '${projectFolder}/all_dates.json',
        key: '${current_post_id}',
        value: '${post_datetime}',
      },
    };
    await exec.execute(provider as never, ctx({ projectFolder, current_post_id: 'pfbid1', post_datetime: 'Sunday, May 31, 2026 at 3:08 PM' }));
    const res = await exec.execute(provider as never, ctx({ projectFolder, current_post_id: 'pfbid2', post_datetime: 'unknown' }));
    expect(res.success).toBe(true);
    // result.count (mapped to total_dated_count by the workflow) reflects all entries so far.
    expect((res.data as { count: number }).count).toBe(2);

    const stored = JSON.parse(await fs.readFile(path.join(projectFolder, 'all_dates.json'), 'utf8'));
    expect(stored).toEqual({ pfbid1: 'Sunday, May 31, 2026 at 3:08 PM', pfbid2: 'unknown' });
  });
});
