/**
 * Consolidation on a schedule: when the nightly sweep and the weekly pass are
 * due, that two sweeps never overlap (in this process or another), that the
 * schedule stays off when it should, that a shutdown cuts a sweep short
 * without losing what it probed, and how the weekly pass files its runs.
 * The sweep's own logic is core's and tested there; the base here is a stub.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { WorkspaceRegistry, getWorkspaceRegistry, setWorkspaceRegistry, type KnowledgeEntry } from '@syndatis-agent/core/services';
import {
  ConsolidationStateStore,
  resolveConsolidationConfig,
  type ConsolidationConfig,
  type DuplicateCluster,
} from '@syndatis-agent/core/services/knowledge/consolidation';

import {
  KnowledgeConsolidation,
  lastSlot,
  type ConsolidationRunRequest,
  type ConsolidationRuns,
} from '../../../src/services/KnowledgeConsolidation.js';

let dir: string;
let store: ConsolidationStateStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'kb-consolidation-'));
  store = new ConsolidationStateStore(join(dir, 'consolidation.json'), join(dir, 'db'));
  setWorkspaceRegistry(new WorkspaceRegistry(join(dir, 'workspace.json')));
  getWorkspaceRegistry().ensureDefaults();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setWorkspaceRegistry(null);
  rmSync(dir, { recursive: true, force: true });
});

function config(over: Partial<ConsolidationConfig> = {}): ConsolidationConfig {
  return { ...resolveConsolidationConfig({}, {}, join(dir, 'db')), stateFile: store.filePath, ...over };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const entry = (id: string, updatedAt: string): KnowledgeEntry => ({
  id, scope: 'global', type: 'library', subtype: 'ml', topic: 'ggml', title: id, content: `${id} content`,
  confidence: 'likely', status: 'active', tags: [], version: 1, createdAt: updatedAt, updatedAt,
});

/** A base with live claims `ids`, each a near-duplicate of the next. */
function stubBase(ids: string[], updatedAt = '2026-10-20T01:00:00.000Z') {
  const entries = new Map(ids.map((id, i) => [id, entry(id, updatedAt.replace(':00.000Z', `:${String(i).padStart(2, '0')}.000Z`))]));
  const kb = {
    liveMetadata: vi.fn(async () => [...entries.values()].map(({ id, type, subtype, topic, scope, scopeId, status, updatedAt: u }) => ({ id, type, subtype, topic, scope, scopeId, status, updatedAt: u }))),
    get: vi.fn(async (id: string) => entries.get(id) ?? null),
    neighbours: vi.fn(async (text: string) => {
      const i = ids.indexOf(text.split('\n')[0]);
      const next = ids[i + 1];
      return next ? [{ ...entries.get(next)!, relevance: 0.9 }] : [];
    }),
  };
  return kb;
}

function consolidation(
  kb: unknown,
  over: Partial<ConstructorParameters<typeof KnowledgeConsolidation>[0]> = {},
): KnowledgeConsolidation {
  return new KnowledgeConsolidation({
    config: config(),
    store,
    runs: fakeRuns().runs,
    openKnowledgeBase: async () => ({ kb: kb as never }),
    knowledgeEnabled: () => true,
    startupDelayMs: 1_000,
    tickMs: 60_000,
    pollMs: 5,
    ...over,
  });
}

function fakeRuns(statuses: Record<string, string> = {}) {
  const started: ConsolidationRunRequest[] = [];
  const runs: ConsolidationRuns = {
    start: vi.fn(async (run: ConsolidationRunRequest) => {
      started.push(run);
      return `run-${started.length}`;
    }),
    status: (id) => statuses[id] ?? 'completed',
    workflowTakesClusters: vi.fn(async () => true),
    resolveConnection: vi.fn(async (configured?: string) => ({ id: configured ?? 'default-conn' })),
  };
  return { runs, started };
}

