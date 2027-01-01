import StateMachineAgent, { WorkflowConnectionError, WorkflowInterruptedError } from '../../src/agents/StateMachineAgent';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';

// Auto states drive these tests, so the executor is never actually
// called — a no-op reply is enough to satisfy the type.
class NoopExecutor extends BaseLLMExecutor {
  async execute(_prompt: string): Promise<Response> {
    return { content: '' };
  }
}

// A two-state machine that walks from `work` straight to a terminal
// `end` via a default transition, with no LLM turn in between. Lets us
// exercise execute()'s init path (fresh vs resumed) deterministically.
const autoStates = [
  {
    name: 'work',
    description: 'Working state',
    type: 'auto' as const,
    tools: [],
    transitions: [{ name: 'finish', target: 'end' }],
  },
  {
    name: 'end',
    description: 'Terminal state',
    type: 'auto' as const,
    tools: [],
    transitions: [],
  },
];

describe('StateMachineAgent - resume from checkpoint', () => {
  test('resume preserves restored workflow memory and stateParams (does NOT wipe the checkpoint)', async () => {
    // Build a checkpoint as if a prior run had accumulated work.
    const original = new StateMachineAgent(autoStates, 'work', 20, [], new NoopExecutor(), 'Orig');
    original.getWorkflowMemory().loadObject({ findings: JSON.stringify(['vuln-A', 'vuln-B']) });
    original.getStateParameters().set('candidate', 'gguf.cpp');
    const snapshot = original.toJSON();

    // Rehydrate into a fresh agent (the resume path: fromJSON → execute).
    const revived = new StateMachineAgent(autoStates, 'work', 20, [], new NoopExecutor(), 'Revived');
    await revived.fromJSON(snapshot);

    // Sanity: the snapshot is restored before the run starts.
    expect(revived.getWorkflowMemory().toObject().findings).toBe(JSON.stringify(['vuln-A', 'vuln-B']));
    expect(revived.getStateParameters().get('candidate')).toBe('gguf.cpp');

    await revived.execute();

    // The whole point of the fix: a resumed execute() must NOT clear the
    // restored memory/params on its first tick.
    expect(revived.getWorkflowMemory().toObject().findings).toBe(JSON.stringify(['vuln-A', 'vuln-B']));
    expect(revived.getStateParameters().get('candidate')).toBe('gguf.cpp');
    expect(revived.getCurrentState()).toBe('end');
  });

  test('resume input only fills gaps — it never clobbers a value the prior run mutated', async () => {
    const original = new StateMachineAgent(autoStates, 'work', 20, [], new NoopExecutor(), 'Orig');
    original.getStateParameters().set('projectDirectory', '/mutated/by/prior/run');
    const snapshot = original.toJSON();

    const revived = new StateMachineAgent(autoStates, 'work', 20, [], new NoopExecutor(), 'Revived');
    await revived.fromJSON(snapshot);

    // The caller re-supplies the ORIGINAL input params on resume.
    await revived.execute({ projectDirectory: '/original/input', freshKey: 'added' });

    // The mutated value survives; only the genuinely-absent key is added.
    expect(revived.getStateParameters().get('projectDirectory')).toBe('/mutated/by/prior/run');
    expect(revived.getStateParameters().get('freshKey')).toBe('added');
  });

  test('a fresh (non-resumed) execute still clears workflow memory', async () => {
    const agent = new StateMachineAgent(autoStates, 'work', 20, [], new NoopExecutor(), 'Fresh');
    // Pre-seed memory, then run WITHOUT a fromJSON — the fresh path must
    // wipe it exactly as before (no regression to the normal lifecycle).
    agent.getWorkflowMemory().loadObject({ stale: 'should-be-cleared' });

    await agent.execute();

    expect(agent.getWorkflowMemory().toObject()).toEqual({});
    expect(agent.getCurrentState()).toBe('end');
  });

  test('recorded interaction history round-trips through toJSON/fromJSON (v6)', async () => {
    const original = new StateMachineAgent(autoStates, 'work', 20, [], new NoopExecutor(), 'Orig');
    // Seed the (private) interaction map the way a `record` transition
    // would, then serialize.
    (original as unknown as {
      interactionHistoryMap: Map<string, Array<{ role: 'user' | 'agent'; content: string }>>;
    }).interactionHistoryMap = new Map([
      ['conv1', [{ role: 'user', content: 'audit gguf.cpp' }, { role: 'agent', content: 'found integer overflow' }]],
    ]);
    const snapshot = original.toJSON();
    expect(JSON.parse(snapshot).version).toBe(6);

    const revived = new StateMachineAgent(autoStates, 'work', 20, [], new NoopExecutor(), 'Revived');
    await revived.fromJSON(snapshot);

    const history = revived.formatInteractionHistory('conv1');
    expect(history).toContain('audit gguf.cpp');
    expect(history).toContain('found integer overflow');
  });

  test('older (v5) snapshots without interactionHistory still load and default to empty', async () => {
    const v5 = JSON.stringify({
      version: 5,
      currentState: 'work',
      stateParams: [['candidate', 'x']],
      iterationCount: 3,
      previousState: null,
      consecutiveSameStateTransitions: 0,
      error: null,
      workflowMemory: { k: 'v' },
      descriptiveMode: false,
    });
    const agent = new StateMachineAgent(autoStates, 'work', 20, [], new NoopExecutor(), 'Legacy');
    await agent.fromJSON(v5);
    expect(agent.getStateParameters().get('candidate')).toBe('x');
    expect(agent.getWorkflowMemory().toObject().k).toBe('v');
    expect(agent.formatInteractionHistory()).toBe('');
  });
});

