import { StateBasedAgentFactory } from '../../src/agents/StateBasedAgentFactory';
import StateMachineAgent, { WorkflowConnectionError } from '../../src/agents/StateMachineAgent';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import { Response } from '../../src/classes/LLMExecutor';
import type { StateGraphConfig } from '../../src/types/state-machine';

/**
 * A dropped LLM connection should PAUSE the run resumably, not end it as a
 * hard error. The executor already retries transient blips internally; once
 * it gives up and throws a connection error, the agent loop must escape with
 * a WorkflowConnectionError (which the server finalizer maps to
 * status='interrupted' — resumable) instead of swallowing it and burning the
 * consecutive-error budget against a dead socket until it aborts as 'error'.
 */

/** Executor whose every LLM call throws a given (connection) error. */
class ConnectionFailingExecutor extends BaseLLMExecutor {
  public calls = 0;
  constructor(private readonly message: string) {
    super();
  }
  async execute(_prompt: string): Promise<Response> {
    this.calls++;
    throw new Error(this.message);
  }
}

/**
 * Throws a (non-connection) error on the first `failTimes` calls, then
 * succeeds — and on success drives the named transition tool so the state
 * actually advances. Models a state that hits a transient glitch and then
 * recovers, which is the scenario that left `_error` stuck and tripped the
 * NEXT state's errorTransition.
 */
class FlakyThenSucceedExecutor extends BaseLLMExecutor {
  public calls = 0;
  constructor(private readonly failTimes: number, private readonly transitionName: string) {
    super();
  }
  async execute(_prompt: string): Promise<Response> {
    this.calls++;
    if (this.calls <= this.failTimes) {
      throw new Error('TypeError: transient parse glitch'); // NOT a connection error
    }
    const tool = this.getTools().find((t) => t.name === this.transitionName);
    if (tool) await tool.executor({});
    return { content: 'ok' } as Response;
  }
}

function buildConfig(): StateGraphConfig {
  return {
    name: 'connection-error-test',
    version: '1.0.0',
    initialState: 'work',
    defaultHistoryMode: 'clear',
    states: [
      {
        type: 'SimpleTask',
        name: 'work',
        description: 'Do a thing that needs the LLM',
        prompt: 'Do the work.',
        abilities: [],
        transitions: [{ name: 'next', target: 'done', description: 'Done' }],
      } as StateGraphConfig['states'][number],
      { type: 'End', name: 'done', description: 'Done' } as StateGraphConfig['states'][number],
    ],
  };
}

describe('StateMachineAgent — connection errors are resumable, not hard failures', () => {
  test('isConnectionError classifies network failures but not logic/overflow errors', () => {
    for (const msg of [
      'fetch failed',
      'request to http://localhost:8080 failed, reason: connect ECONNREFUSED 127.0.0.1:8080',
      'socket hang up',
      'Connection error.',
      'ETIMEDOUT',
      'getaddrinfo ENOTFOUND syndatis.local',
      'No response received from LLM after retries',
      'terminated (other side closed)',
      // undici raises `TypeError: terminated` (bare message) when the TLS
      // socket to the LLM endpoint drops mid-request — the real cause of a
      // 312-post run aborting. The socket detail is only in the stack.
      'terminated',
    ]) {
      expect(StateMachineAgent.isConnectionError(msg)).toBe(true);
    }
    for (const msg of [
      'Max consecutive errors (3) reached in state X. Last error: invalid tool call',
      "Cannot read properties of undefined (reading 'foo')",
      'context_length_exceeded: reduce the length of the messages',
      'Prompt exceeds the available context size (4096 tokens)',
      '',
    ]) {
      expect(StateMachineAgent.isConnectionError(msg)).toBe(false);
    }
  });

  test('a connection error escapes the loop as WorkflowConnectionError on the FIRST failure', async () => {
    const executor = new ConnectionFailingExecutor('fetch failed: ECONNRESET');
    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(buildConfig(), { executor, abortOnError: false });

    await expect(agent.execute()).rejects.toBeInstanceOf(WorkflowConnectionError);
    // Bailed immediately — did NOT hammer the dead socket through the
    // consecutive-error budget (which would be 3 calls + a generic abort).
    expect(executor.calls).toBe(1);
    // Did not advance past the failing state, so a resume re-enters it.
    expect(agent.getCurrentState()).toBe('work');
  });

  test('a non-connection error is NOT treated as a connection pause', async () => {
    // A plain logic error still burns the consecutive-error budget and
    // aborts as a generic error (not WorkflowConnectionError).
    const executor = new ConnectionFailingExecutor('TypeError: bad thing happened');
    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(buildConfig(), { executor, abortOnError: false });

    await expect(agent.execute()).rejects.not.toBeInstanceOf(WorkflowConnectionError);
    expect(executor.calls).toBeGreaterThan(1); // retried before giving up
  });

  test('a bare "terminated" (undici TLS drop) pauses resumably on the FIRST failure', async () => {
    // The exact undici signature that aborted the 312-post scrape: the
    // error message is just "terminated". It must now escape as a
    // WorkflowConnectionError (resumable) on the first failure, not be
    // hammered through the error budget into a hard abort.
    const executor = new ConnectionFailingExecutor('terminated');
    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(buildConfig(), { executor, abortOnError: false });

    await expect(agent.execute()).rejects.toBeInstanceOf(WorkflowConnectionError);
    expect(executor.calls).toBe(1);
    expect(agent.getCurrentState()).toBe('work'); // resume re-enters the failing state
  });
});

/**
 * A transient error a state RECOVERS from must not linger in `_error`.
 * It used to be set `if (!this._error)` and cleared only at init/resume, so
 * after the state re-prompted and succeeded the stale error stayed set,
 * flowed into `__error`, and tripped the NEXT state's errorTransition (a
 * Decision's end_aborted fires on a set `__error`) — killing a run that had
 * already recovered. A successful turn now clears it.
 */
describe('StateMachineAgent — a recovered transient error does not linger', () => {
  test('_error is cleared once the state recovers and advances', async () => {
    const executor = new FlakyThenSucceedExecutor(1, 'next');
    const factory = new StateBasedAgentFactory();
    const agent = factory.createAgent(buildConfig(), { executor, abortOnError: false });

    await agent.execute(); // resolves (does not abort) — the glitch was recovered
    expect(executor.calls).toBe(2); // failed once, then succeeded
    expect(agent.getCurrentState()).toBe('done');
    expect(agent.getError()).toBeNull(); // the sticky error was dropped on recovery
  });
});
