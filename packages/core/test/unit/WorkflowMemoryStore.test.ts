import fs from 'fs';
import os from 'os';
import path from 'path';

import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';

import { FileService } from '../../src/services/FileService';
import { WorkflowMemoryStore } from '../../src/services/WorkflowMemoryStore';

/**
 * Point the store's base dir at a throwaway directory (via FileService,
 * which is the single source of the ~/.synagent path) so the real file I/O
 * is exercised without touching the user's home. NB: os.homedir() ignores a
 * mid-process $HOME change, so we stub FileService.getSynagentDir directly.
 */
let tmpHome: string;

beforeAll(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'synagent-memstore-'));
  vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(tmpHome);
});

afterAll(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpHome, { recursive: true, force: true });
});

describe('WorkflowMemoryStore', () => {
  it('computeKey: null without config, bare id for workflow scope', () => {
    expect(WorkflowMemoryStore.computeKey('coding-council', undefined, '/repo')).toBeNull();
    expect(WorkflowMemoryStore.computeKey('coding-council', { scope: 'workflow' })).toBe('coding-council');
  });

  it('computeKey: workflow+project partitions by project, needs a folder', () => {
    const config = { scope: 'workflow+project' as const };
    expect(WorkflowMemoryStore.computeKey('coding-council', config)).toBeNull();
    const a = WorkflowMemoryStore.computeKey('coding-council', config, '/repo/a');
    const b = WorkflowMemoryStore.computeKey('coding-council', config, '/repo/b');
    expect(a).toMatch(/^coding-council__[0-9a-f]{12}$/);
    expect(a).not.toBe(b);
    // Stable + path-normalised (trailing slash collapses to the same key).
    expect(WorkflowMemoryStore.computeKey('coding-council', config, '/repo/a/')).toBe(a);
  });

  it('round-trips a memory object through disk', async () => {
    const key = WorkflowMemoryStore.computeKey('coding-council', { scope: 'workflow+project' }, '/repo/x')!;
    expect(await WorkflowMemoryStore.load(key)).toEqual({});

    await WorkflowMemoryStore.save(key, { findings: 'auth uses JWT', decisions: 'keep zod' });
    expect(await WorkflowMemoryStore.load(key)).toEqual({ findings: 'auth uses JWT', decisions: 'keep zod' });

    // Overwrite replaces the whole object.
    await WorkflowMemoryStore.save(key, { findings: 'updated' });
    expect(await WorkflowMemoryStore.load(key)).toEqual({ findings: 'updated' });
  });

  it('load moves a corrupt file aside and returns empty', async () => {
    const key = 'corrupt-key';
    const dir = path.join(tmpHome, 'iterative-memory');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${key}.json`), '{ not json', 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await WorkflowMemoryStore.load(key)).toEqual({});
    warn.mockRestore();
    expect(fs.readFileSync(path.join(dir, `${key}.json.corrupt`), 'utf8')).toBe('{ not json');
    expect(fs.existsSync(path.join(dir, `${key}.json`))).toBe(false);
  });

  it('overlapping saves of one key leave the last one, whole', async () => {
    const key = 'overlap-key';
    const long = { findings: 'x'.repeat(1_000_000) };
    const short = { findings: 'short' };
    for (let i = 0; i < 20; i++) {
      await Promise.all([WorkflowMemoryStore.save(key, long), WorkflowMemoryStore.save(key, short)]);
      expect(await WorkflowMemoryStore.load(key)).toEqual(short);
    }
    const dir = path.join(tmpHome, 'iterative-memory');
    expect(fs.readdirSync(dir).filter((f) => f.includes('overlap-key'))).toEqual(['overlap-key.json']);
  });

  it('keys that differ only in unsafe characters keep separate memory', async () => {
    await WorkflowMemoryStore.save('team a', { who: 'space' });
    await WorkflowMemoryStore.save('team/a', { who: 'slash' });
    await WorkflowMemoryStore.save('team_a', { who: 'underscore' });
    expect(await WorkflowMemoryStore.load('team a')).toEqual({ who: 'space' });
    expect(await WorkflowMemoryStore.load('team/a')).toEqual({ who: 'slash' });
    expect(await WorkflowMemoryStore.load('team_a')).toEqual({ who: 'underscore' });
  });

  it('reads memory saved under the earlier file name of a key', async () => {
    const dir = path.join(tmpHome, 'iterative-memory');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'Old_Flow.json'), JSON.stringify({ kept: 'yes' }), 'utf8');
    expect(await WorkflowMemoryStore.load('Old Flow')).toEqual({ kept: 'yes' });
    await WorkflowMemoryStore.save('Old Flow', { kept: 'updated' });
    expect(await WorkflowMemoryStore.load('Old Flow')).toEqual({ kept: 'updated' });
  });
});
