/**
 * A message sent to a busy native chat: queued until the chat comes to rest
 * (then it starts a turn of its own), or steered into the running turn (the
 * executor appends it to the next tool result). A steer the turn ended before
 * carrying is queued; stopping the chat hands the queue back unsent.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SteeredMessage } from '@syndatis-agent/core/classes/LLMExecutor';
import { FileService } from '@syndatis-agent/core/services';

import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { ChatSession } from '../../../src/sessions/ChatSession.js';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'chat-delivery-'));
  vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(dir);
});
afterAll(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

/** An executor whose turns wait until released, and which keeps steers as BaseLLMExecutor does. */
function steerableExecutor() {
  const prompts: string[] = [];
  let steers: SteeredMessage[] = [];
  const releases: Array<() => void> = [];
  const tools = new Map<string, { name: string }>();
  const executor: any = {
    prompts,
    executeStreaming: vi.fn(async (prompt: string) => {
      prompts.push(prompt);
      await new Promise<void>((resolve) => releases.push(resolve));
      return { content: `answer ${prompts.length}` };
    }),
    /** A tool result goes out now: it carries whatever was steered. */
    toolResult(name = 'fs_read') {
      const taken = steers;
      steers = [];
      if (taken.length) executor.onSteerDelivered?.(taken.map((s) => s.id), name);
    },
    release: () => releases.shift()?.(),
    steer: (message: SteeredMessage) => { steers.push(message); },
    takePendingSteers: () => { const taken = steers; steers = []; return taken; },
    setSystemPrompt: vi.fn(), interrupt: vi.fn(), clearInterrupt: vi.fn(), setInstrumentation: vi.fn(),
    getMessages: vi.fn(() => []),
    getTool: (name: string) => tools.get(name),
    addTool: (tool: { name: string }) => { tools.set(tool.name, tool); },
    removeTool: (name: string) => tools.delete(name),
  };
  return executor;
}

function watch(session: ChatSession) {
  const events: Array<{ type: string; data: any }> = [];
  session.sseInstrumentation.setOnEventCallback((event) => { events.push(event as { type: string; data: any }); });
  return events;
}

describe('a message sent to a busy chat', () => {
  it('is refused without a delivery mode, as before', async () => {
    const executor = steerableExecutor();
    const session = new ChatSession('busy', executor, new SSEStreamInstrumentation());
    const first = session.sendMessage('first');
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(1));
    await expect(session.sendMessage('second')).rejects.toThrow(/already processing/);
    expect(session.messageRefusal()).toBeTruthy();
    expect(session.messageRefusal('queue')).toBeNull();
    executor.release();
    await first;
  });

  it('queued: waits, then starts its own turn once the chat comes to rest', async () => {
    const executor = steerableExecutor();
    const session = new ChatSession('queue', executor, new SSEStreamInstrumentation());
    const events = watch(session);
    const first = session.sendMessage('first');
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(1));
    await session.sendMessage('then do the docs', undefined, { delivery: 'queue' });
    const queued = events.find((e) => e.type === 'message_queued')!.data;
    expect(queued).toMatchObject({ content: 'then do the docs', mode: 'queue' });
    expect(session.queuedMessages()).toHaveLength(1);
    expect(session.replayState()).toMatchObject({ status: 'running', queued: [{ id: queued.id }] });
    expect(session.isQuiescent()).toBe(false);
    executor.release();
    await first;
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(2));
    expect(executor.prompts[1]).toContain('then do the docs');
    const delivered = events.filter((e) => e.type === 'message_user').at(-1)!.data;
    expect(delivered).toMatchObject({ content: 'then do the docs', queueId: queued.id, delivery: 'queue' });
    expect(session.queuedMessages()).toEqual([]);
    executor.release();
    await vi.waitFor(() => expect(session.status).toBe('idle'));
  });

  it('steered: goes out with the next tool result and enters the transcript there', async () => {
    const executor = steerableExecutor();
    const session = new ChatSession('steer', executor, new SSEStreamInstrumentation());
    const events = watch(session);
    const first = session.sendMessage('first');
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(1));
    await session.sendMessage('use staging, not prod', undefined, { delivery: 'steer' });
    const id = events.find((e) => e.type === 'message_queued')!.data.id;
    executor.toolResult('fs_read');
    expect(events.filter((e) => e.type === 'message_user').at(-1)!.data).toMatchObject({ content: 'use staging, not prod', queueId: id, delivery: 'steer' });
    expect(session.queuedMessages()).toEqual([]);
    executor.release();
    await first;
    // Nothing left to send: no second turn.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(executor.prompts).toHaveLength(1);
  });

  it('a steer the turn ended before carrying becomes the next turn', async () => {
    const executor = steerableExecutor();
    const session = new ChatSession('late-steer', executor, new SSEStreamInstrumentation());
    const events = watch(session);
    const first = session.sendMessage('first');
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(1));
    await session.sendMessage('one more thing', undefined, { delivery: 'steer' });
    executor.release();
    await first;
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(2));
    const announced = events.filter((e) => e.type === 'message_queued').map((e) => e.data.mode);
    expect(announced).toEqual(['steer', 'queue']);
    expect(events.filter((e) => e.type === 'message_user').at(-1)!.data).toMatchObject({ content: 'one more thing', delivery: 'queue' });
    executor.release();
  });

  it('a message with files is queued even when steered: a tool result cannot carry them', async () => {
    const executor = steerableExecutor();
    const session = new ChatSession('files', executor, new SSEStreamInstrumentation());
    const events = watch(session);
    const first = session.sendMessage('first');
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(1));
    await session.sendMessage('see this', [{ data: 'aGk=', mimeType: 'image/png', name: 'a.png' }], { delivery: 'steer' });
    expect(events.find((e) => e.type === 'message_queued')!.data).toMatchObject({ mode: 'queue', attachments: 1 });
    executor.release();
    await first;
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(2));
    executor.release();
  });

  it('can be taken back while it waits', async () => {
    const executor = steerableExecutor();
    const session = new ChatSession('cancel', executor, new SSEStreamInstrumentation());
    const events = watch(session);
    const first = session.sendMessage('first');
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(1));
    await session.sendMessage('never mind', undefined, { delivery: 'steer' });
    const id = events.find((e) => e.type === 'message_queued')!.data.id;
    expect(session.cancelQueued(id)).toBe(true);
    expect(events.at(-1)).toMatchObject({ type: 'message_unqueued', data: { id, reason: 'cancelled' } });
    executor.toolResult();
    expect(events.filter((e) => e.type === 'message_user')).toHaveLength(1);
    executor.release();
    await first;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(executor.prompts).toHaveLength(1);
  });

  it('stopping the chat hands the queue back unsent', async () => {
    const executor = steerableExecutor();
    executor.interrupt = vi.fn(() => executor.release());
    const session = new ChatSession('stop', executor, new SSEStreamInstrumentation());
    const events = watch(session);
    const first = session.sendMessage('first');
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(1));
    await session.sendMessage('queued one', undefined, { delivery: 'queue' });
    await session.sendMessage('steered one', undefined, { delivery: 'steer' });
    session.interrupt('User interrupt');
    await first.catch(() => {});
    expect(events.filter((e) => e.type === 'message_unqueued').map((e) => [e.data.content, e.data.reason]))
      .toEqual([['queued one', 'stopped'], ['steered one', 'stopped']]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(executor.prompts).toHaveLength(1);
    expect(session.queuedMessages()).toEqual([]);
  });

  it("an idle chat takes a reflection's message as a turn, marked as coming from it", async () => {
    const executor = steerableExecutor();
    const session = new ChatSession('from-reflection', executor, new SSEStreamInstrumentation());
    const events = watch(session);
    const turn = session.sendMessage('check the failing test first', undefined, { delivery: 'queue', from: 'reflection' });
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(1));
    expect(executor.prompts[0]).toContain('[A note from a reflection chat the user opened on this conversation]');
    expect(events.find((e) => e.type === 'message_user')!.data).toMatchObject({ content: 'check the failing test first', from: 'reflection' });
    executor.release();
    await turn;
  });
});

