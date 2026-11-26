import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProviderExecutorFactory } from '../../src/providers/ProviderExecutor.js';
import {
  ConsolidationStateStore,
  applySweep,
  clusterPairs,
  clustersForRun,
  emptyConsolidationState,
  markClustersReviewed,
  resolveConsolidationConfig,
  sweepNearDuplicates,
  type ConsolidationState,
} from '../../src/services/knowledge/consolidation.js';
import { KnowledgeBase } from '../../src/services/knowledge/KnowledgeBase.js';
import type { EntryMetadata, NewKnowledgeEntry } from '../../src/services/knowledge/types.js';

import { InMemoryKnowledgeStore } from './knowledgeStoreFake.js';

/**
 * The nightly near-duplicate sweep: what it pairs, what it never pairs, that
 * it probes only what changed since the last sweep, and that its state
 * survives a restart. The fake store's relevance is a bag-of-words cosine, so
 * "near-duplicate" here means nearly the same words.
 */

const T0 = Date.parse('2026-10-20T10:00:00.000Z');
const minutes = (n: number) => new Date(T0 + n * 60_000);

let store: InMemoryKnowledgeStore;
let kb: KnowledgeBase;
let dir: string;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(minutes(0));
  store = new InMemoryKnowledgeStore();
  kb = new KnowledgeBase(store, { embeddingModel: 'test-model' });
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-consolidation-'));
});

