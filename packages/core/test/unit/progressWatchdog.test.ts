/**
 * A turn may run as many tool rounds as it needs: there is no count to hit.
 * What ends one is going on without anything new — repeating calls it has
 * already made with the same results (a cycle the exact-repeat guard's short
 * window cannot see), or failing call after call.
 */
import { describe, expect, it } from 'vitest';

import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor';
import type { Response, Tool, ToolCall } from '../../src/classes/LLMExecutor';
import { InstrumentationEventType, type InstrumentationEvent } from '../../src/lib/instrumentation';

class TurnExecutor extends BaseLLMExecutor {
  readonly notices: Array<{ kind: string; message: string }> = [];

  constructor() {
    super();
    this.setInstrumentation({
      emit: (event: InstrumentationEvent) => {
        if (event.type === InstrumentationEventType.ExecutorNotice) this.notices.push(event.data as { kind: string; message: string });
      },
    });
  }

  async execute(): Promise<Response> { return { content: '' }; }

  /** What the provider loop does once a batch is answered. */
  ended(): Response | null {
    const by = this.consumeTurnEnd();
    return by ? this.turnEndedResponse({ content: '' }, by) : null;
  }

  round(call: ToolCall): Promise<Response> {
    return this.runToolRound({ content: '', tool_calls: [call] }, async () => ({ content: 'done' }));
  }
}

const read: Tool = {
  name: 'fs_read',
  description: '',
  parameters: [],
  // The file's name is the result: a different file is something new, the same one is not.
  executor: async (args) => `contents of ${String(args.path)}`,
};

function executorWith(...tools: Tool[]): TurnExecutor {
  const e = new TurnExecutor();
  for (const tool of tools) e.addTool(tool);
  return e;
}

const call = (path: string): ToolCall => ({ id: path, name: 'fs_read', arguments: { path } });

describe('no-progress watchdog', () => {
  it('lets a long sweep over different files run to the end', async () => {
    const e = executorWith(read);
    for (let i = 0; i < 400; i++) {
      const result = String(await e.executeTool(call(`file-${i}.ts`)));
      expect(result).not.toContain('[loop guard]');
    }
    expect(e.ended()).toBeNull();
  });

  it('warns, then ends a turn that cycles through calls it has already made', async () => {
    // Five different calls in a row: past the exact-repeat guard's window of four.
    const e = executorWith(read);
    const files = ['a', 'b', 'c', 'd', 'e'];
    const results: string[] = [];
    let endedAt = -1;
    for (let i = 0; i < 100 && endedAt < 0; i++) {
      results.push(String(await e.executeTool(call(files[i % files.length]))));
      if (e.ended()) endedAt = i;
    }

    // The first lap is new; each later lap brings every call back once more.
    // A call's sixth return is the first warning, its twelfth the stop.
    expect(endedAt).toBe(12 * 5);
    const warned = results.flatMap((r, i) => (r.includes('[loop guard] You have now made this') ? [i] : []));
    expect(warned).toEqual([30, 31, 32, 33, 34, 45, 46, 47, 48, 49]);
    expect(results[endedAt]).toContain('Ending this turn');
    expect(e.notices.filter((n) => n.kind === 'loop_guard').at(-1)).toEqual({
      kind: 'loop_guard',
      message: 'Ended the turn: `fs_read` returned the same result 13 times with nothing new in between.',
    });
  });

  it('names the reason when it ends the turn, and clears it for the next', async () => {
    const e = executorWith(read);
    const files = ['a', 'b', 'c', 'd', 'e'];
    for (let i = 0; i <= 12 * 5; i++) await e.executeTool(call(files[i % files.length]));
    expect(e.ended()).toMatchObject({ turnEndedBy: 'fs_read', loopGuardStopped: 'fs_read', loopGuardReason: 'no_progress' });
    expect(e.ended()).toBeNull();
  });

  it('leaves alone a planner that goes back over twenty blocks a few times', async () => {
    // Each block comes back only twice, however many calls the passes add up to.
    const e = executorWith(read);
    for (let pass = 0; pass < 3; pass++) {
      for (let block = 0; block < 20; block++) {
        expect(String(await e.executeTool(call(`block-${block}`)))).not.toContain('[loop guard]');
      }
    }
    expect(e.ended()).toBeNull();
  });

  it('starts the count over at anything new', async () => {
    const e = executorWith(read);
    const files = ['a', 'b', 'c', 'd', 'e'];
    for (let i = 0; i < 5 + 50; i++) await e.executeTool(call(files[i % files.length]));
    await e.executeTool(call('something-new'));
    for (let i = 0; i < 50; i++) await e.executeTool(call(files[i % files.length]));
    expect(e.ended()).toBeNull();
  });

  it('does not count a wait or a poll, which are meant to return the same thing', async () => {
    const e = executorWith({ name: 'wait_for_job', description: '', parameters: [], executor: async () => 'still running' });
    for (let i = 0; i < 150; i++) {
      expect(String(await e.executeTool({ name: 'wait_for_job', arguments: {} }))).not.toContain('Ending this turn');
    }
    expect(e.ended()).toBeNull();
  });

  it('forgets what it has seen when the history is compacted', async () => {
    // After a compaction the agent has lost what it read, so reading it again is work.
    class CompactingExecutor extends TurnExecutor {
      constructor() {
        super();
        this.tokenTrackingEnabled = true;
        this.setMaxContextSize(600);
        this.setModel('gpt-4');
      }
      seed(): void {
        const body = 'x'.repeat(600);
        this.messages = Array.from({ length: 20 }, (_, i) => ({
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `[m${i}] ${body}`,
        })) as typeof this.messages;
      }
      protected async summarizeMessages(): Promise<{ role: 'assistant'; content: string }> {
        return { role: 'assistant', content: '[SUMMARY]' };
      }
    }
    const e = new CompactingExecutor();
    e.addTool(read);
    const files = ['a', 'b', 'c', 'd', 'e'];
    for (let i = 0; i < 5 + 50; i++) await e.executeTool(call(files[i % files.length]));
    e.seed();
    await e.condenseContextIfNeeded('carry on');
    for (let i = 0; i < 5 + 50; i++) await e.executeTool(call(files[i % files.length]));
    expect(e.ended()).toBeNull();
  });
});