describe('a message from another session', () => {
  it('carries from, fromSessionId and hops through the queue into the delivered record', async () => {
    const executor = steerableExecutor();
    const session = new ChatSession('session-origin', executor, new SSEStreamInstrumentation());
    const events = watch(session);
    const first = session.sendMessage('first');
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(1));
    await session.sendMessage('the parser fix is in tools/parser.c:88', undefined, {
      delivery: 'queue', from: 'session', fromSessionId: 'sess-a', hops: 1,
    });
    expect(events.find((e) => e.type === 'message_queued')?.data).toMatchObject({
      content: 'the parser fix is in tools/parser.c:88', from: 'session', fromSessionId: 'sess-a', hops: 1,
    });
    executor.release();
    await first;
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(2));
    // The model is told who wrote it and how to answer; the transcript keeps the text as sent.
    expect(executor.prompts[1]).toContain('sess-a');
    expect(executor.prompts[1]).toContain('session_send_message');
    expect(executor.prompts[1]).toContain('the parser fix is in tools/parser.c:88');
    const delivered = events.filter((e) => e.type === 'message_user').at(-1)?.data;
    expect(delivered).toMatchObject({ from: 'session', fromSessionId: 'sess-a', hops: 1, delivery: 'queue' });
    executor.release();
  });

  it('steers with the sender named, and says so in the tool result', async () => {
    const executor = steerableExecutor();
    const session = new ChatSession('session-steer', executor, new SSEStreamInstrumentation());
    const events = watch(session);
    const first = session.sendMessage('first');
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(1));
    await session.sendMessage('check the parser table', undefined, {
      delivery: 'steer', from: 'session', fromSessionId: 'sess-b', hops: 2,
    });
    executor.toolResult('fs_read');
    const delivered = events.filter((e) => e.type === 'message_user').map((e) => e.data)
      .find((data) => data.content === 'check the parser table');
    expect(delivered).toMatchObject({ from: 'session', fromSessionId: 'sess-b', delivery: 'steer' });
    executor.release();
    await first;
  });

  it('reads a client-claimed session origin as no origin at all', async () => {
    const executor = steerableExecutor();
    const session = new ChatSession('session-spoof', executor, new SSEStreamInstrumentation());
    const events = watch(session);
    const first = session.sendMessage('first');
    await vi.waitFor(() => expect(executor.prompts).toHaveLength(1));
    // No hops: not a delivery the server itself would ever make.
    await session.sendMessage('typed by hand', undefined, { delivery: 'queue', from: 'session', fromSessionId: 'sess-x' });
    const queued = events.find((e) => e.type === 'message_queued')?.data;
    expect(queued).not.toHaveProperty('from');
    expect(queued).not.toHaveProperty('fromSessionId');
    executor.release();
    await first;
    executor.release();
  });
});
