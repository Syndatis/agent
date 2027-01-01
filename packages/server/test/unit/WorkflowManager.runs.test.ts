import { mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import StateMachineAgent from '@syndatis-agent/core/agents/StateMachineAgent';
import BaseLLMExecutor from '@syndatis-agent/core/classes/BaseLLMExecutor';
import { ConnectionService, McpService, WorkspaceRegistry, getWorkspaceScope, setWorkspaceRegistry } from '@syndatis-agent/core/services';
import { open, type Database } from 'sqlite';
import sqlite3 from 'sqlite3';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

const mcp = vi.hoisted(() => ({
  initialize: vi.fn(async () => undefined),
  close: vi.fn(async () => undefined),
  constructor: vi.fn(),
}));

vi.mock('@syndatis-agent/core/classes/MCPClientWrapper', () => ({
  MCPClientWrapper: vi.fn(function MockMcpWrapper(names: string[]) {
    mcp.constructor(names);
    return { initializeClients: mcp.initialize, close: mcp.close };
  }),
}));

/** What each fake agent does when the run executes it. */
type Behaviour = (options: AgentOptions) => Promise<unknown>;
type AgentOptions = Record<string, any>;
const agents = vi.hoisted(() => ({
  created: [] as Array<{ options: AgentOptions; agent: any }>,
  behaviour: undefined as undefined | ((options: AgentOptions) => Promise<unknown>),
  /** Builds a real agent in place of the fake one. */
  build: undefined as undefined | (() => unknown),
}));

vi.mock('@syndatis-agent/core/agents/StateBasedAgentFactory', () => ({
  StateBasedAgentFactory: vi.fn(function MockFactory() {
    return {
      createAgent: (_config: unknown, options: AgentOptions) => {
        if (agents.build) return agents.build();
        let interrupted = false;
        const agent = {
          getCurrentState: () => 'work',
          getName: () => 'wf',
          toJSON: () => JSON.stringify({ state: 'work' }),
          fromJSON: vi.fn(async () => undefined),
          execute: vi.fn(async () => {
            if (interrupted) throw Object.assign(new Error('interrupted'), { name: 'WorkflowInterruptedError' });
            return agents.behaviour ? agents.behaviour(options) : { done: true };
          }),
          requestInterrupt: vi.fn(() => { interrupted = true; }),
          clearInterrupt: vi.fn(() => { interrupted = false; }),
        };
        agents.created.push({ options, agent });
        return agent;
      },
    };
  }),
}));

import { ChatHistoryStore } from '../../src/services/ChatHistoryStore.js';
import { SessionStore } from '../../src/services/SessionStore.js';
import { WorkflowManager } from '../../src/services/WorkflowManager.js';

const scratch = fileURLToPath(new URL(`../../../../.synagent/scratch/workflow-manager-tests/${process.pid}/`, import.meta.url));

const usesAbilities = {
  name: 'wf',
  initialState: 'work',
  states: [{ name: 'work', type: 'SimpleTask', abilities: ['file:read'], transitions: [] }],
};

let db: Database;
let store: SessionStore;
let registry: WorkspaceRegistry;
let transcripts: string[];

function manager(config: unknown = usesAbilities, withConnection = true): WorkflowManager {
  const m = new WorkflowManager(withConnection ? { provider: 'openai', id: 'conn-1' } : undefined);
  m.setSessionStore(store);
  const internals = m as unknown as {
    loadWorkflowConfig: (path: string) => Promise<unknown>;
    createExecutor: () => Promise<unknown>;
    createTranscriptSink: (id: string) => unknown;
  };
  vi.spyOn(internals, 'loadWorkflowConfig').mockResolvedValue(config);
  vi.spyOn(McpService, 'readServers').mockReturnValue([{ name: 'files' }]);
  vi.spyOn(internals, 'createExecutor').mockResolvedValue({ getName: () => 'exec' });
  // The transcript file would be written under ~/.synagent/logs.
  vi.spyOn(internals, 'createTranscriptSink').mockImplementation((id: string) => {
    transcripts.push(id);
    return { emit() {} };
  });
  return m;
}

async function settled(m: WorkflowManager, id: string): Promise<string> {
  await vi.waitFor(() => expect(m.getExecutionStatus(id)?.status).not.toBe('running'));
  // The run's finally (persist, MCP release) runs after the status flips.
  await new Promise((resolve) => setTimeout(resolve, 20));
  return m.getExecutionStatus(id)!.status;
}

function fakeRes() {
  const writes: string[] = [];
  return { writes, write: (chunk: string) => { writes.push(chunk); return true; } };
}

beforeAll(() => {
  mkdirSync(scratch, { recursive: true });
});

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

beforeEach(async () => {
  vi.clearAllMocks();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  agents.created.length = 0;
  agents.behaviour = undefined;
  agents.build = undefined;
  transcripts = [];
  db = await open({ filename: ':memory:', driver: sqlite3.Database });
  store = new SessionStore(db);
  await store.initialize();
  registry = new WorkspaceRegistry(`${scratch}workspace-${Math.random().toString(36).slice(2)}.json`);
  setWorkspaceRegistry(registry);
});

afterEach(async () => {
  setWorkspaceRegistry(null);
  await db.close();
  vi.restoreAllMocks();
});

describe('WorkflowManager: human input of concurrent runs', () => {
  test('a run that waits for input while another starts keeps its request, and each answer reaches its own run', async () => {
    agents.behaviour = (options) => options.humanInputHandler.requestInput('continue?', [{ name: 'go', label: 'Go' }]);
    const m = manager();
    const a = await m.startWorkflow('wf', {});
    await vi.waitFor(() => expect(m.isAwaitingInput(a)).toBe(true));
    const b = await m.startWorkflow('wf', {});
    await vi.waitFor(() => expect(m.isAwaitingInput(b)).toBe(true));

    expect(m.getPendingHumanInputEvent(a)?.data.executionId).toBe(a);
    expect(m.getPendingHumanInputEvent(b)?.data.executionId).toBe(b);
    // A's request reached A's stream, not B's.
    const typesOn = (id: string) => m.getExecutionStatus(id)!.sseInstrumentation.getRecentEvents()
      .map((event) => (event as { type: string }).type);
    expect(typesOn(a).filter((t) => t === 'human_input_required')).toHaveLength(1);
    expect(typesOn(b).filter((t) => t === 'human_input_required')).toHaveLength(1);

    expect(m.provideHumanInput(b, 'go')).toBe(true);
    expect(await settled(m, b)).toBe('completed');
    expect(m.isAwaitingInput(a)).toBe(true);
    expect(m.provideHumanInput(a, 'go')).toBe(true);
    expect(await settled(m, a)).toBe('completed');
  });
});

describe('WorkflowManager: what a run is built with', () => {
  test('a new run logs its transcript by default and stores that, and its agent gets the run scope', async () => {
    const project = registry.createProject({ name: 'Proj A' });
    const scope = registry.resolveScope({ projectId: project.id });
    const m = manager();
    const id = await m.startWorkflow('wf', {}, { workspaceScope: scope });
    await settled(m, id);
    expect(transcripts).toEqual([id]);
    expect((await store.getWorkflow(id))?.logToFile).toBe(true);
    expect(agents.created[0].options.workspaceScope).toEqual(scope);
  });

  test('a run revived after a restart keeps its scope and transcript, and resuming it runs in that scope', async () => {
    const project = registry.createProject({ name: 'Proj B' });
    const task = registry.createTask({ projectId: project.id, name: 'Task one' });
    const scope = { projectId: project.id, taskId: task.id };
    let seenScope: unknown;
    agents.behaviour = async () => { seenScope = getWorkspaceScope(); throw new Error('provider failed'); };
    const first = manager();
    const id = await first.startWorkflow('wf', {}, { workspaceScope: scope });
    expect(await settled(first, id)).toBe('error');

    // A new process: the run is rebuilt from its row.
    agents.created.length = 0;
    transcripts = [];
    mcp.constructor.mockClear();
    const second = manager();
    const revived = await second.hydrateExecutionFromRow(id);
    expect(revived?.status).toBe('error');
    expect(agents.created[0].options.workspaceScope).toEqual(scope);
    expect(transcripts).toEqual([id]);
    // Opening a stored run brings up no MCP servers.
    expect(mcp.constructor).not.toHaveBeenCalled();

    agents.behaviour = async () => { seenScope = getWorkspaceScope(); return { ok: true }; };
    expect(await second.resumeWorkflow(id)).toBe(true);
    expect(await settled(second, id)).toBe('completed');
    // Resuming rebuilt the runtime with its MCP servers, on the same stream.
    expect(mcp.constructor).toHaveBeenCalledWith(['files']);
    expect(agents.created).toHaveLength(2);
    expect(agents.created[1].options.workspaceScope).toEqual(scope);
    expect(agents.created[1].agent.fromJSON).toHaveBeenCalled();
    expect(second.getExecutionStatus(id)?.sseInstrumentation).toBe(revived!.sseInstrumentation);
    expect(seenScope).toEqual(scope);
  });

  test('a finished run reopened after a restart replays its output', async () => {
    agents.behaviour = async () => ({ __output: { summary: 'done' } });
    const first = manager();
    const id = await first.startWorkflow('wf', {});
    expect(await settled(first, id)).toBe('completed');

    const revived = await manager().hydrateExecutionFromRow(id);
    const completed = revived!.sseInstrumentation.getRecentEvents()
      .find((event) => (event as { type: string }).type === 'workflow_completed') as { data: { result: unknown } } | undefined;
    expect(completed?.data.result).toEqual({ __output: { summary: 'done' } });
  });
});

describe('WorkflowManager: default connection resolution', () => {
  test('a run with no connection of its own resolves the server default text connection', async () => {
    vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue('default-conn');
    vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue({
      id: 'default-conn', name: 'Default', provider: 'openai', model: 'gpt-x',
    } as never);
    const m = manager(usesAbilities, false);
    const id = await m.startWorkflow('wf', {});
    expect(await settled(m, id)).toBe('completed');
    expect(m.getExecutionStatus(id)?.connection?.id).toBe('default-conn');
    expect((await store.getWorkflow(id))?.connectionId).toBe('default-conn');
    expect(agents.created[0].options.defaultConnection).toMatchObject({ id: 'default-conn', model: 'gpt-x' });
    expect(ConnectionService.getConnection).toHaveBeenCalledWith('default-conn');
  });

  test('with no active text connection a run fails clearly at start and leaves no execution or row', async () => {
    vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue(undefined);
    const m = manager(usesAbilities, false);
    await expect(m.startWorkflow('wf', {})).rejects.toThrow(/No active text connection is configured/);
    expect((m as unknown as { executions: Map<string, unknown> }).executions.size).toBe(0);
    expect(agents.created).toHaveLength(0);
  });
});

describe('WorkflowManager: a run\'s stored events', () => {
  test('are stored as it runs; revived after a restart it replays them, numbers on, and stores nothing it re-announces', async () => {
    const events = new ChatHistoryStore(`${scratch}events-${Math.random().toString(36).slice(2)}.db`);
    await events.initialize();
    try {
      agents.behaviour = async (options) => {
        options.instrumentation.emit({ type: 'agent_message', data: { content: 'read the parser' } });
        return { __output: { summary: 'done' } };
      };
      const first = manager();
      first.setEventStore(events);
      const id = await first.startWorkflow('wf', {});
      expect(await settled(first, id)).toBe('completed');
      await first.flushRunEvents(id);
      const stored = await events.readEventTail(id, 100);
      expect(stored.map((b) => b.event.type)).toEqual(expect.arrayContaining(['agent_message', 'workflow_completed']));

      const second = manager();
      second.setEventStore(events);
      const revived = await second.hydrateExecutionFromRow(id);
      const log = revived!.sseInstrumentation.exportLog();
      expect(log.slice(0, stored.length)).toEqual(stored);
      // The restored state follows, numbered on; the run's own completion is not announced twice.
      const restored = log.slice(stored.length);
      expect(restored.length).toBeGreaterThan(0);
      expect(restored[0].seq).toBeGreaterThan(stored.at(-1)!.seq);
      expect(log.filter((b) => b.event.type === 'workflow_completed')).toHaveLength(1);
      await second.flushRunEvents(id);
      expect(await events.readEventTail(id, 100)).toHaveLength(stored.length);

      // A client opening it is replayed the stored log.
      const res = fakeRes();
      await revived!.sseInstrumentation.registerClient(id, res, { replaySince: 0, replayFilter: () => true });
      expect(res.writes.filter((w) => w.startsWith('id: ')).length).toBe(log.length);

      // Deleted, it takes its events with it.
      expect(await second.deleteExecution(id)).toBe(true);
      expect(await events.readEventTail(id, 100)).toEqual([]);
    } finally {
      await events.close();
    }
  });

  test('a run a chat mirrors (onEvent) is not stored twice', async () => {
    const events = new ChatHistoryStore(`${scratch}events-${Math.random().toString(36).slice(2)}.db`);
    await events.initialize();
    try {
      const m = manager();
      m.setEventStore(events);
      const id = await m.startWorkflow('wf', {}, { onEvent: () => {} });
      expect(await settled(m, id)).toBe('completed');
      await m.flushRunEvents(id);
      expect(await events.readEventTail(id, 100)).toEqual([]);
    } finally {
      await events.close();
    }
  });
});

describe('WorkflowManager: the end of a run', () => {
  test('a stop reaches the viewers registered under the session id', async () => {
    agents.behaviour = (options) => options.humanInputHandler.requestInput('wait', [{ name: 'go', label: 'Go' }]);
    const m = manager();
    const id = await m.startWorkflow('wf', {});
    await vi.waitFor(() => expect(m.isAwaitingInput(id)).toBe(true));
    const res = fakeRes();
    await m.getExecutionStatus(id)!.sseInstrumentation.registerClient('sess_test_1', res);

    expect(m.cancelWorkflow(id, 'stopped by user')).toBe(true);
    expect(res.writes.some((w) => w.includes('workflow_interrupted'))).toBe(true);
    expect(await settled(m, id)).toBe('interrupted');
    // An interrupted run keeps its MCP clients for a resume.
    expect(mcp.close).not.toHaveBeenCalled();
  });

  test.each([
    ['completed', async () => ({ ok: true })],
    ['error', async () => { throw new Error('boom'); }],
  ] as Array<[string, Behaviour]>)('a %s run closes its MCP clients', async (status, behaviour) => {
    agents.behaviour = behaviour;
    const m = manager();
    const id = await m.startWorkflow('wf', {});
    expect(await settled(m, id)).toBe(status);
    expect(mcp.close).toHaveBeenCalledOnce();
    expect(m.getExecutionStatus(id)?.mcpWrapper).toBeUndefined();
  });

  test('an aborted request is a failure with its own message, not an interrupt', async () => {
    agents.behaviour = async () => { throw new DOMException('This operation was aborted', 'AbortError'); };
    const m = manager();
    const id = await m.startWorkflow('wf', {});
    expect(await settled(m, id)).toBe('error');
    expect(m.getExecutionStatus(id)?.error).toBe('This operation was aborted');
  });

  test('an iterative run stopped and resumed gets a new progress narrator', async () => {
    vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue('default-conn' as never);
    agents.behaviour = (options) => options.humanInputHandler.requestInput('next?', [{ name: 'ask', label: 'Ask' }]);
    const m = manager({ ...usesAbilities, iterative: true });
    const id = await m.startWorkflow('wf', {});
    await vi.waitFor(() => expect(m.isAwaitingInput(id)).toBe(true));
    const firstNarrator = m.getExecutionStatus(id)!.narrator!;
    m.cancelWorkflow(id);
    await settled(m, id);
    expect(firstNarrator.isStopped).toBe(true);

    expect(await m.resumeWorkflow(id)).toBe(true);
    await vi.waitFor(() => expect(m.isAwaitingInput(id)).toBe(true));
    const secondNarrator = m.getExecutionStatus(id)!.narrator!;
    expect(secondNarrator).not.toBe(firstNarrator);
    expect(secondNarrator.isStopped).toBe(false);
    m.cancelWorkflow(id);
    await settled(m, id);
  });

  test('deleting reports whether there was anything to delete', async () => {
    const m = manager();
    const id = await m.startWorkflow('wf', {});
    await settled(m, id);
    expect(await m.deleteExecution(id)).toBe(true);
    expect(await m.deleteExecution(id)).toBe(false);
    expect(await m.deleteExecution('exec_unknown')).toBe(false);
  });
});

describe('WorkflowManager: resuming a run this process still holds', () => {
  /** `gather` writes memory that `trace` reads; `onTrace` is what the first turn in `trace` does. */
  function agentPausedInTrace(onTrace: () => Promise<never>): () => StateMachineAgent {
    return () => {
      let traced = false;
      class Executor extends BaseLLMExecutor {
        async executeStreaming(prompt: string) {
          if (prompt === 'Gather.') agent.getWorkflowMemory().set('project_directory', '/repo');
          else if (!traced) {
            traced = true;
            await onTrace();
          }
          return { content: prompt };
        }
      }
      const agent: StateMachineAgent = new StateMachineAgent([
        { name: 'gather', description: 'Writes', type: 'llm', tools: [], prompt: 'Gather.', transitions: [{ name: 'next', target: 'trace' }] },
        { name: 'trace', description: 'Reads', type: 'llm', tools: [], prompt: 'Audit $memory("project_directory").', transitions: [{ name: 'finish', target: 'end' }] },
        { name: 'end', description: 'Done', type: 'auto', tools: [], transitions: [] },
      ], 'gather', 10, [], new Executor(), 'wf');
      return agent;
    };
  }

  const memoryOf = (m: WorkflowManager, id: string) =>
    (m.getExecutionStatus(id)!.agent as unknown as StateMachineAgent).getWorkflowMemory().toObject();

  test('after a lost connection it goes on with the memory it had', async () => {
    agents.build = agentPausedInTrace(async () => { throw new Error('Request timed out.'); });
    const m = manager();
    const id = await m.startWorkflow('wf', {});
    expect(await settled(m, id)).toBe('interrupted');

    expect(await m.resumeWorkflow(id)).toBe(true);
    expect(await settled(m, id)).toBe('completed');
    expect(memoryOf(m, id)).toEqual({ project_directory: '/repo' });
  });

  test('after a stop it goes on with the memory it had', async () => {
    let reject: (error: Error) => void = () => {};
    const turn = new Promise<never>((_resolve, fail) => { reject = fail; });
    let tracing = false;
    agents.build = agentPausedInTrace(() => { tracing = true; return turn; });
    const m = manager();
    const id = await m.startWorkflow('wf', {});
    await vi.waitFor(() => expect(tracing).toBe(true));
    m.cancelWorkflow(id);
    reject(new Error('aborted'));
    expect(await settled(m, id)).toBe('interrupted');

    expect(await m.resumeWorkflow(id)).toBe(true);
    expect(await settled(m, id)).toBe('completed');
    expect(memoryOf(m, id)).toEqual({ project_directory: '/repo' });
  });
});

describe('WorkflowManager: one run asked for twice at once', () => {
  /** A run that failed in an earlier process, so resuming it has to rebuild its runtime first. */
  async function failedRun(): Promise<string> {
    agents.behaviour = async () => { throw new Error('provider failed'); };
    const first = manager();
    const id = await first.startWorkflow('wf', {});
    expect(await settled(first, id)).toBe('error');
    agents.created.length = 0;
    return id;
  }

  test('two resumes start it once, and both are told it runs', async () => {
    const id = await failedRun();
    let executed = 0;
    agents.behaviour = async () => { executed += 1; return { ok: true }; };
    const m = manager();
    await m.hydrateExecutionFromRow(id);
    expect(await Promise.all([m.resumeWorkflow(id), m.resumeWorkflow(id)])).toEqual([true, true]);
    const { agent } = m.getExecutionStatus(id)!;
    expect(await settled(m, id)).toBe('completed');
    expect(executed).toBe(1);
    // The dormant agent and one rebuilt to run: the one that ran is the one whose state is stored.
    expect(agents.created).toHaveLength(2);
    expect(m.getExecutionStatus(id)!.agent).toBe(agent);
    expect(await m.resumeWorkflow(id)).toBe(false);
  });

  test('a resume that failed does not stand in the way of the next one', async () => {
    const id = await failedRun();
    agents.behaviour = async () => ({ ok: true });
    const m = manager();
    await m.hydrateExecutionFromRow(id);
    vi.spyOn(m as unknown as { rebuildRuntime: () => Promise<boolean> }, 'rebuildRuntime').mockResolvedValueOnce(false);
    expect(await m.resumeWorkflow(id)).toBe(false);
    expect(await m.resumeWorkflow(id)).toBe(true);
    expect(await settled(m, id)).toBe('completed');
  });

  test('opened twice at once it is one execution, with one stream', async () => {
    const id = await failedRun();
    const m = manager();
    const [a, b] = await Promise.all([m.hydrateExecutionFromRow(id), m.hydrateExecutionFromRow(id)]);
    expect(a).not.toBeNull();
    expect(b).toBe(a);
    expect(agents.created).toHaveLength(1);
  });
});

describe('WorkflowManager: telling the session that started a run', () => {
  const start = async (behaviour: Behaviour | undefined, parentSessionId?: string) => {
    agents.behaviour = behaviour;
    const m = manager();
    const finished = vi.fn();
    m.onRunFinished(finished);
    const id = await m.startWorkflow('wf', {}, parentSessionId ? { parentSessionId } : {});
    return { m, id, finished };
  };

  test('a run that completes or fails is reported once, after it is stored', async () => {
    const ok = await start(async () => ({ report: 'all clean' }), 'sess_chat');
    await vi.waitFor(() => expect(ok.finished).toHaveBeenCalledTimes(1));
    expect(ok.finished.mock.calls[0][0]).toMatchObject({ executionId: ok.id, parentSessionId: 'sess_chat', outcome: 'completed', workflow: 'wf', result: { report: 'all clean' } });
    expect((await store.getWorkflow(ok.id))?.status).toBe('completed');

    const bad = await start(async () => { throw new Error('402 no credit'); }, 'sess_chat');
    await vi.waitFor(() => expect(bad.finished).toHaveBeenCalledTimes(1));
    expect(bad.finished.mock.calls[0][0]).toMatchObject({ outcome: 'error', error: '402 no credit' });
  });

  test('a lost connection is reported, a stop is not', async () => {
    const lost = await start(async () => { throw Object.assign(new Error('gone'), { name: 'WorkflowConnectionError' }); }, 'sess_chat');
    await vi.waitFor(() => expect(lost.finished).toHaveBeenCalledTimes(1));
    expect(lost.finished.mock.calls[0][0].outcome).toBe('disconnected');

    let unwind = () => {};
    const stopped = await start(() => new Promise((_, reject) => { unwind = () => reject(Object.assign(new Error('x'), { name: 'WorkflowInterruptedError' })); }), 'sess_chat');
    await vi.waitFor(() => expect(agents.created.at(-1)!.agent.execute).toHaveBeenCalled());
    stopped.m.cancelWorkflow(stopped.id);
    unwind();
    await settled(stopped.m, stopped.id);
    expect(stopped.finished).not.toHaveBeenCalled();
  });

  test('a run nobody started from a session is reported to nobody', async () => {
    const run = await start(undefined);
    await settled(run.m, run.id);
    expect(run.finished).not.toHaveBeenCalled();
  });

  test('a run resumed by another server process still knows who started it', async () => {
    const first = await start(async () => { throw new Error('boom'); }, 'sess_chat');
    await settled(first.m, first.id);
    agents.behaviour = undefined;
    const next = manager();
    const finished = vi.fn();
    next.onRunFinished(finished);
    expect(await next.resumeWorkflow(first.id)).toBe(true);
    await vi.waitFor(() => expect(finished).toHaveBeenCalledTimes(1));
    expect(finished.mock.calls[0][0]).toMatchObject({ parentSessionId: 'sess_chat', outcome: 'completed' });
  });
});

describe('WorkflowManager: runs taking turns on a connection', () => {
  /** Runs that go on until told to finish, in the order they began. */
  let begun: Array<{ n: unknown; finish: () => void }>;
  const order = () => begun.map(({ n }) => n);
  const connection = (maxParallel?: number, id = 'conn-1') => ({ connectionOverride: { provider: 'openai', id, name: id, maxParallel } });
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 30));
  const waiting = (m: WorkflowManager, id: string) => m.getExecutionStatus(id)?.slot?.waiting;

  beforeEach(() => {
    begun = [];
    vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue(null);
    agents.behaviour = (options) => new Promise((resolve) => {
      begun.push({ n: options.initialParams.n, finish: () => resolve({ done: true }) });
    });
  });

  test('without a maxParallel one runs at a time, the rest in the order they came', async () => {
    const m = manager();
    const ids: string[] = [];
    for (const n of [1, 2, 3]) ids.push(await m.startWorkflow('wf', { n }, connection()));
    expect(ids.map((id) => waiting(m, id))).toEqual([false, true, true]);
    await quiet();
    expect(order()).toEqual([1]);
    begun[0].finish();
    await vi.waitFor(() => expect(order()).toEqual([1, 2]));
    await quiet();
    expect(order()).toEqual([1, 2]);
    begun[1].finish();
    await vi.waitFor(() => expect(order()).toEqual([1, 2, 3]));
  });

  test('as many run as maxParallel allows, starts at once included, and connections do not hold one another up', async () => {
    const m = manager();
    await Promise.all([1, 2, 3].map((n) => m.startWorkflow('wf', { n }, connection(2))));
    await m.startWorkflow('wf', { n: 'other' }, connection(1, 'conn-2'));
    await vi.waitFor(() => expect(begun).toHaveLength(3));
    await quiet();
    expect(order()).toHaveLength(3);
    expect(order()).toContain('other');
  });

  test('the setting on file counts, read again when a place comes free', async () => {
    const stored = vi.mocked(ConnectionService.getConnection).mockResolvedValue({ id: 'conn-1', maxParallel: 1 } as never);
    const m = manager();
    for (const n of [1, 2, 3]) await m.startWorkflow('wf', { n }, connection(9));
    await quiet();
    expect(order()).toEqual([1]);
    stored.mockResolvedValue({ id: 'conn-1', maxParallel: 2 } as never);
    begun[0].finish();
    await vi.waitFor(() => expect(order()).toEqual([1, 2, 3]));
  });

  test('a run that fails frees its place', async () => {
    const goOn = agents.behaviour!;
    agents.behaviour = async (options) => {
      if (options.initialParams.n === 1) throw new Error('boom');
      return goOn(options);
    };
    const m = manager();
    await m.startWorkflow('wf', { n: 1 }, connection());
    await m.startWorkflow('wf', { n: 2 }, connection());
    await vi.waitFor(() => expect(order()).toEqual([2]));
  });

  test('a run stopped while it waits never starts, loses its place, and can be resumed', async () => {
    const m = manager();
    await m.startWorkflow('wf', { n: 1 }, connection());
    const second = await m.startWorkflow('wf', { n: 2 }, connection());
    await m.startWorkflow('wf', { n: 3 }, connection());
    expect(m.cancelWorkflow(second, 'not now')).toBe(true);
    expect(await settled(m, second)).toBe('interrupted');
    expect(m.getExecutionStatus(second)?.error).toBe('not now');
    begun[0].finish();
    await vi.waitFor(() => expect(order()).toEqual([1, 3]));

    expect(await m.resumeWorkflow(second)).toBe(true);
    await quiet();
    expect(order()).toEqual([1, 3]);
    expect(waiting(m, second)).toBe(true);
    begun[1].finish();
    await vi.waitFor(() => expect(order()).toEqual([1, 3, 2]));
  });

  test('a run waiting for the user lets another run, and goes first once answered', async () => {
    const goOn = agents.behaviour!;
    const answered = vi.fn();
    agents.behaviour = async (options) => {
      if (options.initialParams.n === 'asks') {
        await options.humanInputHandler.requestInput('continue?', [{ name: 'go', label: 'Go' }]);
        answered();
      }
      return goOn(options);
    };
    const m = manager();
    const asks = await m.startWorkflow('wf', { n: 'asks' }, connection());
    await m.startWorkflow('wf', { n: 2 }, connection());
    await m.startWorkflow('wf', { n: 3 }, connection());
    await vi.waitFor(() => expect(order()).toEqual([2]));

    expect(m.provideHumanInput(asks, 'go')).toBe(true);
    await quiet();
    expect(answered).not.toHaveBeenCalled();
    begun[0].finish();
    await vi.waitFor(() => expect(order()).toEqual([2, 'asks']));
    begun[1].finish();
    await vi.waitFor(() => expect(order()).toEqual([2, 'asks', 3]));
  });

  test('stopping a run that waits for the user ends it though the connection is busy', async () => {
    const goOn = agents.behaviour!;
    agents.behaviour = (options) => (options.initialParams.n === 'asks'
      ? options.humanInputHandler.requestInput('continue?', [{ name: 'go', label: 'Go' }]) : goOn(options));
    const m = manager();
    const asks = await m.startWorkflow('wf', { n: 'asks' }, connection());
    await m.startWorkflow('wf', { n: 2 }, connection());
    await vi.waitFor(() => expect(order()).toEqual([2]));
    m.cancelWorkflow(asks);
    expect(await settled(m, asks)).toBe('interrupted');
    await m.startWorkflow('wf', { n: 3 }, connection());
    await quiet();
    expect(order()).toEqual([2]);
  });

  test('a waiting run says why, to its viewers and to the caller that mirrors it', async () => {
    const m = manager();
    await m.startWorkflow('wf', { n: 1 }, connection());
    const seen: string[] = [];
    const onEvent = (event: { type: string; data?: unknown }) => {
      if (event.type === 'executor_notice') seen.push((event.data as { message: string }).message);
    };
    await m.startWorkflow('wf', { n: 2 }, { ...connection(), onEvent });
    await vi.waitFor(() => expect(seen).toEqual([expect.stringMatching(/Waiting for connection 'conn-1': it runs 1 workflow at a time .* Place in line: 1\./)]));
    begun[0].finish();
    await vi.waitFor(() => expect(seen[1]).toContain('the workflow is running'));
  });
});