describe('failure streak', () => {
  const broken: Tool = {
    name: 'deploy',
    description: '',
    parameters: [],
    executor: async (args) => { throw new Error(`no such target ${String(args.target)}`); },
  };
  const working: Tool = { name: 'ping', description: '', parameters: [], executor: async () => 'pong' };

  async function fail(e: TurnExecutor, n: number, from = 0): Promise<void> {
    for (let i = from; i < from + n; i++) {
      await expect(e.executeTool({ name: 'deploy', arguments: { target: `t${i}` } })).rejects.toThrow('no such target');
    }
  }

  it('ends the turn once every call in a long run has failed, whatever its arguments', async () => {
    const e = executorWith(broken);
    await fail(e, 24);
    expect(e.ended()).toBeNull();
    await fail(e, 1, 24);
    expect(e.ended()).toMatchObject({ turnEndedBy: 'deploy', loopGuardStopped: 'deploy', loopGuardReason: 'failures' });
    expect(e.notices).toContainEqual({ kind: 'loop_guard', message: 'Ended the turn: the last 25 tool calls all failed or were refused.' });
  });

  it('starts the count over when a call gets through', async () => {
    const e = executorWith(broken, working);
    await fail(e, 24);
    await e.executeTool({ name: 'ping', arguments: {} });
    await fail(e, 24, 24);
    expect(e.ended()).toBeNull();
  });

  it('does not count a call that failed because the user stopped it', async () => {
    const e = executorWith(broken);
    e.addTool({
      name: 'stoppable',
      description: '',
      parameters: [],
      executor: async () => { e.interrupt('stopped'); throw new Error('aborted'); },
    });
    await fail(e, 24);
    await expect(e.executeTool({ name: 'stoppable', arguments: {} })).rejects.toThrow('aborted');
    expect(e.ended()).toBeNull();
  });
});

describe('long turns', () => {
  it('says so every hundred tool rounds, and does not stop', async () => {
    const e = executorWith(read);
    for (let i = 0; i < 250; i++) {
      const response = await e.round(call(`file-${i}.ts`));
      expect(response.turnEndedBy).toBeUndefined();
    }
    expect(e.notices.filter((n) => n.kind === 'long_turn').map((n) => n.message)).toEqual([
      'This turn has run 100 tool rounds so far.',
      'This turn has run 200 tool rounds so far.',
    ]);
  });
});
