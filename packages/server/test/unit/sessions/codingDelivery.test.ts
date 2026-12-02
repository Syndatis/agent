/**
 * A message to a busy Claude Code or Codex chat goes to the CLI's own
 * mechanism: on the live run's input with a priority (`next` steers, `later`
 * queues), tracked until the runner reports it delivered. What Claude Code
 * holds cannot be taken back; a stop hands the rest back.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { CodingSessionParams, SessionEvent } from '@syndatis-agent/session-view';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import type { CodingInputItem, CodingRunner } from '../../../src/services/coding/runner.js';
import { CodingSession } from '../../../src/sessions/CodingSession.js';

let dir: string;
let store: ChatHistoryStore;
const sessions: CodingSession[] = [];
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'coding-delivery-'));
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
});
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.shutdown()));
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function make(provider: CodingSessionParams['provider'], runner: CodingRunner) {
  const session = new CodingSession(`cd-${provider}-${sessions.length}`, { provider, projectDirectory: dir, projectId: 'general', taskId: 'general:default', access: 'workspace-write' }, store, undefined, runner);
  sessions.push(session);
  const events: SessionEvent[] = [];
  session.sseInstrumentation.setOnEventCallback((event) => { events.push(event as SessionEvent); });
  return { session, events };
}

/** A runner that reads its input until it closes, reporting each priority message as the CLI would. */
function cliRunner(seen: CodingInputItem[], onItem?: (item: CodingInputItem, emit: (e: SessionEvent) => void) => void): CodingRunner {
  return async (run, emit, _permission, signal) => {
    for await (const item of run.input!.items()) {
      seen.push(item);
      onItem?.(item, emit);
      if (signal.aborted) break;
    }
  };
}

