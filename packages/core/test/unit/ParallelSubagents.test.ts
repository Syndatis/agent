import { describe, it, expect, vi, afterEach } from 'vitest';

import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';
import { ConnectionService } from '../../src/services/ConnectionService';
import type { StateGraphConfig } from '../../src/types/state-machine';

/**
 * A child executor that completes the minimal one-shot explore agent by
 * calling its `report(findings)` operation tool. Records that it ran and
 * on which connection tag.
 */
class ReportingExecutor extends BaseLLMExecutor {
  public ran = false;
  constructor(public readonly tag: string) {
    super();
  }
  async execute(_prompt: string): Promise<Response> {
    const tool = this.tools.find((t) => t.name === 'report');
    if (tool) {
      this.ran = true;
      const findings = `found by ${this.tag}`;
      const tc = { name: 'report', id: `${this.tag}_1`, arguments: { findings } };
      this.messages.push({ role: 'assistant', content: '', tool_calls: [tc] });
      const result = await tool.executor({ findings });
      this.messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: typeof result === 'string' ? result : result.content,
      });
      return { content: `done ${this.tag}` };
    }
    return { content: `no-report-tool ${this.tag}` };
  }
}

/**
 * A ReportingExecutor that waits before doing its work — lets a test
 * assert that a SLOW sibling is still awaited when a fast sibling fails.
 */
class SlowReportingExecutor extends ReportingExecutor {
  constructor(tag: string, private readonly delayMs: number) {
    super(tag);
  }
  async execute(prompt: string): Promise<Response> {
    await new Promise((r) => setTimeout(r, this.delayMs));
    return super.execute(prompt);
  }
}

/** A child executor that dies the way a broken connection does. */
class FailingExecutor extends BaseLLMExecutor {
  constructor(public readonly tag: string) {
    super();
  }
  async execute(): Promise<Response> {
    throw new Error('Connection error.');
  }
}

/**
 * A child executor whose `execute` blocks until it is interrupted. Lets a
 * test hold the parallel phase open, fire an interrupt on the PARENT, and
 * assert the interrupt reached this (independently-executored) child.
 */
class BlockingExecutor extends BaseLLMExecutor {
  public interrupted = false;
  private release?: () => void;
  constructor(public readonly tag: string) {
    super();
  }
  async execute(_prompt: string): Promise<Response> {
    await new Promise<void>((resolve) => {
      this.release = resolve;
    });
    return { content: `unblocked ${this.tag}` };
  }
  interrupt(reason?: string): void {
    this.interrupted = true;
    this.release?.();
    super.interrupt(reason);
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ParallelSubagents state', () => {
  it('runs each agent on its own executor and writes every outputKey', async () => {
    const built: ReportingExecutor[] = [];
    vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id: string) => ({
      id,
      name: id,
      provider: 'openai',
    }) as any);
    vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async (conn: any) => {
      const exec = new ReportingExecutor(conn.id);
      built.push(exec);
      return exec as any;
    });

    const config: StateGraphConfig = {
      name: 'parallel-test',
      version: '1.0.0',
      initialState: 'explore',
      maxIterations: 20,
      states: [
        {
          type: 'ParallelSubagents',
          name: 'explore',
          description: 'explore in parallel',
          agents: [
            { label: 'primary', connectionId: 'connA', abilities: ['file:read'], prompt: 'explore ${topic}', outputKey: 'findingsPrimary' },
            { label: 'secondary', connectionId: 'connB', abilities: ['file:read'], prompt: 'explore ${topic}', outputKey: 'findingsSecondary' },
            { label: 'tertiary', connectionId: 'connC', abilities: ['file:read'], prompt: 'explore ${topic}', outputKey: 'findingsTertiary' },
          ],
          targetState: 'END',
        },
        { type: 'End', name: 'END', description: 'done' },
      ],
    };

    // Parent base executor is never invoked (both states are 'auto').
    const base = new ReportingExecutor('BASE');
    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(config, { executor: base as any, initialParams: { topic: 'auth' } });

    await agent.execute({ topic: 'auth' });

    const params = agent.getStateParameters();
    expect(params.get('findingsPrimary')).toBe('found by connA');
    expect(params.get('findingsSecondary')).toBe('found by connB');
    expect(params.get('findingsTertiary')).toBe('found by connC');

    // Three INDEPENDENT executors were built (never shared), all ran.
    expect(built).toHaveLength(3);
    expect(built.every((e) => e.ran)).toBe(true);
    expect(new Set(built).size).toBe(3);
    expect(base.ran).toBe(false);