describe('when it is due', () => {
  it('the nightly slot is today at the hour, or yesterday before it', () => {
    expect(lastSlot(new Date(2026, 9, 20, 10, 0), 3)).toEqual(new Date(2026, 9, 20, 3, 0));
    expect(lastSlot(new Date(2026, 9, 20, 2, 59), 3)).toEqual(new Date(2026, 9, 19, 3, 0));
  });

  it('sweeps once per night, catches up a missed night, and retries a cut-short sweep', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 20, 10, 0));
    const c = consolidation(stubBase([]));
    c.start();
    const state = store.load();
    // Never swept: the first sweep waits for the hour rather than starting with the server.
    expect(c.nightlyDue(state, new Date(2026, 9, 20, 10, 5))).toBe(false);
    expect(c.nightlyDue(state, new Date(2026, 9, 21, 3, 5))).toBe(true);

    const sweptAt = (at: Date, extra = {}) => ({ ...state, lastSweep: { startedAt: at.toISOString(), trigger: 'nightly', examined: 0, probed: 0, remaining: 0, newPairs: 0, clusters: 0, pending: 0, ...extra } });
    expect(c.nightlyDue(sweptAt(new Date(2026, 9, 20, 3, 1)), new Date(2026, 9, 20, 10, 5))).toBe(false);
    expect(c.nightlyDue(sweptAt(new Date(2026, 9, 19, 3, 1)), new Date(2026, 9, 20, 10, 5))).toBe(true);
    expect(c.nightlyDue(sweptAt(new Date(2026, 9, 20, 3, 1), { interrupted: true }), new Date(2026, 9, 20, 10, 5))).toBe(true);
    void c.stop();
  });

  it('runs the weekly pass after the night’s sweep, on its day, or the first night after a missed one', () => {
    const sunday = new Date(2026, 9, 25, 3, 20);
    const c = consolidation(stubBase([]), { config: config({ weekday: sunday.getDay() }) });
    const state = {
      ...store.load(),
      lastSweep: { startedAt: new Date(2026, 9, 25, 3, 1).toISOString(), finishedAt: new Date(2026, 9, 25, 3, 10).toISOString(), trigger: 'nightly', examined: 0, probed: 0, remaining: 0, newPairs: 0, clusters: 0, pending: 0 },
    };
    expect(c.weeklyDue(state, sunday)).toBe(true);
    // Not in the middle of the day, and not before tonight's sweep has finished.
    expect(c.weeklyDue(state, new Date(2026, 9, 25, 13, 0))).toBe(false);
    expect(c.weeklyDue({ ...state, lastSweep: { ...state.lastSweep, finishedAt: undefined } }, sunday)).toBe(false);

    const lastWeekly = (at: Date) => ({ ...state, lastWeekly: { startedAt: at.toISOString(), trigger: 'weekly', runs: [] } });
    expect(c.weeklyDue(lastWeekly(new Date(2026, 9, 18, 3, 15)), sunday)).toBe(true);
    expect(c.weeklyDue(lastWeekly(new Date(2026, 9, 25, 3, 12)), sunday)).toBe(false);

    // A Monday night: due only when Sunday's pass was missed.
    const monday = new Date(2026, 9, 26, 3, 20);
    const mondayState = (weekly: Date) => ({
      ...lastWeekly(weekly),
      lastSweep: { ...state.lastSweep, startedAt: new Date(2026, 9, 26, 3, 1).toISOString(), finishedAt: new Date(2026, 9, 26, 3, 10).toISOString() },
    });
    expect(c.weeklyDue(mondayState(new Date(2026, 9, 25, 3, 15)), monday)).toBe(false);
    expect(c.weeklyDue(mondayState(new Date(2026, 9, 18, 3, 15)), monday)).toBe(true);
  });
});

