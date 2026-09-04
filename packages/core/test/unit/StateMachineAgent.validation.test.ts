import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory';
import StateMachineAgent, { AgentState } from '../../src/agents/StateMachineAgent';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';

class MockExecutor extends BaseLLMExecutor {
  async execute(_prompt: string): Promise<Response> {
    return { content: 'done' };
  }
}

// ---------------------------------------------------------------
// (b) Reachability: every declared state must be reachable from the
// initial state. Catches the common refactor mistake of renaming a
// transition target but leaving the old state name in the states[]
// array, or copy-pasting a state and never wiring it in.
// ---------------------------------------------------------------
describe('StateMachineAgent.validateStateConfiguration — reachability', () => {
  test('accepts a fully connected linear graph', () => {
    const states: AgentState[] = [
      { name: 'a', description: '', type: 'auto', tools: [], transitions: [{ target: 'b' }] },
      { name: 'b', description: '', type: 'auto', tools: [], transitions: [{ target: 'c' }] },
      { name: 'c', description: '', type: 'auto', tools: [], transitions: [] },
    ];
    const agent = new StateMachineAgent(states, 'a', 10, [], new MockExecutor(), 'T');
    expect(() => agent.validateStateConfiguration()).not.toThrow();
  });

  test('accepts a graph with cycles + error-recovery edges', () => {
    // a → b → c, c loops back to b on success, plus an error-recovery
    // edge a -> e that's the only way to reach 'e'. Reachability via
    // error edges is intentional: a state used only for recovery is
    // still a valid graph node.
    const states: AgentState[] = [
      {
        name: 'a',
        description: '',
        type: 'auto',
        tools: [],
        transitions: [{ target: 'b' }],
        errorRecoveryTransition: 'e',
      },
      { name: 'b', description: '', type: 'auto', tools: [], transitions: [{ target: 'c' }] },
      { name: 'c', description: '', type: 'auto', tools: [], transitions: [{ target: 'b' }] },
      { name: 'e', description: '', type: 'auto', tools: [], transitions: [] },
    ];
    const agent = new StateMachineAgent(states, 'a', 10, [], new MockExecutor(), 'T');
    expect(() => agent.validateStateConfiguration()).not.toThrow();
  });

  test('rejects an unreachable state with a precise error message', () => {
    // 'orphan' is declared but no transition targets it.
    const states: AgentState[] = [
      { name: 'a', description: '', type: 'auto', tools: [], transitions: [{ target: 'b' }] },
      { name: 'b', description: '', type: 'auto', tools: [], transitions: [] },
      { name: 'orphan', description: '', type: 'auto', tools: [], transitions: [] },
    ];
    const agent = new StateMachineAgent(states, 'a', 10, [], new MockExecutor(), 'T');
    expect(() => agent.validateStateConfiguration()).toThrowError(
      /not connected.*unreachable.*'a'.*orphan/i,
    );
  });

  test('lists every unreachable state in the error (not just the first one)', () => {
    const states: AgentState[] = [
      { name: 'start', description: '', type: 'auto', tools: [], transitions: [] },
      { name: 'orphan1', description: '', type: 'auto', tools: [], transitions: [{ target: 'orphan2' }] },
      { name: 'orphan2', description: '', type: 'auto', tools: [], transitions: [] },
    ];
    const agent = new StateMachineAgent(states, 'start', 10, [], new MockExecutor(), 'T');
    let caught: Error | null = null;
    try {
      agent.validateStateConfiguration();
    } catch (e) {
      caught = e as Error;
    }
    expect(caught).not.toBeNull();
    expect(caught!.message).toContain('orphan1');
    expect(caught!.message).toContain('orphan2');
  });

  test('still rejects unknown transition targets (existing invariant)', () => {
    const states: AgentState[] = [
      { name: 'a', description: '', type: 'auto', tools: [], transitions: [{ target: 'ghost' }] },
    ];
    const agent = new StateMachineAgent(states, 'a', 10, [], new MockExecutor(), 'T');
    expect(() => agent.validateStateConfiguration()).toThrowError(
      /Transition target 'ghost' from state 'a' does not exist/,
    );
  });

  test('still rejects an unknown initialState (existing invariant)', () => {
    const states: AgentState[] = [
      { name: 'a', description: '', type: 'auto', tools: [], transitions: [] },
    ];
    const agent = new StateMachineAgent(states, 'missing', 10, [], new MockExecutor(), 'T');
    expect(() => agent.validateStateConfiguration()).toThrowError(
      /Initial state 'missing' not found/,
    );
  });
});