    expect(agent.getCurrentState()).toBe('END');
  });

  it('names each child executor after its agent so log events are attributable', async () => {
    const built: ReportingExecutor[] = [];
    vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id: string) => ({
      id,
      name: id,
      provider: 'openai',
    }) as any);
    vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async (conn: any) => {
      const exec = new ReportingExecutor(conn.id);
      built.push(exec);
      return exec as any;
    });

    const config: StateGraphConfig = {
      name: 'attribution-test',
      version: '1.0.0',
      initialState: 'explore',
      maxIterations: 20,
      states: [
        {
          type: 'ParallelSubagents',
          name: 'explore',
          description: 'explore in parallel',
          agents: [
            { label: 'primary', connectionId: 'connA', abilities: ['file:read'], prompt: 'go', outputKey: 'findingsPrimary' },
            { label: 'secondary', connectionId: 'connB', abilities: ['file:read'], prompt: 'go', outputKey: 'findingsSecondary' },
          ],
          targetState: 'END',
        },
        { type: 'End', name: 'END', description: 'done' },
      ],
    };

    const base = new ReportingExecutor('BASE');
    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(config, { executor: base as any, initialParams: {} });
    await agent.execute({});

    // Each child executor emits under `<state>__<label>` — the desktop log
    // strips the `explore__` prefix to badge the row as "primary"/"secondary".
    const names = new Set(built.map((e) => e.getName()));
    expect(names).toEqual(new Set(['explore__primary', 'explore__secondary']));
  });

  it('skips an optional agent whose connection param is unset', async () => {
    const built: ReportingExecutor[] = [];
    vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id: string) => ({
      id,
      name: id,
      provider: 'openai',
    }) as any);
    vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async (conn: any) => {
      const exec = new ReportingExecutor(conn.id);
      built.push(exec);
      return exec as any;
    });

    const config: StateGraphConfig = {
      name: 'optional-test',
      version: '1.0.0',
      initialState: 'explore',
      maxIterations: 20,
      states: [
        {
          type: 'ParallelSubagents',
          name: 'explore',
          description: 'explore with an optional third agent',
          agents: [
            { label: 'primary', connectionId: 'connA', abilities: ['file:read'], prompt: 'explore', outputKey: 'findingsPrimary' },
            // Third agent references a param the caller did not supply.
            { label: 'tertiary', connectionId: '${tertiaryConnection}', optional: true, abilities: ['file:read'], prompt: 'explore', outputKey: 'findingsTertiary' },
          ],
          targetState: 'END',
        },
        { type: 'End', name: 'END', description: 'done' },
      ],
    };

    const base = new ReportingExecutor('BASE');
    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(config, { executor: base as any, initialParams: {} });

    await agent.execute({});

    const params = agent.getStateParameters();
    expect(params.get('findingsPrimary')).toBe('found by connA');
    // The optional agent was skipped: no executor built for it, and its
    // outputKey holds a note (so downstream `${findingsTertiary}` resolves).
    expect(built).toHaveLength(1);
    expect(String(params.get('findingsTertiary'))).toContain('skipped');
    expect(agent.getCurrentState()).toBe('END');
  });

  it('an agent naming no connection runs on the default one, on an executor of its own', async () => {
    // An ad-hoc workflow's agents usually name none: the caller's connection
    // is the default, and it is never shared between agents.
    const built: ReportingExecutor[] = [];
    const lookup = vi.spyOn(ConnectionService, 'getConnection');
    vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async (conn: any) => {
      const exec = new ReportingExecutor(conn.id);
      built.push(exec);
      return exec as any;
    });
    const config: StateGraphConfig = {
      name: 'default-connection-test',
      version: '1.0.0',
      initialState: 'explore',
      maxIterations: 20,
      states: [
        {
          type: 'ParallelSubagents',
          name: 'explore',
          description: 'two agents, no connections named',
          agents: [
            { label: 'one', prompt: 'explore', outputKey: 'first' },
            { label: 'two', prompt: 'explore', outputKey: 'second' },
          ],
          targetState: 'END',
        },
        { type: 'End', name: 'END', description: 'done' },
      ],
    };
    const base = new ReportingExecutor('BASE');
    const agent = new StateBasedAgentFactory().createAgent(config, {
      executor: base as any,
      initialParams: {},
      defaultConnection: { id: 'chatConn', name: 'chat', provider: 'openai' } as any,
    });
    await agent.execute({});

    const params = agent.getStateParameters();
    expect(params.get('first')).toBe('found by chatConn');
    expect(params.get('second')).toBe('found by chatConn');
    expect(built).toHaveLength(2);
    expect(new Set(built).size).toBe(2);
    expect(base.ran).toBe(false);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('an agent naming no connection fails, saying so, when the run has no default', async () => {
    const config: StateGraphConfig = {
      name: 'no-default-test',
      version: '1.0.0',
      initialState: 'explore',
      maxIterations: 20,
      states: [
        {
          type: 'ParallelSubagents',
          name: 'explore',
          description: 'no connection anywhere',
          agents: [{ label: 'one', prompt: 'explore', outputKey: 'first' }],
          targetState: 'END',
        },
        { type: 'End', name: 'END', description: 'done' },
      ],
    };
    const agent = new StateBasedAgentFactory().createAgent(config, {
      executor: new ReportingExecutor('BASE') as any,
      initialParams: {},
    });
    await agent.execute({}).catch(() => undefined);
    expect(String(agent.getStateParameters().get('first'))).toContain('names no connectionId and the run has no default connection');
  });

  it('a failing agent does not abandon its still-running sibling (allSettled join)', async () => {
    // Regression: the join used Promise.all, so the secondary explorer
    // dying on a transient connection error at t+1.5s rejected the whole
    // state — the primary explorer kept running ORPHANED for 15 minutes
    // into states the parent had already left, and its findings were
    // dropped (July 14 coding-council run, exec_1784030150948_gpck70j).
    vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id: string) => ({
      id,
      name: id,
      provider: 'openai',
    }) as any);
    vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async (conn: any) =>
      (conn.id === 'connFail'
        ? new FailingExecutor(conn.id)
        : new SlowReportingExecutor(conn.id, 60)) as any,
    );

    const config: StateGraphConfig = {
      name: 'partial-failure-test',
      version: '1.0.0',
      initialState: 'explore',
      maxIterations: 20,
      states: [
        {
          type: 'ParallelSubagents',
          name: 'explore',
          description: 'one agent dies fast, the other works slowly',
          agents: [
            { label: 'primary', connectionId: 'connFail', abilities: ['file:read'], prompt: 'explore', outputKey: 'findingsPrimary' },
            { label: 'secondary', connectionId: 'connSlow', abilities: ['file:read'], prompt: 'explore', outputKey: 'findingsSecondary' },
          ],
          targetState: 'END',
        },
        { type: 'End', name: 'END', description: 'done' },
      ],
    };

    const base = new ReportingExecutor('BASE');
    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(config, { executor: base as any, initialParams: {} });

    await agent.execute({});

    const params = agent.getStateParameters();
    // The slow sibling was AWAITED to completion — its findings landed.
    expect(params.get('findingsSecondary')).toBe('found by connSlow');
    // The dead agent's outputKey resolves to an explicit failure marker,
    // so the next state knows the perspective is missing.
    expect(String(params.get('findingsPrimary'))).toContain('FAILED');
    expect(String(params.get('findingsPrimary'))).toContain('Connection error.');
    // Partial results are usable: the state still reaches its target.
    expect(agent.getCurrentState()).toBe('END');
  });

  it('errors the state when EVERY agent fails', async () => {
    vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id: string) => ({
      id,
      name: id,
      provider: 'openai',
    }) as any);
    vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async (conn: any) =>
      new FailingExecutor(conn.id) as any,
    );

    const config: StateGraphConfig = {
      name: 'total-failure-test',
      version: '1.0.0',
      initialState: 'explore',
      maxIterations: 20,
      states: [
        {
          type: 'ParallelSubagents',
          name: 'explore',
          description: 'every agent dies',
          agents: [
            { label: 'primary', connectionId: 'connA', abilities: ['file:read'], prompt: 'explore', outputKey: 'findingsPrimary' },
            { label: 'secondary', connectionId: 'connB', abilities: ['file:read'], prompt: 'explore', outputKey: 'findingsSecondary' },
          ],
          targetState: 'END',
        },
        { type: 'End', name: 'END', description: 'done' },
      ],
    };

    const base = new ReportingExecutor('BASE');
    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(config, { executor: base as any, initialParams: {} });

    await agent.execute({}).catch(() => undefined);

    const params = agent.getStateParameters();
    // Total failure is surfaced as a state error, not a silent success.
    expect(String(params.get('__error'))).toContain('no agent produced findings');
    // Both outputKeys still resolve (to failure markers) for any
    // downstream template that references them.
    expect(String(params.get('findingsPrimary'))).toContain('FAILED');
    expect(String(params.get('findingsSecondary'))).toContain('FAILED');
  });

  it('forwards a parent interrupt to in-flight child agents', async () => {
    const built: BlockingExecutor[] = [];
    vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id: string) => ({
      id,
      name: id,
      provider: 'openai',
    }) as any);
    vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async (conn: any) => {
      const exec = new BlockingExecutor(conn.id);
      built.push(exec);
      return exec as any;
    });

    const config: StateGraphConfig = {
      name: 'interrupt-test',
      version: '1.0.0',
      initialState: 'explore',
      maxIterations: 20,
      states: [
        {
          type: 'ParallelSubagents',
          name: 'explore',
          description: 'explore in parallel (children block until interrupted)',
          agents: [
            { label: 'primary', connectionId: 'connA', abilities: ['file:read'], prompt: 'explore', outputKey: 'findingsPrimary' },
            { label: 'secondary', connectionId: 'connB', abilities: ['file:read'], prompt: 'explore', outputKey: 'findingsSecondary' },
          ],
          targetState: 'END',
        },
        { type: 'End', name: 'END', description: 'done' },
      ],
    };

    const base = new BlockingExecutor('BASE');
    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(config, { executor: base as any, initialParams: {} });

    // Start the run; it parks in the parallel phase because both children block.
    const run = agent.execute({}).catch(() => 'interrupted');

    // Wait until both child executors exist (i.e. the parallel phase is live).
    const deadline = Date.now() + 2000;
    while (built.length < 2 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(built).toHaveLength(2);

    // Interrupt the PARENT — must reach both children on their own executors.
    agent.requestInterrupt('user interrupt');

    await run;

    expect(built.every((e) => e.interrupted)).toBe(true);
    // The run bailed rather than advancing to END.
    expect(agent.getCurrentState()).not.toBe('END');
  });
});
