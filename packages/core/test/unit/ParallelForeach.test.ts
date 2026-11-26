import { describe, it, expect, vi, beforeEach } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory.js';
import { WorkflowMemory } from '../../src/agents/workflow-memory.js';
import type { ConnectionConfig } from '../../src/types/connection.js';
import type { ForeachStateConfig, StateGraphConfig } from '../../src/types/state-machine.js';

// The parallel sweep resolves executors through a dynamic import of
// ConnectionService; mock it so no provider SDK is touched.
vi.mock('../../src/services/ConnectionService.js', () => ({
  ConnectionService: {
    createExecutor: vi.fn(async () => ({}) as unknown),
    getConnection: vi.fn(async () => null),
  },
}));

/**
 * Parallel Foreach dispatch (StateBasedAgentFactory.createForeachState).
 *
 * Verifies the confirmed design decisions: batch width = the connection's
 * maxParallel (state-level cap can tighten it), barrier between batches,
 * Promise.allSettled failure isolation, shared parent memory for
 * findings, and clean degrade to the sequential path when parallelism
 * can't be established.
 */

const CONN: ConnectionConfig = {
  id: 'test-conn',
  name: 'Test Connection',
  provider: 'openai-compatible',
  maxParallel: 3,
};

function makeForeach(overrides: Partial<ForeachStateConfig> = {}): ForeachStateConfig {
  return {
    type: 'Foreach',
    name: 'scan',
    description: 'test gateway',
    collectionProvider: {
      type: 'expression',
      expression: '[10, 11, 12, 13, 14, 15, 16]',
      trusted: true,
    } as ForeachStateConfig['collectionProvider'],
    iteratorParam: 'source',
    indexParam: 'source_index',
    repeatTransition: 'work',
    finishTransition: 'done',
    parallel: true,
    ...overrides,
  };
}

function makeGraph(foreach: ForeachStateConfig): StateGraphConfig {
  return {
    name: 'test-wf',
    version: '1.0.0',
    initialState: foreach.name,
    allowTrustedExpressions: true,
    states: [
      foreach,
      {
        type: 'SimpleTask',
        name: 'work',
        description: 'per-item worker',
        prompt: 'process ${source} (#${source_index})',
        abilities: [],
        transitions: [{ name: 'next', target: foreach.name, description: 'loop back' }],
      } as StateGraphConfig['states'][number],
      { type: 'End', name: 'done', description: 'terminal' } as StateGraphConfig['states'][number],
    ],
  };
}

/** Build a factory primed as if createAgent had run, without an agent. */
function makeFactory(
  graph: StateGraphConfig,
  defaultConnection: ConnectionConfig | undefined,
): StateBasedAgentFactory {
  const factory = new StateBasedAgentFactory();
  (factory as any).config = graph;
  (factory as any).workingDirectory = process.cwd();
  (factory as any).parentOptions = { executor: {}, defaultConnection };
  return factory;
}

function makeFakeAgent(memory = new WorkflowMemory()) {
  return {
    memory,
    getWorkflowMemory: () => memory,
    isInterrupted: () => false,
    getAbortSignal: () => new AbortController().signal,
    registerInterruptChild: () => {},
    unregisterInterruptChild: () => {},
  } as any;
}

/** The iterator-advancing entry action is the LAST entry action. */
function entryActionOf(factory: StateBasedAgentFactory, foreach: ForeachStateConfig) {
  const state = (factory as any).createForeachState(foreach);
  const actions = state.entryActions as Array<
    (params: Map<string, unknown>, agent: unknown) => Promise<void>
  >;
  return { state, run: actions[actions.length - 1] };
}