// ---------------------------------------------------------------
// (a) Foreach config validation: the factory MUST fail fast when a
// Foreach state omits `repeatTransition` or `finishTransition`,
// otherwise the runtime produces a confusing generic error about
// `target: undefined` mid-loop.
// ---------------------------------------------------------------
describe('StateBasedAgentFactory — Foreach config validation', () => {
  function build(extra: Record<string, unknown>): () => unknown {
    const factory = new StateBasedAgentFactory();
    const config: any = {
      name: 'TestWorkflow',
      initialState: 'loop',
      states: [
        {
          type: 'Foreach',
          name: 'loop',
          description: 'iterate',
          // Provider returning an empty array is enough for shape
          // validation — we never actually run the workflow here.
          collectionProvider: { type: 'expression', expression: '[]' },
          iteratorParam: 'item',
          ...extra,
        },
        { type: 'End', name: 'done', description: 'end' },
      ],
    };
    return () =>
      factory.createAgent(config, {
        executor: new MockExecutor(),
        tools: [],
        initialParams: {},
        workingDirectory: process.cwd(),
      });
  }

  test('rejects a Foreach state with no repeatTransition', () => {
    expect(
      build({ finishTransition: 'done' }),
    ).toThrowError(/Foreach state 'loop'.*repeatTransition/);
  });

  test('rejects a Foreach state with no finishTransition', () => {
    expect(
      build({ repeatTransition: 'loop' }),
    ).toThrowError(/Foreach state 'loop'.*finishTransition/);
  });

  test('rejects an empty-string repeatTransition (not just missing)', () => {
    expect(
      build({ repeatTransition: '', finishTransition: 'done' }),
    ).toThrowError(/Foreach state 'loop'.*repeatTransition/);
  });

  test('rejects a non-string repeatTransition', () => {
    // A JSON file with `"repeatTransition": null` ends up here at
    // runtime. The check must fail just as cleanly as for missing.
    expect(
      build({ repeatTransition: null, finishTransition: 'done' }),
    ).toThrowError(/Foreach state 'loop'.*repeatTransition/);
  });

  test('rejects a Foreach whose repeatTransition points at itself', () => {
    // A Foreach is a GATEWAY — it advances the iterator and
    // dispatches OUT. Pointing repeatTransition at itself would
    // spin in place with no LLM call (Foreach is type='auto') and
    // never run the per-item body. Catch at construction time.
    expect(
      build({ repeatTransition: 'loop', finishTransition: 'done' }),
    ).toThrowError(/'repeatTransition' pointing at itself.*GATEWAY.*\[loop\].*\[worker\].*\[loop\]/i);
  });

  test('rejects a Foreach whose finishTransition points at itself (unreachable terminal)', () => {
    expect(
      build({ repeatTransition: 'work', finishTransition: 'loop' }),
    ).toThrowError(/'finishTransition' pointing at itself.*unreachable terminal/i);
  });

  test('accepts the canonical Foreach pattern: [foreach] -> [worker] -> [foreach] -> [done]', () => {
    // The intended architecture: Foreach is a gateway, the worker
    // is a separate state that does the per-item work and returns
    // to the Foreach via a `next` edge to advance the iterator.
    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(
      {
        name: 'TestWorkflow',
        initialState: 'loop',
        states: [
          {
            type: 'Foreach',
            name: 'loop',
            description: 'gateway: advance iterator + dispatch',
            collectionProvider: { type: 'expression', expression: '[]' },
            iteratorParam: 'item',
            repeatTransition: 'work',     // → worker (per item)
            finishTransition: 'done',     // → exit (collection exhausted)
          },
          {
            type: 'SimpleTask',
            name: 'work',
            description: 'per-item worker',
            prompt: 'Process ${item}',
            abilities: [],
            // llmVisible:false (workflow-level name; the factory
            // translates it to runtime visibleToLLM:false) so the
            // transition auto-fires after the LLM call — without
            // it the worker would wait for the LLM to invoke a
            // `next` transition tool, which our simple mock doesn't
            // do.
            transitions: [{ name: 'next', target: 'loop', llmVisible: false }],  // back to gateway
          },
          { type: 'End', name: 'done', description: 'end' },
        ],
      } as any,
      {
        executor: new MockExecutor(),
        tools: [],
        initialParams: {},
        workingDirectory: process.cwd(),
      },
    );
    expect(() => agent.validateStateConfiguration()).not.toThrow();
  });
});