describe('the sweep', () => {
  it('runs a missed nightly sweep a while after the server starts', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 20, 10, 0));
    store.update((s) => {
      s.lastSweep = { startedAt: new Date(2026, 9, 18, 3, 0).toISOString(), trigger: 'nightly', examined: 0, probed: 0, remaining: 0, newPairs: 0, clusters: 0, pending: 0 };
    });
    const kb = stubBase(['a', 'b']);
    const c = consolidation(kb);
    expect(c.start()).toBe(true);
    expect(kb.liveMetadata).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(kb.liveMetadata).toHaveBeenCalledTimes(1);
    expect(store.load().lastSweep).toMatchObject({ trigger: 'startup', probed: 2, clusters: 1 });
    // The next tick finds it done for the night.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(kb.liveMetadata).toHaveBeenCalledTimes(1);
    await c.stop();
  });

  it('never runs two at once', async () => {
    const kb = stubBase(['a', 'b']);
    const gate = deferred();
    const list = kb.liveMetadata.getMockImplementation()!;
    kb.liveMetadata.mockImplementation(async () => {
      await gate.promise;
      return list();
    });
    const c = consolidation(kb);
    const first = c.sweep('manual');
    expect(c.busy.sweeping).toBe(true);
    expect(await c.sweep('manual')).toEqual({ status: 'busy' });
    gate.resolve();
    expect(await first).toMatchObject({ status: 'done', record: { probed: 2 } });
    expect(kb.liveMetadata).toHaveBeenCalledTimes(1);
    expect(c.busy.sweeping).toBe(false);
    expect(store.load().locks?.sweep).toBeUndefined();
  });

  it('leaves the base alone while another server sharing it is sweeping', async () => {
    store.update((s) => { s.locks = { sweep: { pid: process.ppid, at: new Date().toISOString() } }; });
    const kb = stubBase(['a', 'b']);
    expect(await consolidation(kb).sweep()).toEqual({ status: 'busy', elsewhere: true });
    expect(kb.liveMetadata).not.toHaveBeenCalled();
  });

  it('stops between probes on shutdown and keeps what it probed', async () => {
    const kb = stubBase(['a', 'b', 'c']);
    const gate = deferred();
    const probe = kb.neighbours.getMockImplementation()!;
    kb.neighbours.mockImplementationOnce(async (text: string) => {
      await gate.promise;
      return probe(text);
    });
    const c = consolidation(kb);
    const sweeping = c.sweep('nightly');
    await vi.waitFor(() => expect(kb.neighbours).toHaveBeenCalledTimes(1));
    const stopping = c.stop();
    gate.resolve();
    await stopping;
    expect(await sweeping).toMatchObject({ status: 'done', record: { probed: 1, interrupted: true } });
    const state = store.load();
    expect(state.lastSweep?.interrupted).toBe(true);
    expect(state.watermark).toBe((await kb.get('a'))!.updatedAt);
    expect(kb.neighbours).toHaveBeenCalledTimes(1);
  });

  it('stays off when it is switched off, and when the base is', async () => {
    const kb = stubBase(['a', 'b']);
    expect(consolidation(kb, { config: config({ scheduled: false }) }).start()).toBe(false);
    expect(consolidation(kb, { config: config({ nightly: false, weekly: false }) }).start()).toBe(false);

    const open = vi.fn(async () => ({ kb: kb as never }));
    const off = consolidation(kb, { knowledgeEnabled: () => false, openKnowledgeBase: open });
    expect(off.start()).toBe(false);
    expect(await off.sweep()).toMatchObject({ status: 'disabled' });
    expect(await off.runWeekly()).toMatchObject({ status: 'disabled' });
    expect(open).not.toHaveBeenCalled();
  });

  it('says why when the engine is down, and does not retry it every tick', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 9, 21, 3, 5));
    store.update((s) => {
      s.lastSweep = { startedAt: new Date(2026, 9, 19, 3, 0).toISOString(), trigger: 'nightly', examined: 0, probed: 0, remaining: 0, newPairs: 0, clusters: 0, pending: 0 };
    });
    const open = vi.fn(async () => ({ error: 'Knowledge base unavailable: spawn grizabella-mcp ENOENT' }));
    const c = consolidation(stubBase([]), { openKnowledgeBase: open as never });
    expect(await c.sweep('nightly')).toEqual({ status: 'unavailable', error: 'Knowledge base unavailable: spawn grizabella-mcp ENOENT' });
    expect(c.nightlyDue(store.load(), new Date(2026, 9, 21, 3, 15))).toBe(false);
    expect(c.nightlyDue(store.load(), new Date(2026, 9, 21, 4, 10))).toBe(true);
    expect(c.status()).toMatchObject({ lastFailure: { error: expect.stringContaining('ENOENT') } });
  });
});