describe('parallel Foreach dispatch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps up to connection.maxParallel elements in flight', async () => {
    const foreach = makeForeach();
    const factory = makeFactory(makeGraph(foreach), CONN);

    let inFlight = 0;
    let maxInFlight = 0;
    const events: Array<{ kind: 'start' | 'end'; index: number }> = [];
    (factory as any).runChildGraph = vi.fn(async (_graph: unknown, opts: any) => {
      const index = opts.snapshot.source_index as number;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      events.push({ kind: 'start', index });
      await new Promise((r) => setTimeout(r, 15));
      opts.sharedMemory.set(`finding_${index}`, `ok-${opts.snapshot.source}`);
      events.push({ kind: 'end', index });
      inFlight--;
      return {};
    });

    const agent = makeFakeAgent();
    const params = new Map<string, unknown>([['query', 'q']]);
    const { run } = entryActionOf(factory, foreach);
    await run(params, agent);

    // All 7 elements processed, at most 3 at a time.
    expect((factory as any).runChildGraph).toHaveBeenCalledTimes(7);
    expect(maxInFlight).toBe(3);

    // Elements start in order, each as soon as a slot frees.
    expect(events.filter((e) => e.kind === 'start').map((e) => e.index)).toEqual([0, 1, 2, 3, 4, 5, 6]);

    // Findings landed in the PARENT's memory; loop routed to the finish.
    for (let i = 0; i < 7; i++) {
      expect(agent.memory.get(`finding_${i}`)).toBe(`ok-${10 + i}`);
    }
    expect(params.get('nextState')).toBe('done');
    // No sequential iterator keys leaked.
    expect(params.has('__foreach_scan_index')).toBe(false);
    expect(params.has('__foreach_scan_collection')).toBe(false);
  });

  it('starts the next element as soon as any one finishes, not when a whole batch has', async () => {
    // One slow element must not hold back the others: with a barrier, the
    // two quick slots idled until the slow one ended.
    const foreach = makeForeach({
      collectionProvider: {
        type: 'expression',
        expression: '[0, 1, 2, 3, 4]',
        trusted: true,
      } as ForeachStateConfig['collectionProvider'],
    });
    const factory = makeFactory(makeGraph(foreach), CONN);
    const started: number[] = [];
    let releaseSlow!: () => void;
    const slow = new Promise<void>((r) => {
      releaseSlow = r;
    });
    (factory as any).runChildGraph = vi.fn(async (_graph: unknown, opts: any) => {
      const index = opts.snapshot.source_index as number;
      started.push(index);
      if (index === 0) await slow;
      else await new Promise((r) => setTimeout(r, 5));
      return {};
    });

    const { run } = entryActionOf(factory, foreach);
    const done = run(new Map(), makeFakeAgent());
    // Element 0 is still running, yet every other element has had its turn.
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3, 4]));
    releaseSlow();
    await done;
  });

  it('names each element after its index, so concurrent events stay attributable', async () => {
    const foreach = makeForeach();
    const factory = makeFactory(makeGraph(foreach), CONN);
    const names: string[] = [];
    (factory as any).runChildGraph = vi.fn(async (graph: any) => {
      names.push(graph.name);
      return {};
    });
    const { run } = entryActionOf(factory, foreach);
    await run(new Map(), makeFakeAgent());
    expect(names.sort()).toEqual([0, 1, 2, 3, 4, 5, 6].map((i) => `test-wf__foreach_scan#${i}`).sort());
  });

  it('state-level maxParallel tightens the connection width', async () => {
    const foreach = makeForeach({ maxParallel: 2 });
    const factory = makeFactory(makeGraph(foreach), { ...CONN, maxParallel: 8 });

    let inFlight = 0;
    let maxInFlight = 0;
    (factory as any).runChildGraph = vi.fn(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return {};
    });

    const { run } = entryActionOf(factory, foreach);
    await run(new Map(), makeFakeAgent());

    expect((factory as any).runChildGraph).toHaveBeenCalledTimes(7);
    expect(maxInFlight).toBe(2);
  });

  it('isolates failures: a rejecting element is recorded and the rest complete', async () => {
    const foreach = makeForeach();
    const factory = makeFactory(makeGraph(foreach), CONN);

    (factory as any).runChildGraph = vi.fn(async (_graph: unknown, opts: any) => {
      const index = opts.snapshot.source_index as number;
      if (index === 2) throw new Error('element 2 exploded');
      opts.sharedMemory.set(`finding_${index}`, 'ok');
      return {};
    });

    const agent = makeFakeAgent();
    const params = new Map<string, unknown>();
    const { run } = entryActionOf(factory, foreach);
    await run(params, agent);

    expect(params.get('nextState')).toBe('done');
    expect(agent.memory.has('finding_2')).toBe(false);
    for (const i of [0, 1, 3, 4, 5, 6]) {
      expect(agent.memory.has(`finding_${i}`)).toBe(true);
    }
    const failures = JSON.parse(String(params.get('__foreach_scan_failures')));
    expect(failures).toEqual([{ index: 2, error: 'element 2 exploded' }]);
  });

  it('fails the state when every element fails, and forgets an earlier pass\'s failures', async () => {
    const foreach = makeForeach();
    const factory = makeFactory(makeGraph(foreach), CONN);
    (factory as any).runChildGraph = vi.fn(async () => {
      throw new Error('connection deactivated');
    });
    const params = new Map<string, unknown>([['__foreach_scan_failures', '[{"index":0,"error":"old"}]']]);
    const { run } = entryActionOf(factory, foreach);
    await expect(run(params, makeFakeAgent())).rejects.toThrow(/every element failed.*connection deactivated/);
    expect(params.has('__foreach_scan_failures')).toBe(false);
  });

  it('is no wider than the connections the worker states name', async () => {
    const { ConnectionService } = await import('../../src/services/ConnectionService.js');
    (ConnectionService.getConnection as any).mockImplementation(async (id: string) =>
      id === 'narrow' ? { ...CONN, id: 'narrow', maxParallel: 2 } : null);
    const foreach = makeForeach();
    const graph = makeGraph(foreach);
    (graph.states[1] as any).connectionId = '${workerConnection}';
    const factory = makeFactory(graph, { ...CONN, maxParallel: 8 });
    let inFlight = 0;
    let maxInFlight = 0;
    (factory as any).runChildGraph = vi.fn(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return {};
    });
    const { run } = entryActionOf(factory, foreach);
    await run(new Map([['workerConnection', 'narrow']]), makeFakeAgent());
    expect(maxInFlight).toBe(2);
  });

  it('follows HumanInTheLoop options into the worker subgraph and rewires those leading back', () => {
    const foreach = makeForeach();
    const graph = makeGraph(foreach);
    graph.states[1] = {
      type: 'HumanInTheLoop', name: 'work', description: 'ask', prompt: 'keep ${source}?',
      options: [
        { name: 'review', label: 'Review', transition: 'review' },
        { name: 'skip', label: 'Skip', transition: foreach.name },
      ],
    } as StateGraphConfig['states'][number];
    graph.states.push({
      type: 'SimpleTask', name: 'review', description: 'r', prompt: 'review', abilities: [],
      transitions: [{ name: 'next', target: foreach.name }],
    } as StateGraphConfig['states'][number]);
    const factory = makeFactory(graph, CONN);
    const worker = (factory as any).extractWorkerSubgraph(foreach) as StateGraphConfig;
    const end = `__foreach_${foreach.name}_done`;
    expect(worker.states.map((st) => st.name)).toEqual(['work', 'review', end]);
    const hitl = worker.states[0] as any;
    expect(hitl.options.map((o: any) => o.transition)).toEqual(['review', end]);
    expect((worker.states[1] as any).transitions[0].target).toBe(end);
  });

  it('degrades to sequential when no connection provides a width', async () => {
    const foreach = makeForeach();
    const factory = makeFactory(makeGraph(foreach), undefined);

    (factory as any).runChildGraph = vi.fn();
    const params = new Map<string, unknown>();
    const { run } = entryActionOf(factory, foreach);
    await run(params, makeFakeAgent());

    // No children spawned; first element dispatched sequentially.
    expect((factory as any).runChildGraph).not.toHaveBeenCalled();
    expect(params.get('nextState')).toBe('work');
    expect(params.get('source')).toBe(10);
    expect(params.get('source_index')).toBe(0);
  });

  it('degrades to sequential when connection.maxParallel is unset or 1', async () => {
    const foreach = makeForeach();
    const factory = makeFactory(makeGraph(foreach), { ...CONN, maxParallel: undefined });

    (factory as any).runChildGraph = vi.fn();
    const params = new Map<string, unknown>();
    const { run } = entryActionOf(factory, foreach);
    await run(params, makeFakeAgent());

    expect((factory as any).runChildGraph).not.toHaveBeenCalled();
    expect(params.get('nextState')).toBe('work');
  });

  it('a Foreach without parallel:true never enters the parallel path', async () => {
    const foreach = makeForeach({ parallel: undefined });
    const factory = makeFactory(makeGraph(foreach), CONN);

    const sweepSpy = vi.fn();
    (factory as any).runChildGraph = sweepSpy;
    const params = new Map<string, unknown>();
    const { run } = entryActionOf(factory, foreach);
    await run(params, makeFakeAgent());

    expect(sweepSpy).not.toHaveBeenCalled();
    expect(params.get('nextState')).toBe('work');
    expect(params.get('source')).toBe(10);
  });

  describe('extractWorkerSubgraph', () => {
    it('clones a single-state worker and rewires the loop-back edge to a synthetic End', () => {
      const foreach = makeForeach();
      const factory = makeFactory(makeGraph(foreach), CONN);

      const child = (factory as any).extractWorkerSubgraph(foreach) as StateGraphConfig;
      expect(child.initialState).toBe('work');
      expect(child.states.map((s) => s.name).sort()).toEqual(
        ['__foreach_scan_done', 'work'].sort(),
      );
      const work: any = child.states.find((s) => s.name === 'work');
      expect(work.transitions[0].target).toBe('__foreach_scan_done');
      const end: any = child.states.find((s) => s.name === '__foreach_scan_done');
      expect(end.type).toBe('End');
      expect(child.allowTrustedExpressions).toBe(true);
    });

    it('follows a multi-state worker subgraph without crossing the gateway', () => {
      const foreach = makeForeach();
      const graph = makeGraph(foreach);
      // work → verify → (back to scan); "done" and an unrelated state
      // stay outside the subgraph.
      (graph.states[1] as any).transitions = [{ name: 'next', target: 'verify' }];
      graph.states.push({
        type: 'SimpleTask',
        name: 'verify',
        description: 'second worker stage',
        prompt: 'verify ${source}',
        abilities: [],
        transitions: [{ name: 'next', target: 'scan' }],
      } as any);
      graph.states.push({
        type: 'SimpleTask',
        name: 'unrelated',
        description: 'not reachable from the worker',
        prompt: 'x',
        abilities: [],
        transitions: [{ name: 'next', target: 'done' }],
      } as any);

      const factory = makeFactory(graph, CONN);
      const child = (factory as any).extractWorkerSubgraph(foreach) as StateGraphConfig;

      const names = child.states.map((s) => s.name).sort();
      expect(names).toEqual(['__foreach_scan_done', 'verify', 'work'].sort());
      const verify: any = child.states.find((s) => s.name === 'verify');
      expect(verify.transitions[0].target).toBe('__foreach_scan_done');
    });

    it('throws a precise error when the worker references an unknown state', () => {
      const foreach = makeForeach({ repeatTransition: 'missing' });
      const graph = makeGraph(makeForeach());
      const factory = makeFactory(graph, CONN);

      expect(() => (factory as any).extractWorkerSubgraph(foreach)).toThrow(
        /unknown state 'missing'/,
      );
    });
  });
});