// ---------------------------------------------------------------
// End-to-end: run a canonical Foreach + worker pair and verify the
// iterator actually advances through every item. This is the
// regression test for the "stuck on item 0 forever" bug — entry
// actions now fire on every transition (including self-loop-style
// return-edges from the worker back to the Foreach gateway), so
// the iterator advances exactly once per round-trip.
// ---------------------------------------------------------------
describe('Foreach gateway + worker: iterator advances correctly', () => {
  /**
   * MockExecutor whose `execute` runs a per-call callback. The
   * canonical Foreach test wants the worker to record each item it
   * sees, then "transition out" by signalling completion — but
   * SimpleTask states with no transition tools fall back to the
   * single default transition. So the worker's only outgoing edge
   * (`next` → loop) is taken automatically.
   */
  class CallbackExecutor extends BaseLLMExecutor {
    private cb: (prompt: string) => Response;
    constructor(cb: (prompt: string) => Response) {
      super();
      this.cb = cb;
    }
    async execute(prompt: string): Promise<Response> {
      return this.cb(prompt);
    }
  }

  test('worker sees every item in the collection (regression: stuck on item 0)', async () => {
    const factory = new StateBasedAgentFactory();
    const items = ['alpha', 'beta', 'gamma', 'delta'];
    const itemsSeen: string[] = [];

    const agent = factory.createAgent(
      {
        name: 'IteratorTest',
        initialState: 'loop',
        states: [
          {
            type: 'Foreach',
            name: 'loop',
            description: 'gateway',
            collectionProvider: {
              type: 'expression',
              expression: JSON.stringify(items),
            },
            iteratorParam: 'item',
            indexParam: 'idx',
            repeatTransition: 'work',
            finishTransition: 'done',
          },
          {
            type: 'SimpleTask',
            name: 'work',
            description: 'per-item worker',
            prompt: 'Process ${item}',
            abilities: [],
            // No condition on this transition → it fires
            // unconditionally after the LLM call, returning to
            // the gateway.
            // llmVisible:false (workflow-level name; the factory
            // translates it to runtime visibleToLLM:false) so the
            // transition auto-fires after the LLM call — without
            // it the worker would wait for the LLM to invoke a
            // `next` transition tool, which our simple mock doesn't
            // do.
            transitions: [{ name: 'next', target: 'loop', llmVisible: false }],
          },
          { type: 'End', name: 'done', description: 'end' },
        ],
      } as any,
      {
        executor: new CallbackExecutor((prompt) => {
          // The LLM's "work" is to record which item it received.
          // The prompt has ${item} substituted by the framework.
          const m = prompt.match(/Process (\S+)/);
          if (m) itemsSeen.push(m[1]);
          return { content: 'ok' };
        }),
        tools: [],
        initialParams: {},
        workingDirectory: process.cwd(),
      },
    );

    await agent.execute();

    // The worker must have seen every item, in order. Before the
    // entry-actions-on-transition fix, this test would have seen
    // only 'alpha' repeated until maxIterations.
    expect(itemsSeen).toEqual(items);
    expect(agent.getCurrentState()).toBe('done');
  });

  test('empty collection short-circuits straight to the finishTransition', async () => {
    const factory = new StateBasedAgentFactory();
    let workerInvocations = 0;

    const agent = factory.createAgent(
      {
        name: 'EmptyIteratorTest',
        initialState: 'loop',
        states: [
          {
            type: 'Foreach',
            name: 'loop',
            description: 'gateway',
            collectionProvider: { type: 'expression', expression: '[]' },
            iteratorParam: 'item',
            repeatTransition: 'work',
            finishTransition: 'done',
          },
          {
            type: 'SimpleTask',
            name: 'work',
            description: 'per-item worker (should NEVER fire on []) ',
            prompt: 'Process ${item}',
            abilities: [],
            // llmVisible:false (workflow-level name; the factory
            // translates it to runtime visibleToLLM:false) so the
            // transition auto-fires after the LLM call — without
            // it the worker would wait for the LLM to invoke a
            // `next` transition tool, which our simple mock doesn't
            // do.
            transitions: [{ name: 'next', target: 'loop', llmVisible: false }],
          },
          { type: 'End', name: 'done', description: 'end' },
        ],
      } as any,
      {
        executor: new CallbackExecutor(() => {
          workerInvocations++;
          return { content: 'ok' };
        }),
        tools: [],
        initialParams: {},
        workingDirectory: process.cwd(),
      },
    );

    await agent.execute();
    expect(workerInvocations).toBe(0);
    expect(agent.getCurrentState()).toBe('done');
  });
});