/** Runs the next step of its script on each call; an exhausted script replies and moves nothing. */
class ScriptedExecutor extends BaseLLMExecutor {
  public prompts: string[] = [];
  constructor(private readonly script: Array<() => Promise<void> | void>) {
    super();
  }
  async execute(prompt: string): Promise<Response> {
    this.prompts.push(prompt);
    await this.script.shift()?.();
    return { content: 'ok' };
  }
}

const readingStates = [
  {
    name: 'trace',
    description: 'Reads what an earlier state wrote',
    type: 'llm' as const,
    tools: [],
    prompt: 'Audit $memory("project_directory").',
    transitions: [{ name: 'finish', target: 'end' }],
  },
  { name: 'end', description: 'Terminal state', type: 'auto' as const, tools: [], transitions: [] },
];

describe('StateMachineAgent - resuming the live agent', () => {
  /** An agent in `trace`, past the state that wrote its memory. */
  async function agentWithMemory(executor: BaseLLMExecutor): Promise<StateMachineAgent> {
    const agent = new StateMachineAgent(readingStates, 'trace', 5, [], executor, 'Live');
    const snapshot = JSON.parse(agent.toJSON());
    await agent.fromJSON(JSON.stringify({ ...snapshot, workflowMemory: { project_directory: '/repo' } }));
    return agent;
  }

  test('a run paused by a lost connection keeps its memory and parameters, each time it is resumed', async () => {
    const down = () => { throw new Error('Request timed out.'); };
    const executor = new ScriptedExecutor([down, down]);
    const agent = await agentWithMemory(executor);
    await expect(agent.execute({ depth: 1 })).rejects.toBeInstanceOf(WorkflowConnectionError);
    agent.getStateParameters().set('depth', 2);

    agent.clearInterrupt();
    await expect(agent.execute({ depth: 1 })).rejects.toBeInstanceOf(WorkflowConnectionError);

    agent.clearInterrupt();
    await agent.execute({ depth: 1 });
    expect(executor.prompts).toHaveLength(3);
    expect(executor.prompts[2]).toContain('Audit /repo.');
    expect(agent.getWorkflowMemory().toObject()).toEqual({ project_directory: '/repo' });
    expect(agent.getStateParameters().get('depth')).toBe(2);
    expect(agent.getCurrentState()).toBe('end');
  });

  test('a run stopped by the user keeps what it wrote before the stop', async () => {
    const executor = new ScriptedExecutor([() => {
      agent.getWorkflowMemory().set('finding_0', 'overflow');
      agent.requestInterrupt('stop');
      throw new Error('aborted');
    }]);
    const agent: StateMachineAgent = await agentWithMemory(executor);
    await expect(agent.execute()).rejects.toBeInstanceOf(WorkflowInterruptedError);

    agent.clearInterrupt();
    await agent.execute();
    expect(agent.getWorkflowMemory().toObject()).toEqual({ project_directory: '/repo', finding_0: 'overflow' });
    expect(agent.getCurrentState()).toBe('end');
  });

  test('a run stopped before it began starts as a new one', async () => {
    const agent = new StateMachineAgent(autoStates, 'work', 20, [], new NoopExecutor(), 'Queued');
    agent.getWorkflowMemory().loadObject({ stale: 'should-be-cleared' });
    agent.requestInterrupt('not now');
    agent.clearInterrupt();
    await agent.execute({ depth: 1 });
    expect(agent.getWorkflowMemory().toObject()).toEqual({});
    expect(agent.getStateParameters().get('depth')).toBe(1);
  });

  test('a second execute without a resume still starts fresh', async () => {
    const agent = new StateMachineAgent(autoStates, 'work', 20, [], new NoopExecutor(), 'Reused');
    await agent.execute();
    agent.getWorkflowMemory().loadObject({ stale: 'should-be-cleared' });
    await agent.execute();
    expect(agent.getWorkflowMemory().toObject()).toEqual({});
  });
});