describe('the weekly pass', () => {
  const cluster = (id: string, scope: DuplicateCluster['scope'], scopeId: string | undefined, strongest: number, reviewed = false): DuplicateCluster => ({
    id, scope, ...(scopeId ? { scopeId } : {}), strongest, reviewed, foundAt: '2026-10-20T03:00:00.000Z',
    members: [
      { id: `${id}-a`, path: 'library/ml/ggml', title: `${id} a`, scope, scopeId, updatedAt: '2026-10-20T01:00:00.000Z' },
      { id: `${id}-b`, path: 'library/ml/ggml', title: `${id} b`, scope: 'global', updatedAt: '2026-10-20T01:00:00.000Z' },
    ],
    pairs: [{ a: `${id}-a`, b: `${id}-b`, relevance: strongest }],
  });

  beforeEach(() => {
    const registry = getWorkspaceRegistry();
    const project = registry.createProject({ name: 'Llama', defaultDirectory: '/src/llama' });
    registry.createTask({ projectId: project.id, name: 'KV cache' });
    store.update((s) => {
      s.clusters = [
        cluster('g1', 'global', undefined, 0.9),
        cluster('g2', 'global', undefined, 0.95),
        cluster('p1', 'project', 'llama', 0.88),
        cluster('t1', 'task', 'llama:kv-cache', 0.87),
        cluster('gone', 'project', 'deleted-project', 0.99),
        cluster('done', 'global', undefined, 0.99, true),
      ];
      s.pairs = s.clusters.flatMap((c) => c.pairs.map((p) => ({
        a: { id: p.a, title: '' }, b: { id: p.b, title: '' }, relevance: p.relevance, foundAt: c.foundAt,
        ...(c.reviewed ? { reviewedAt: '2026-10-18T03:00:00.000Z' } : {}),
      })));
    });
  });

  it('files one run per reader, global first under General, and marks what each finished', async () => {
    const { runs, started } = fakeRuns();
    const c = consolidation(stubBase([]), { runs, config: config({ connectionId: 'local-qwen' }) });
    const outcome = await c.runWeekly('weekly');
    expect(outcome.status).toBe('done');

    expect(started.map((r) => [r.projectId, r.taskId, r.title])).toEqual([
      ['general', 'general:default', 'Knowledge consolidation: global knowledge (2 clusters)'],
      ['llama', 'llama:default', 'Knowledge consolidation: Llama (1 cluster)'],
      ['llama', 'llama:kv-cache', 'Knowledge consolidation: Llama / KV cache (1 cluster)'],
    ]);
    expect(started.every((r) => r.connectionId === 'local-qwen')).toBe(true);
    expect(started[1].projectDirectory).toBe('/src/llama');
    // The closest first, and the one already reviewed is not proposed again.
    expect(JSON.parse(started[0].clusters).map((x: { cluster: string }) => x.cluster)).toEqual(['g2', 'g1']);

    const state = store.load();
    expect(state.lastWeekly).toMatchObject({
      trigger: 'weekly',
      connectionId: 'local-qwen',
      orphaned: [{ scope: 'project', scopeId: 'deleted-project', clusters: 1 }],
      runs: [{ status: 'completed', sessionId: 'run-1' }, { status: 'completed' }, { status: 'completed' }],
    });
    expect(state.lastWeekly?.finishedAt).toBeTruthy();
    expect(state.clusters.filter((x) => !x.reviewed).map((x) => x.id)).toEqual(['gone']);
    expect(state.pairs.filter((p) => !p.reviewedAt).map((p) => p.a.id)).toEqual(['gone-a']);
    expect(state.locks?.weekly).toBeUndefined();
  });

  it('caps the clusters a run is given', async () => {
    const { runs, started } = fakeRuns();
    await consolidation(stubBase([]), { runs, config: config({ maxClustersPerRun: 1 }) }).runWeekly();
    expect(JSON.parse(started[0].clusters).map((x: { cluster: string }) => x.cluster)).toEqual(['g2']);
    expect(store.load().clusters.find((x) => x.id === 'g1')?.reviewed).toBe(false);
  });

  it('follows a run until it ends, and a run stopped from the dashboard stops the pass', async () => {
    const statuses: Record<string, string> = { 'run-1': 'running' };
    const { runs, started } = fakeRuns(statuses);
    const c = consolidation(stubBase([]), { runs });
    const pass = c.runWeekly();
    await vi.waitFor(() => expect(started).toHaveLength(1));
    expect(c.busy.weekly).toBe(true);
    expect(await c.runWeekly()).toEqual({ status: 'busy' });
    statuses['run-1'] = 'interrupted';
    const outcome = await pass;
    expect(started).toHaveLength(1);
    expect(outcome).toMatchObject({ status: 'done', record: { skipped: expect.stringContaining('was stopped'), runs: [{ status: 'interrupted' }] } });
    expect(store.load().clusters.filter((x) => !x.reviewed)).toHaveLength(5);
  });

  it('stops after two runs in a row fail: the connection, not the clusters', async () => {
    const { runs, started } = fakeRuns({ 'run-1': 'error', 'run-2': 'error' });
    const outcome = await consolidation(stubBase([]), { runs }).runWeekly();
    expect(started).toHaveLength(2);
    expect(outcome).toMatchObject({ status: 'done', record: { skipped: expect.stringContaining('Two runs in a row failed'), runs: [{ status: 'error' }, { status: 'error' }] } });
    expect(store.load().clusters.filter((x) => !x.reviewed)).toHaveLength(5);
  });

  it('starts nothing without a connection, or with an installed workflow that would survey the whole base', async () => {
    const noConnection = fakeRuns();
    noConnection.runs.resolveConnection = async () => ({ error: 'No connection to run it on.' });
    expect(await consolidation(stubBase([]), { runs: noConnection.runs }).runWeekly()).toMatchObject({ record: { skipped: 'No connection to run it on.' } });
    expect(noConnection.started).toEqual([]);

    const outdated = fakeRuns();
    outdated.runs.workflowTakesClusters = async () => false;
    expect(await consolidation(stubBase([]), { runs: outdated.runs }).runWeekly()).toMatchObject({ record: { skipped: expect.stringContaining('predates') } });
    expect(outdated.started).toEqual([]);
    expect(store.load().lastWeekly?.skipped).toContain('predates');
  });

  it('has nothing to do when every cluster has been reviewed', async () => {
    store.update((s) => { for (const x of s.clusters) x.reviewed = true; });
    const { runs, started } = fakeRuns();
    expect(await consolidation(stubBase([]), { runs }).runWeekly()).toMatchObject({ record: { skipped: 'No cluster is awaiting review.' } });
    expect(started).toEqual([]);
  });
});
