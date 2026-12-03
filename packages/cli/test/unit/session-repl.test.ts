import type { SessionEvent } from '@syndatis-agent/session-view';
import { initialState } from '@syndatis-agent/session-view';
import chalk from 'chalk';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { showSession } from '../../src/commands/session';
import {
  SessionRepl,
  parseChoices,
  reconcileStatus,
  type ReadResult,
  type ReplClient,
  type ReplIO,
} from '../../src/lib/session-repl';

beforeAll(() => {
  chalk.level = 0;
});

/** A session stream the test feeds; it ends when the REPL aborts it. */
class FakeStream {
  private queue: SessionEvent[] = [];
  private wake: (() => void) | undefined;

  push(...events: SessionEvent[]): void {
    this.queue.push(...events);
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  async *stream(signal?: AbortSignal): AsyncGenerator<SessionEvent, void, void> {
    while (!signal?.aborted) {
      const next = this.queue.shift();
      if (next) {
        yield next;
        continue;
      }
      await new Promise<void>((resolve) => {
        this.wake = resolve;
        signal?.addEventListener('abort', () => resolve(), { once: true });
      });
    }
  }
}

type Step = string | ((options: { signal?: AbortSignal; initial?: string; prompt: string }) => Promise<ReadResult>);

/** A terminal that answers prompts from a script, then reports end of input. */
class ScriptIO implements ReplIO {
  output = '';
  prompts: string[] = [];
  interrupt: (() => void) | undefined;

  constructor(private readonly steps: Step[]) {}

  write(text: string): void {
    this.output += text;
  }

  async read(prompt: string, options: { signal?: AbortSignal; initial?: string } = {}): Promise<ReadResult> {
    this.prompts.push(prompt);
    const step = this.steps.shift();
    if (step === undefined) return { kind: 'eof' };
    if (typeof step === 'string') return { kind: 'line', text: step };
    return step({ ...options, prompt });
  }

  setInterruptHandler(handler: (() => void) | undefined): void {
    this.interrupt = handler;
  }

