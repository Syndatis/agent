import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import { beforeEach, describe, expect, it } from 'vitest';

import { HitlResponseCache } from '../../src/services/HitlResponseCache.js';

describe('HitlResponseCache', () => {
  let tmpDir: string;
  let cache: HitlResponseCache;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'hitl-cache-test-'));
    cache = new HitlResponseCache(tmpDir);
  });

  it('returns no entries for an unknown key', async () => {
    const entries = await cache.get('wf', 'state_a', { projectFolder: '/x' });
    expect(entries).toEqual([]);
  });

  it('records a response and returns it on a matching lookup', async () => {
    await cache.record(
      'wf',
      'state_a',
      { projectFolder: '/x' },
      { option: 'proceed', params: { userInput: 'optimise mmvq.cu — 10% target' } },
    );
    const entries = await cache.get('wf', 'state_a', { projectFolder: '/x' });
    expect(entries.length).toBe(1);
    expect(entries[0].option).toBe('proceed');
    expect(entries[0].params).toEqual({ userInput: 'optimise mmvq.cu — 10% target' });
    expect(entries[0].preview).toContain('optimise mmvq.cu');
    expect(entries[0].timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('scopes by workflow + state + initialParams', async () => {
    await cache.record('wf', 'state_a', { projectFolder: '/a' }, { option: 'proceed', params: { userInput: 'A' } });
    await cache.record('wf', 'state_a', { projectFolder: '/b' }, { option: 'proceed', params: { userInput: 'B' } });
    await cache.record('wf', 'state_b', { projectFolder: '/a' }, { option: 'proceed', params: { userInput: 'A2' } });
    await cache.record('other', 'state_a', { projectFolder: '/a' }, { option: 'proceed', params: { userInput: 'A3' } });

    const a = await cache.get('wf', 'state_a', { projectFolder: '/a' });
    const b = await cache.get('wf', 'state_a', { projectFolder: '/b' });
    const a2 = await cache.get('wf', 'state_b', { projectFolder: '/a' });
    const a3 = await cache.get('other', 'state_a', { projectFolder: '/a' });
    expect(a.map(e => e.params.userInput)).toEqual(['A']);
    expect(b.map(e => e.params.userInput)).toEqual(['B']);
    expect(a2.map(e => e.params.userInput)).toEqual(['A2']);
    expect(a3.map(e => e.params.userInput)).toEqual(['A3']);
  });

  it('keys are stable across initialParams property order', async () => {
    await cache.record('wf', 's', { a: 1, b: 2 }, { option: 'proceed', params: { userInput: 'first' } });
    const same = await cache.get('wf', 's', { b: 2, a: 1 });
    expect(same.length).toBe(1);
    expect(same[0].params.userInput).toBe('first');
  });

  it('returns entries newest-first', async () => {
    await cache.record('wf', 's', {}, { option: 'p', params: { userInput: 'one' } });
    await cache.record('wf', 's', {}, { option: 'p', params: { userInput: 'two' } });
    await cache.record('wf', 's', {}, { option: 'p', params: { userInput: 'three' } });
    const entries = await cache.get('wf', 's', {});
    expect(entries.map(e => e.params.userInput)).toEqual(['three', 'two', 'one']);
  });

  it('caps at the requested limit (oldest dropped)', async () => {
    for (let i = 0; i < 8; i++) {
      await cache.record('wf', 's', {}, { option: 'p', params: { userInput: `value ${i}` } }, 3);
    }
    const entries = await cache.get('wf', 's', {}, 5);
    expect(entries.length).toBe(3);
    expect(entries.map(e => e.params.userInput)).toEqual(['value 7', 'value 6', 'value 5']);
  });

  it('collapses an exact duplicate to one entry and bumps it to the top', async () => {
    await cache.record('wf', 's', {}, { option: 'p', params: { userInput: 'one' } });
    await cache.record('wf', 's', {}, { option: 'p', params: { userInput: 'two' } });
    await cache.record('wf', 's', {}, { option: 'p', params: { userInput: 'one' } });
    const entries = await cache.get('wf', 's', {});
    expect(entries.map(e => e.params.userInput)).toEqual(['one', 'two']);
  });

  it('builds a preview from the longest string-typed field', async () => {
    await cache.record(
      'wf', 's', {},
      { option: 'p', params: { tag: 'short', userInput: 'A much longer answer that should be selected as the preview' } },
    );
    const entries = await cache.get('wf', 's', {});
    expect(entries[0].preview.startsWith('A much longer answer')).toBe(true);
  });

  it('clear() wipes the cache for that exact key only', async () => {
    await cache.record('wf', 's', { projectFolder: '/a' }, { option: 'p', params: { userInput: 'A' } });
    await cache.record('wf', 's', { projectFolder: '/b' }, { option: 'p', params: { userInput: 'B' } });
    await cache.clear('wf', 's', { projectFolder: '/a' });
    expect(await cache.get('wf', 's', { projectFolder: '/a' })).toEqual([]);
    expect(await cache.get('wf', 's', { projectFolder: '/b' })).toHaveLength(1);
  });

  it('survives a malformed cache file and starts fresh', async () => {
    // Write garbage in the spot where the cache would live for this key.
    await cache.record('wf', 's', {}, { option: 'p', params: { userInput: 'ok' } });
    const files = await fs.readdir(tmpDir);
    expect(files.length).toBeGreaterThanOrEqual(1);
    const filePath = path.join(tmpDir, files[0]);
    await fs.writeFile(filePath, '{ not json', 'utf-8');
    expect(await cache.get('wf', 's', {})).toEqual([]);
    await cache.record('wf', 's', {}, { option: 'p', params: { userInput: 'recovered' } });
    const entries = await cache.get('wf', 's', {});
    expect(entries.map(e => e.params.userInput)).toEqual(['recovered']);
  });
});