afterEach(() => {
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

const PAGED = 'The paged attention kernel reads the key cache in blocks of sixteen tokens per warp iteration on gfx1151';
const claim = (over: Partial<NewKnowledgeEntry> = {}): NewKnowledgeEntry => ({
  type: 'library', subtype: 'ml', topic: 'llama.cpp', title: 'Paged attention', content: PAGED, ...over,
});

/** Sweep at `at` and fold the result into `state`, as the server does. */
async function sweepAt(state: ConsolidationState, at: Date, options: Parameters<typeof sweepNearDuplicates>[2] = {}) {
  vi.setSystemTime(at);
  const result = await sweepNearDuplicates(kb, state, options);
  applySweep(state, result);
  return result;
}

describe('the near-duplicate sweep', () => {
  it('clusters claims that read alike and leaves the rest alone', async () => {
    const a = await kb.add(claim());
    const b = await kb.add(claim({ title: 'Paged attention blocks', content: `${PAGED} always` }));
    const c = await kb.add(claim({ topic: 'ggml', title: 'Paged attention in ggml', content: `${PAGED} and keeps the value cache alike` }));
    await kb.add(claim({ topic: 'd3', title: 'd3 scales', content: 'd3.scaleLinear maps a numeric domain onto a pixel range for axes' }));

    const state = emptyConsolidationState();
    const result = await sweepAt(state, minutes(10));

    expect(result.record).toMatchObject({ examined: 4, probed: 4, remaining: 0, clusters: 1, pending: 1 });
    expect(state.clusters).toHaveLength(1);
    const [cluster] = state.clusters;
    expect(cluster.members.map((m) => m.id).sort()).toEqual([a.id, b.id, c.id].sort());
    expect(cluster.scope).toBe('global');
    expect(cluster.strongest).toBeGreaterThanOrEqual(0.85);
    expect(cluster.members.find((m) => m.id === c.id)).toMatchObject({ path: 'library/ggml', title: 'Paged attention in ggml' });
    expect(cluster.reviewed).toBe(false);
  });

  it('probes only what changed since the last sweep, and keeps the pairs it found before', async () => {
    await kb.add(claim());
    await kb.add(claim({ title: 'Paged attention blocks', content: `${PAGED} always` }));
    const state = emptyConsolidationState();
    expect((await sweepAt(state, minutes(10))).record.probed).toBe(2);

    vi.setSystemTime(minutes(20));
    const late = await kb.add(claim({ title: 'Paged attention, again', content: `${PAGED} again` }));
    store.calls.findSimilar = 0;
    const second = await sweepAt(state, minutes(30));
    expect(second.record).toMatchObject({ probed: 1, newPairs: 2 });
    expect(store.calls.findSimilar).toBe(1);
    expect(state.clusters).toHaveLength(1);
    expect(state.clusters[0].members.map((m) => m.id)).toContain(late.id);

    // Nothing written since: nothing probed, and the cluster stays.
    const third = await sweepAt(state, minutes(40));
    expect(third.record).toMatchObject({ probed: 0, newPairs: 0, clusters: 1 });
  });

  it('caps the probes per sweep and carries the rest to the next one', async () => {
    for (let i = 0; i < 5; i++) {
      vi.setSystemTime(minutes(i));
      await kb.add(claim({ title: `Paged attention ${i}`, content: `${PAGED} variant${i}` }));
    }
    const state = emptyConsolidationState();
    const first = await sweepAt(state, minutes(10), { maxProbes: 2 });
    expect(first.record).toMatchObject({ probed: 2, remaining: 3 });
    expect(state.watermark).toBe(minutes(1).toISOString());

    const second = await sweepAt(state, minutes(11), { maxProbes: 2 });
    expect(second.record).toMatchObject({ probed: 2, remaining: 1 });
    const third = await sweepAt(state, minutes(12), { maxProbes: 2 });
    expect(third.record).toMatchObject({ probed: 1, remaining: 0 });
    // Done: the watermark moves to the listing, so the next sweep probes nothing.
    expect((await sweepAt(state, minutes(20))).record.probed).toBe(0);
  });

  it('keeps what it probed when it is cut short', async () => {
    await kb.add(claim());
    await kb.add(claim({ title: 'two', content: `${PAGED} two` }));
    const abort = new AbortController();
    abort.abort();
    const state = emptyConsolidationState();
    const result = await sweepAt(state, minutes(10), { signal: abort.signal });
    expect(result.record).toMatchObject({ probed: 0, remaining: 2, interrupted: true });
    expect(state.watermark).toBeUndefined();
  });

  it('cut short among entries written at the same instant, it leaves all of them for the next sweep', async () => {
    await kb.add(claim({ title: 'one', content: `${PAGED} one` }));
    await kb.add(claim({ title: 'two', content: `${PAGED} two` }));
    vi.setSystemTime(minutes(1));
    await kb.add(claim({ title: 'three', content: `${PAGED} three` }));
    const abort = new AbortController();
    const probe = kb.neighbours.bind(kb);
    kb.neighbours = async (text, options) => {
      abort.abort();
      return probe(text, options);
    };
    const state = emptyConsolidationState();
    expect((await sweepAt(state, minutes(10), { signal: abort.signal })).record).toMatchObject({ probed: 1, interrupted: true });
    expect(state.watermark).toBeUndefined();
    kb.neighbours = probe;
    expect((await sweepAt(state, minutes(11))).record).toMatchObject({ probed: 3, remaining: 0 });
  });

  it('pairs only entries some reader can see together', async () => {
    const llama = { scope: 'project' as const, scopeId: 'llama' };
    const rpg = { scope: 'project' as const, scopeId: 'rpg' };
    const llamaTask = { scope: 'task' as const, scopeId: 'llama:kv' };
    const rpgTask = { scope: 'task' as const, scopeId: 'rpg:ui' };
    const inLlama = await kb.add(claim({ ...llama, title: 'llama' }));
    const inRpg = await kb.add(claim({ ...rpg, title: 'rpg' }));
    const inLlamaTask = await kb.add(claim({ ...llamaTask, title: 'llama task' }));
    await kb.add(claim({ ...rpgTask, title: 'rpg task' }));

    const state = emptyConsolidationState();
    await sweepAt(state, minutes(10));
    // Two projects, or a task and another project, never meet; a project and
    // one of its own tasks do: a session in that task reads both.
    const pairOf = (p: { a: { id: string }; b: { id: string } }) => [p.a.id, p.b.id].sort().join('|');
    expect(state.pairs.map(pairOf).sort()).toEqual([
      [inLlama.id, inLlamaTask.id].sort().join('|'),
      [inRpg.id, (await kb.query({ includeAllScopes: true, scope: 'task', scopeId: 'rpg:ui' }))[0].id].sort().join('|'),
    ].sort());
    const llamaCluster = state.clusters.find((c) => c.members.some((m) => m.id === inLlama.id))!;
    // The run must stand in the task to see both.
    expect(llamaCluster).toMatchObject({ scope: 'task', scopeId: 'llama:kv' });

    // A global entry can be read with any of them; it joins ONE cluster, never
    // putting two projects together.
    vi.setSystemTime(minutes(20));
    const global = await kb.add(claim({ title: 'global', content: `${PAGED} everywhere` }));
    await sweepAt(state, minutes(30));
    expect(state.pairs).toHaveLength(6);
    expect(state.clusters).toHaveLength(2);
    expect(state.clusters.filter((c) => c.members.some((m) => m.id === global.id))).toHaveLength(1);
    for (const cluster of state.clusters) {
      const projects = new Set(cluster.members.filter((m) => m.scopeId).map((m) => m.scopeId!.split(':')[0]));
      expect(projects.size).toBe(1);
      expect(cluster.scope).toBe('task');
    }
  });

  it('never pairs the activity log or guidelines with anything', async () => {
    await kb.add(claim());
    await kb.add(claim({ type: 'activity-log', subtype: 'p', topic: 't', title: 'log' }));
    await kb.add(claim({ type: 'guideline', subtype: 'testing', topic: 'kernels', title: 'guideline' }));
    await kb.add(claim({ type: 'activity-log', subtype: 'p', topic: 't', title: 'log two' }));

    const state = emptyConsolidationState();
    const result = await sweepAt(state, minutes(10));
    expect(result.record).toMatchObject({ examined: 1, probed: 1, newPairs: 0, clusters: 0 });
  });

  it('drops a pair once either side is superseded', async () => {
    const a = await kb.add(claim());
    const b = await kb.add(claim({ title: 'two', content: `${PAGED} two` }));
    const state = emptyConsolidationState();
    await sweepAt(state, minutes(10));
    expect(state.clusters).toHaveLength(1);

    vi.setSystemTime(minutes(20));
    await kb.merge({ ids: [a.id, b.id], title: 'Paged attention', content: 'Reads the key cache in blocks of sixteen.', reason: 'duplicates' });
    const result = await sweepAt(state, minutes(30));
    expect(state.pairs).toEqual([]);
    expect(result.record.clusters).toBe(0);
  });

  it('a reviewed cluster is not proposed again, even when a sweep finishes after the review', async () => {
    await kb.add(claim());
    await kb.add(claim({ title: 'two', content: `${PAGED} two` }));
    const state = emptyConsolidationState();
    await sweepAt(state, minutes(10));
    const clusterId = state.clusters[0].id;

    // A sweep starts; a consolidation run finishes and marks the cluster while it probes.
    vi.setSystemTime(minutes(20));
    const running = await sweepNearDuplicates(kb, structuredClone(state));
    expect(markClustersReviewed(state, [clusterId], minutes(21).toISOString())).toBe(1);
    applySweep(state, running);
    expect(state.clusters[0]).toMatchObject({ id: clusterId, reviewed: true });
    expect(state.lastSweep?.pending).toBe(0);
  });

  it('lists the clusters for a run by id, place and title', async () => {
    await kb.add(claim());
    await kb.add(claim({ title: 'two', content: `${PAGED} two` }));
    const state = emptyConsolidationState();
    await sweepAt(state, minutes(10));
    const listed = JSON.parse(clustersForRun(state.clusters));
    expect(listed).toEqual([
      {
        cluster: state.clusters[0].id,
        scope: 'global',
        relevance: state.clusters[0].strongest,
        entries: expect.arrayContaining([expect.objectContaining({ path: 'library/llama.cpp', title: 'two' })]),
      },
    ]);
  });
});

describe('clustering the pairs', () => {
  const meta = (ids: string[]) =>
    new Map<string, EntryMetadata>(ids.map((id) => [id, { id, type: 'library', subtype: 'general', topic: 'ggml', scope: 'global', status: 'active', updatedAt: '2026-10-24' }]));
  const pair = (a: string, b: string, relevance = 0.9) =>
    ({ a: { id: a, title: a }, b: { id: b, title: b }, relevance, foundAt: '2026-10-24T00:00:00.000Z' });
  const members = (clusters: ReturnType<typeof clusterPairs>) => clusters.map((c) => c.members.map((m) => m.id).join(',')).sort();

  it('joins entries only when each reads alike to every other, not through a chain', () => {
    // a~b and b~c, but a and c are about different things.
    expect(members(clusterPairs([pair('a', 'b', 0.95), pair('b', 'c', 0.9)], meta(['a', 'b', 'c'])))).toEqual(['a,b']);
    expect(members(clusterPairs([pair('a', 'b'), pair('b', 'c'), pair('a', 'c')], meta(['a', 'b', 'c'])))).toEqual(['a,b,c']);
  });

  it('holds at most twelve entries', () => {
    const ids = Array.from({ length: 14 }, (_, i) => `e${String(i).padStart(2, '0')}`);
    const all = ids.flatMap((x, i) => ids.slice(i + 1).map((y) => pair(x, y)));
    const clusters = clusterPairs(all, meta(ids));
    expect(Math.max(...clusters.map((c) => c.members.length))).toBe(12);
  });
});

describe('findConflictCandidates', () => {
  it('never fetches the whole base: it lists from the metadata cache', async () => {
    const a = await kb.add(claim());
    await kb.update(a.id, { content: `${PAGED} corrected` }, 'fix');
    await kb.add(claim({ title: 'two' }));
    await kb.loadMetadata();
    const filters: Array<Record<string, unknown>> = [];
    const original = store.findObjects.bind(store);
    store.findObjects = async (type, filter, limit) => {
      filters.push(filter);
      return original(type, filter, limit);
    };
    const found = await kb.findConflictCandidates();
    expect(found.groups).toHaveLength(1);
    expect(found.groups[0].entries).toHaveLength(2);
    expect(filters.every((f) => Object.keys(f).length > 0)).toBe(true);
  });

  it('returns the most recently written groups and counts the rest', async () => {
    for (let i = 0; i < 42; i++) {
      vi.setSystemTime(minutes(i));
      await kb.add(claim({ topic: `topic-${i}`, title: `one ${i}`, content: `alpha${i} beta${i}` }));
      await kb.add(claim({ topic: `topic-${i}`, title: `two ${i}`, content: `gamma${i} delta${i}` }));
    }
    const found = await kb.findConflictCandidates();
    expect(found.groups).toHaveLength(40);
    expect(found.omittedGroups).toBe(2);
    expect(found.groups[0].topic).toBe('topic-41');
    expect(found.examined).toBe(84);
  });
});

describe('the state file', () => {
  it('survives a restart, and ignores a state written for another database', async () => {
    await kb.add(claim());
    await kb.add(claim({ title: 'two', content: `${PAGED} two` }));
    const file = path.join(dir, 'consolidation.json');
    const saved = new ConsolidationStateStore(file, '/kb/db');
    const state = saved.load();
    vi.setSystemTime(minutes(10));
    applySweep(state, await sweepNearDuplicates(kb, state));
    saved.save(state);

    const reloaded = new ConsolidationStateStore(file, '/kb/db').load();
    expect(reloaded.clusters).toHaveLength(1);
    expect(reloaded.watermark).toBe(state.watermark);
    expect(reloaded.lastSweep?.clusters).toBe(1);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);

    expect(new ConsolidationStateStore(file, '/another/db').load().clusters).toEqual([]);
  });

  it('reads an unreadable file as empty rather than failing', () => {
    const file = path.join(dir, 'consolidation.json');
    fs.writeFileSync(file, '{ not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(new ConsolidationStateStore(file).load()).toMatchObject({ pairs: [], clusters: [] });
    warn.mockRestore();
  });

  it('keeps two processes from sweeping at once, and outlives one that died holding the lock', () => {
    const file = path.join(dir, 'consolidation.json');
    const states = new ConsolidationStateStore(file);
    expect(states.tryLock('sweep')).toBe(true);
    expect(states.tryLock('sweep')).toBe(true); // our own lock
    states.unlock('sweep');
    expect(states.load().locks?.sweep).toBeUndefined();

    // Held by another live process (our parent): refused.
    states.update((s) => { s.locks = { sweep: { pid: process.ppid, at: new Date().toISOString() } }; });
    expect(states.tryLock('sweep')).toBe(false);
    // The weekly lock is separate.
    expect(states.tryLock('weekly')).toBe(true);
    // Held for longer than any sweep takes: taken over.
    states.update((s) => { s.locks = { sweep: { pid: process.ppid, at: minutes(-24 * 60).toISOString() } }; });
    expect(states.tryLock('sweep')).toBe(true);
  });

  it('takes the lock with a file created exclusively, so two processes cannot both read it free', () => {
    const file = path.join(dir, 'consolidation.json');
    const states = new ConsolidationStateStore(file);
    // Another live process (our parent) took the lock file a moment ago and
    // has not recorded it in the state yet.
    fs.writeFileSync(`${file}.sweep.lock`, JSON.stringify({ pid: process.ppid, at: new Date().toISOString() }));
    expect(states.tryLock('sweep')).toBe(false);
    expect(states.load().locks?.sweep).toBeUndefined();

    // A lock file left by a process that is gone is taken over, and given up on unlock.
    fs.writeFileSync(`${file}.sweep.lock`, JSON.stringify({ pid: 2_147_483_646, at: new Date().toISOString() }));
    expect(states.tryLock('sweep')).toBe(true);
    expect(JSON.parse(fs.readFileSync(`${file}.sweep.lock`, 'utf8')).pid).toBe(process.pid);
    states.unlock('sweep');
    expect(fs.existsSync(`${file}.sweep.lock`)).toBe(false);
    expect(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });
});

describe('configuration', () => {
  it('defaults to a nightly sweep at 03:00 and a weekly pass on Sunday, its state beside the database', () => {
    const config = resolveConsolidationConfig({}, {}, '/home/u/.synagent/knowledge/db');
    expect(config).toMatchObject({
      nightly: true, weekly: true, hour: 3, weekday: 0, threshold: 0.85, scheduled: true,
      stateFile: '/home/u/.synagent/knowledge/consolidation.json',
    });
    expect(config.connectionId).toBeUndefined();
  });

  it('takes the plugin config, ignores nonsense, and is switched off by the environment', () => {
    const config = resolveConsolidationConfig(
      { consolidation: { nightly: false, weekly: true, hour: 25, weekday: 2, connectionId: ' local ', threshold: 3, maxClustersPerRun: 5 } },
      { SYNDATIS_KB_CONSOLIDATION_DISABLED: '1', SYNDATIS_KB_CONSOLIDATION_FILE: '/tmp/x.json' },
      '/db',
    );
    expect(config).toMatchObject({
      nightly: false, weekly: true, hour: 3, weekday: 2, connectionId: 'local', threshold: 0.85,
      maxClustersPerRun: 5, scheduled: false, stateFile: '/tmp/x.json',
    });
  });
});

describe('the consolidator workflow', () => {
  const workflow = JSON.parse(fs.readFileSync(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../workflows/knowledge-consolidator.json'),
    'utf8',
  ));
  const evaluate = async (expression: string, params: Record<string, unknown>, memory: Record<string, string> = {}) => {
    const result = await ProviderExecutorFactory.execute(
      { type: 'expression', expression, trusted: true },
      { params: new Map(Object.entries(params)), allowTrusted: true, memory: new Map(Object.entries(memory)) } as never,
    );
    expect(result.success, result.error).toBe(true);
    return result.data;
  };

  it('takes the cluster list as its input and works through it without surveying', async () => {
    expect(workflow.inputParameters.map((p: { name: string }) => p.name)).toContain('clusters');
    const start = workflow.states.find((s: { name: string }) => s.name === workflow.initialState);
    const given = start.transitions.find((t: { name: string }) => t.name === 'given');
    expect(given.target).toBe('clusters');

    const clusters = JSON.stringify([{ cluster: 'dup-1', entries: [] }, { cluster: 'dup-2', entries: [] }]);
    expect(await evaluate(given.condition, { clusters })).toBe(true);
    expect(await evaluate(given.condition, { clusters: '' })).toBe(false);
    expect(await evaluate(given.condition, {})).toBe(false);

    const foreach = workflow.states.find((s: { name: string }) => s.name === 'clusters');
    expect(await evaluate(foreach.collectionProvider.expression, { clusters })).toHaveLength(2);
    // A run that surveyed works through what the survey stored.
    expect(await evaluate(foreach.collectionProvider.expression, {}, { clusters: '[{"kind":"duplicate"}]' })).toHaveLength(1);
  });
});