  close(): void {}
}

const ev = (type: string, data: unknown = {}, seq?: number): SessionEvent => ({ type, data, ...(seq ? { seq } : {}) });

function turn(text: string): SessionEvent[] {
  return [
    ev('message_user', { content: text, timestamp: new Date().toISOString() }),
    ev('token', { token: 'Hello ' }),
    ev('token', { token: 'there.' }),
    ev('message_assistant', { content: 'Hello there.' }),
    ev('done', { status: 'idle' }),
  ];
}

function fakeClient(stream: FakeStream, overrides: Partial<Record<keyof ReplClient, unknown>> = {}): ReplClient & Record<string, ReturnType<typeof vi.fn>> {
  const client = {
    streamSession: vi.fn((_id: string, signal?: AbortSignal) => stream.stream(signal)),
    getSession: vi.fn(async () => ({ id: 's1', type: 'chat', status: 'idle', createdAt: '', updatedAt: '', title: 'Test chat', metadata: { connectionId: 'local' } })),
    sendMessage: vi.fn(async (_id: string, content: string) => {
      stream.push(...turn(content));
    }),
    interrupt: vi.fn(async () => undefined),
    provideInput: vi.fn(async () => undefined),
    setGoal: vi.fn(async () => ({ text: 'g', state: 'paused', setAt: '', updatedAt: '', reminders: 0, idleReminders: 0, failedTurns: 0 })),
    compactSession: vi.fn(async () => ({ ok: true, message: 'Compacted 40k → 12k tokens.' })),
    getTodoSnapshot: vi.fn(async () => ({ list: 'session:s1', scope: 'session', ownerId: 's1', rev: 1, counts: { total: 0, open: 0, finished: 0, blocked: 0 }, elements: [], derived: {} })),
    ...overrides,
  };
  return client as unknown as ReplClient & Record<string, ReturnType<typeof vi.fn>>;
}

describe('SessionRepl', () => {
  it('sends the first message, prints the turn, and leaves on end of input', async () => {
    const stream = new FakeStream();
    stream.push(ev('replay_complete', { replayed: 0, status: 'idle' }));
    const client = fakeClient(stream);
    const io = new ScriptIO([]);
    const repl = new SessionRepl({ client, sessionId: 's1', io, initialMessage: 'hi' });

    const state = await repl.run();

    expect(client.sendMessage).toHaveBeenCalledWith('s1', 'hi', []);
    expect(io.output).toContain('you hi');
    expect(io.output).toContain('Hello there.');
    expect(io.output).toContain('Left the session; it stays on the server');
    expect(state.status).toBe('idle');
    // The prompt was offered once, after the turn settled.
    expect(io.prompts).toHaveLength(1);
  });

  it('runs slash commands without sending them as messages', async () => {
    const stream = new FakeStream();
    stream.push(ev('replay_complete', { status: 'idle' }));
    const client = fakeClient(stream, {
      getSession: vi.fn(async () => ({
        id: 's1', type: 'chat', status: 'idle', createdAt: '', updatedAt: '', title: 'Test chat',
        metadata: { connectionId: 'local', goal: { text: 'g', state: 'on', setAt: '', updatedAt: '', reminders: 0, idleReminders: 0, failedTurns: 0 } },
      })),
    });
    const io = new ScriptIO(['/goal pause', '/compact', '/todo', '/nonsense', '/quit']);
    await new SessionRepl({ client, sessionId: 's1', io }).run();

    expect(client.setGoal).toHaveBeenCalledWith('s1', { state: 'paused' });
    expect(client.compactSession).toHaveBeenCalledWith('s1');
    expect(io.output).toContain('Compacted 40k → 12k tokens.');
    expect(io.output).toContain("TODO · this session's list · 0 open of 0");
    expect(io.output).toContain('Unknown command /nonsense');
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it('withdraws the prompt when the session starts a turn on its own, and offers the typed text again', async () => {
    const stream = new FakeStream();
    stream.push(ev('replay_complete', { status: 'idle' }));
    const client = fakeClient(stream);
    let offered: string | undefined;
    const io = new ScriptIO([
      ({ signal }) =>
        new Promise<ReadResult>((resolve) => {
          signal?.addEventListener('abort', () => resolve({ kind: 'aborted', partial: 'half typed' }), { once: true });
          // A goal reminder: the chat speaks without being asked.
          stream.push(...turn('Reminder: the goal is still open.'));
        }),
      async ({ initial }) => {
        offered = initial;
        return { kind: 'line', text: '/quit' };
      },
    ]);
    await new SessionRepl({ client, sessionId: 's1', io }).run();

    expect(io.output).toContain('Reminder: the goal is still open.');
    expect(io.output).toContain('Hello there.');
    expect(offered).toBe('half typed');
  });

  it('interrupts on the first Ctrl-C and stops waiting on the second', async () => {
    const stream = new FakeStream();
    stream.push(ev('replay_complete', { status: 'idle' }));
    const io = new ScriptIO(['/quit']);
    const client = fakeClient(stream, {
      // A turn that never ends by itself.
      sendMessage: vi.fn(async () => {
        stream.push(ev('message_user', { content: 'long job' }), ev('token', { token: 'working' }));
        setTimeout(() => {
          io.interrupt?.();
          setTimeout(() => io.interrupt?.(), 5);
        }, 5);
      }),
    });
    await new SessionRepl({ client, sessionId: 's1', io, initialMessage: 'long job' }).run();

    expect(client.interrupt).toHaveBeenCalledWith('s1', 'Interrupted from the CLI');
    expect(io.output).toContain('interrupting…');
    expect(io.output).toContain('Stopped waiting; the turn goes on on the server.');
  });

  it("answers a workflow's question by number", async () => {
    const stream = new FakeStream();
    stream.push(
      ev('human_input_required', {
        prompt: 'Ship it?',
        executionId: 'exec_1',
        options: [
          { name: 'approve', label: 'Approve' },
          { name: 'revise', label: 'Revise', requiredParams: [{ name: 'feedback', label: 'Feedback', required: true }] },
        ],
      }),
      ev('replay_complete', { status: 'waiting-input' }),
    );
    const client = fakeClient(stream, {
      getSession: vi.fn(async () => ({ id: 's1', type: 'workflow', status: 'waiting-input', metadata: {} })),
      provideInput: vi.fn(async () => {
        stream.push(ev('human_input_received', {}), ev('workflow_completed', { result: { content: 'shipped' } }));
      }),
    });
    const io = new ScriptIO(['9', '2', 'tighten the tests']);
    await new SessionRepl({ client, sessionId: 's1', io }).run();

    expect(io.output).toContain('? Ship it?');
    expect(io.output).toContain('2) Revise');
    expect(io.output).toContain('Not one of the choices.');
    expect(client.provideInput).toHaveBeenCalledWith('s1', 'revise', { feedback: 'tighten the tests' });
  });

  it('answers a question that takes several options with the ticked ones, in the order listed', async () => {
    const stream = new FakeStream();
    stream.push(
      ev('human_input_required', {
        prompt: 'Which checks?',
        executionId: 'exec_2',
        multiple: true,
        options: [{ name: 'o0', label: 'lint' }, { name: 'o1', label: 'types' }, { name: 'o2', label: 'tests' }],
      }),
      ev('replay_complete', { status: 'waiting-input' }),
    );
    const client = fakeClient(stream, {
      getSession: vi.fn(async () => ({ id: 's1', type: 'chat', status: 'waiting-input', metadata: {} })),
      provideInput: vi.fn(async () => {
        stream.push(ev('human_input_received', {}), ev('workflow_completed', { result: { content: 'done' } }));
      }),
    });
    const io = new ScriptIO(['', '7', '1,9', 'tests, lint']);
    await new SessionRepl({ client, sessionId: 's1', io }).run();

    expect(io.output).toContain('? Which checks?');
    expect(io.prompts).toContain('choose any of 1-3, separated by commas: ');
    expect(io.output.match(/Not one of the choices\./g)).toHaveLength(3);
    expect(client.provideInput).toHaveBeenCalledWith('s1', ['o0', 'o2']);
  });

  it('queues files with /attach and sends them with the next message', async () => {
    const stream = new FakeStream();
    stream.push(ev('replay_complete', { status: 'idle' }));
    const client = fakeClient(stream);
    const io = new ScriptIO(['/attach missing.png', '/attach', 'look at this']);
    await new SessionRepl({ client, sessionId: 's1', io }).run();

    expect(io.output).toContain('/attach: missing.png: no such file.');
    expect(io.output).toContain('No files attached.');
    expect(client.sendMessage).toHaveBeenCalledWith('s1', 'look at this', []);
  });
});

describe('parseChoices', () => {
  const options = [{ name: 'o0', label: 'lint' }, { name: 'o1', label: 'type check' }, { name: 'o2', label: 'tests' }];
  it.each([
    ['1', ['o0']],
    ['3,1', ['o0', 'o2']],
    ['1 3', ['o0', 'o2']],
    ['2, 2, 2', ['o1']],
    ['type check, tests', ['o1', 'o2']],
    ['o2', ['o2']],
  ])('reads %j as %j', (raw, expected) => {
    expect(parseChoices(raw, options)).toEqual(expected);
  });
  it.each(['', '  ', ',', '0', '4', '1,x', 'lint tests'])('refuses %j', (raw) => {
    expect(parseChoices(raw, options)).toBeUndefined();
  });
});

describe('opening a session that is not there', () => {
  it('fails with the stream error instead of opening a prompt', async () => {
    const client = fakeClient(new FakeStream(), {
      streamSession: vi.fn(async function* () {
        throw new Error('stream failed: HTTP 404');
      }),
    });
    const io = new ScriptIO(['/quit']);
    await expect(new SessionRepl({ client, sessionId: 'nope', io }).run()).rejects.toThrow('HTTP 404');
    expect(io.prompts).toHaveLength(0);
  });
});

describe('the replay status', () => {
  it("lets a snapshot at rest win over a replay that says running (a finished workflow's)", () => {
    const state = initialState();
    state.status = 'running';
    expect(reconcileStatus(state, { status: 'completed' }).status).toBe('completed');
    const waiting = initialState();
    waiting.status = 'running';
    waiting.awaitingInput = { prompt: 'p', options: [], executionId: 'e' };
    expect(reconcileStatus(waiting, { status: 'completed' }).status).toBe('running');
  });

  it('prints a session once its history is in, and leaves', async () => {
    const stream = new FakeStream();
    stream.push(
      ev('message_user', { content: 'go', timestamp: '2026-11-16T10:00:00.000Z' }, 1),
      ev('tool_call', { id: 't1', name: 'shell_exec', arguments: { command: 'ls -la' } }, 2),
      ev('tool_result', { id: 't1', name: 'shell_exec', result: 'ok' }, 3),
      ev('workflow_completed', { result: { content: 'the output' } }, 4),
      ev('replay_complete', { status: 'running' }),
    );
    let text = '';
    const state = await showSession(
      { streamSession: (_id, signal) => stream.stream(signal), getSession: async () => ({ id: 's1', type: 'workflow', status: 'completed', createdAt: '', updatedAt: '' }) },
      's1',
      {},
      (chunk) => {
        text += chunk;
      },
    );
    expect(state.status).toBe('completed');
    // Printed once the history was in: the finished call has no pending line.
    expect(text).not.toContain('⋯');
    expect(text).toContain('✓');
    expect(text).toContain('status: completed');
    expect(text).toContain('output\nthe output');
  });
});