describe('a message to a busy CLI chat', () => {
  it('Claude Code: steered with priority next, queued with priority later, recorded when the run says delivered', async () => {
    const seen: CodingInputItem[] = [];
    const { session, events } = await make('claude-code', cliRunner(seen, (item, emit) => {
      if (item.priority === 'next') emit({ type: 'coding_delivered', data: { ids: [item.id], mode: 'steer' } });
    }));
    const running = session.sendMessage('Port the lexer');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await session.sendMessage('use the new token table', undefined, { delivery: 'steer' });
    await session.sendMessage('then run the tests', undefined, { delivery: 'queue' });
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    expect(seen.slice(1).map((i) => [i.priority, i.text.split('\n')[0]])).toEqual([['next', 'use the new token table'], ['later', 'then run the tests']]);
    // The steer went as written; the queued one was prepared like any message.
    expect(seen[1].text).toBe('use the new token table');
    const steered = events.filter((e) => e.type === 'message_user').at(-1)!.data as Record<string, unknown>;
    expect(steered).toMatchObject({ content: 'use the new token table', delivery: 'steer' });
    // Claude Code holds the queued one now: it cannot be taken back.
    const queued = session.queuedMessages();
    expect(queued).toEqual([expect.objectContaining({ content: 'then run the tests', mode: 'queue', cancellable: false })]);
    expect(session.cancelQueued(queued[0].id)).toBe(false);
    session.interrupt();
    await running;
    expect(events.filter((e) => e.type === 'message_unqueued').map((e) => (e.data as Record<string, unknown>).reason)).toEqual(['stopped']);
  });

  it.each([['antigravity', 1], ['mistral-agents', 1], ['claude-code', 2], ['codex', 2]] as const)(
    '%s: after a run that failed, the queued message starts another run only for Claude Code and Codex (%i run(s))',
    async (provider, runs) => {
      let started = 0;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const runner: CodingRunner = async (run) => {
        started += 1;
        // The first run takes the queued message into its input, then the agent refuses (quota, sign-in).
        if (started === 1) { await gate; throw new Error('Quota exhausted'); }
        for await (const item of run.input!.items()) void item;
      };
      const { session, events } = await make(provider, runner);
      const first = session.sendMessage('first');
      await vi.waitFor(() => expect(started).toBe(1));
      await session.sendMessage('second', undefined, { delivery: 'queue' });
      release();
      await first;
      await vi.waitFor(() => expect(started).toBe(runs));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(started).toBe(runs);
      const reasons = events.filter((e) => e.type === 'message_unqueued').map((e) => (e.data as Record<string, unknown>).reason);
      if (runs === 1) {
        expect(reasons).toEqual(['failed']);
        expect(session.queuedMessages()).toEqual([]);
      } else {
        session.interrupt();
      }
    },
  );

  it("messages sent while the run is still starting reach the CLI after the run's own prompt", async () => {
    const seen: CodingInputItem[] = [];
    const { session } = await make('claude-code', cliRunner(seen));
    let releasePrep: (() => void) | undefined;
    const prepare = (session as any).prepareOne.bind(session);
    vi.spyOn(session as any, 'prepareOne').mockImplementationOnce(async (content: unknown) => {
      await new Promise<void>((resolve) => { releasePrep = resolve; });
      return prepare(content);
    });
    const running = session.sendMessage('fix X');
    await vi.waitFor(() => expect(releasePrep).toBeDefined());
    expect(session.status).toBe('running');
    const steer = session.sendMessage('and also Y', undefined, { delivery: 'steer' });
    const queued = session.sendMessage('then Z', undefined, { delivery: 'queue' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    releasePrep!();
    await Promise.all([steer, queued]);
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    expect(seen.map((item) => item.text.split('\n')[0])).toEqual(['fix X', 'and also Y', 'then Z']);
    session.interrupt();
    await running;
  });

  it('Codex: a queued message can be taken back while the runner holds it', async () => {
    const seen: CodingInputItem[] = [];
    const { session } = await make('codex', cliRunner(seen));
    const running = session.sendMessage('Port the lexer');
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    await session.sendMessage('later thing', undefined, { delivery: 'queue' });
    const [item] = session.queuedMessages();
    expect(item.cancellable).toBeUndefined();
    expect(session.cancelQueued(item.id)).toBe(true);
    expect(session.queuedMessages()).toEqual([]);
    session.interrupt();
    await running;
  });

  it('a message sent after Stop, while the run unwinds, goes out once it has', async () => {
    const prompts: string[] = [];
    let release!: () => void;
    const { session } = await make('codex', async (run, _emit, _permission, signal) => {
      prompts.push(run.prompt);
      if (prompts.length === 1) await new Promise<void>((resolve) => { release = resolve; signal.addEventListener('abort', () => setTimeout(resolve, 50)); });
    });
    const first = session.sendMessage('Long job');
    await vi.waitFor(() => expect(release).toBeDefined());
    session.interrupt();
    // Still unwinding: the client sends it as a queued message.
    await session.sendMessage('Do this instead', undefined, { delivery: 'queue' });
    await first;
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(prompts[1]).toContain('Do this instead');
  });

  it("a reflection's message to a Claude Code run between turns keeps its origin and its note", async () => {
    const seen: CodingInputItem[] = [];
    const { session, events } = await make('claude-code', async (run, emit) => {
      for await (const item of run.input!.items()) {
        seen.push(item);
        // The first turn ends with background work left: the run waits, idle.
        if (seen.length === 1) emit({ type: 'coding_turn_end', data: { background: ['a background shell'] } });
        else run.input!.close();
      }
    });
    const running = session.sendMessage('Start the build');
    await vi.waitFor(() => expect(session.status).toBe('completed'));
    await session.sendMessage('check the failing test first', undefined, { delivery: 'queue', from: 'reflection' });
    await vi.waitFor(() => expect(seen).toHaveLength(2));
    expect(seen[1].text).toContain('[A note from a reflection chat the user opened on this conversation]');
    expect(events.filter((e) => e.type === 'message_user').at(-1)!.data).toMatchObject({ content: 'check the failing test first', from: 'reflection' });
    await running;
  });

  it('a message left waiting when the run ends starts the next run', async () => {
    const prompts: string[] = [];
    let release!: () => void;
    const { session, events } = await make('codex', async (run, emit) => {
      prompts.push(run.prompt);
      if (prompts.length === 1) {
        await new Promise<void>((resolve) => { release = resolve; });
        // The run ended with the message still held: the runner hands it back.
        emit({ type: 'coding_undelivered', data: { ids: session.queuedMessages().map((q) => q.id), error: 'the run ended' } });
      }
    });
    const first = session.sendMessage('First');
    await vi.waitFor(() => expect(release).toBeDefined());
    await session.sendMessage('Second', undefined, { delivery: 'queue' });
    release();
    await first;
    await vi.waitFor(() => expect(prompts).toHaveLength(2));
    expect(prompts[1]).toContain('Second');
    expect(events.filter((e) => e.type === 'message_user').at(-1)!.data).toMatchObject({ content: 'Second', delivery: 'queue' });
  });
});
