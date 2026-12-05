/**
 * The service behind session_send_message: who the sender is, how the message
 * reaches the receiver, and the four rules that hold on the way — the project
 * restriction, the hop limit, the duplicate guard and the receiver's own
 * refusal.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SteeredMessage } from '@syndatis-agent/core/classes/LLMExecutor';
import { runWithSessionContext } from '@syndatis-agent/core/lib/session-context';
import { FileService, getSessionMessagingProvider } from '@syndatis-agent/core/services';

import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { ChatSession } from '../../../src/sessions/ChatSession.js';
import {
  clearSessionMessageLedger,
  createSessionMessagingService,
  registerSessionMessaging,
  resetSessionMessageHops,
  SESSION_MESSAGE_MAX_HOPS,
  type MessagingSession,
  type SessionMessagingDeps,
} from '../../../src/services/SessionMessagingService.js';

interface FakeSession extends MessagingSession {
  sent: Array<{ content: string; options?: Record<string, unknown> }>;
  queued: Array<{ content: string; from?: string; fromSessionId?: string }>;
}

function fakeSession(id: string, projectId?: string, over: Partial<MessagingSession> = {}): FakeSession {
  const sent: FakeSession['sent'] = [];
  const queued: FakeSession['queued'] = [];
  return {
    id,
    status: 'idle',
    getHead: () => ({ metadata: projectId ? { projectId } : {} }),
    queuedMessages: () => queued,
    messageRefusal: () => null,
    sendMessage: async (content, _attachments, options) => { sent.push({ content, options }); },
    sent, queued,
    ...over,
  } as FakeSession;
}

function service(sessions: MessagingSession[], over: Partial<SessionMessagingDeps> = {}) {
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const resume = vi.fn(async (id: string) => byId.get(id) ?? null);
  const clearPause = vi.fn(async () => {});
  const restriction = new Map<string, boolean>();
  const send = createSessionMessagingService({
    getSession: (id) => byId.get(id) ?? null,
    getOrResumeSession: resume,
    dashboard: { clearPause },
    project: (id) => (restriction.has(id) ? { id, name: id === 'client' ? 'Client' : id, restricted: restriction.get(id) } : { id, name: id }),
    log: () => {},
    ...over,
  });
  return { send, resume, clearPause, restrict: (id: string, on = true) => restriction.set(id, on) };
}

const as = <T>(sessionId: string, work: () => Promise<T>): Promise<T> =>
  runWithSessionContext({ sessionId, kind: 'chat' }, work);

beforeEach(() => clearSessionMessageLedger());
afterEach(() => clearSessionMessageLedger());

describe('delivering to another session', () => {
  it('delivers from a native chat in project A to a chat in project B with from=session and the sender id', async () => {
    const sender = fakeSession('sess-a', 'alpha');
    const receiver = fakeSession('sess-b', 'beta');
    const { send } = service([sender, receiver]);
    const result = await as('sess-a', () => send.send({ toSessionId: 'sess-b', content: 'the parser fix is in tools/parser.c:88', mode: 'steer' }));
    expect(result).toEqual({ ok: true, toSessionId: 'sess-b', hops: 1 });
    expect(receiver.sent).toHaveLength(1);
    expect(receiver.sent[0]).toMatchObject({
      content: 'the parser fix is in tools/parser.c:88',
      options: { delivery: 'steer', from: 'session', fromSessionId: 'sess-a', hops: 1 },
    });
  });

  it('reaches a real chat and shows there as a message from that session', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-messaging-'));
    vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(dir);
    const prompts: string[] = [];
    const events: Array<{ type: string; data: any }> = [];
    const executor: any = {
      executeStreaming: vi.fn(async (prompt: string) => { prompts.push(prompt); return { content: 'noted' }; }),
      steer: (_message: SteeredMessage) => {},
      takePendingSteers: () => [],
      setSystemPrompt: vi.fn(), interrupt: vi.fn(), clearInterrupt: vi.fn(), setInstrumentation: vi.fn(),
      getMessages: vi.fn(() => []), getTool: () => undefined, addTool: vi.fn(), removeTool: vi.fn(),
    };
    const receiver = new ChatSession('sess-receiver', executor, new SSEStreamInstrumentation());
    receiver.sseInstrumentation.setOnEventCallback((event) => { events.push(event as { type: string; data: any }); });
    const sender = fakeSession('sess-sender', 'alpha');
    const { send } = service([sender, receiver as unknown as MessagingSession]);
    try {
      expect(await as('sess-sender', () => send.send({ toSessionId: 'sess-receiver', content: 'check the parser table', mode: 'queue' })))
        .toMatchObject({ ok: true });
      await vi.waitFor(() => expect(prompts).toHaveLength(1));
      expect(prompts[0]).toContain('sess-sender');
      expect(prompts[0]).toContain('check the parser table');
      const delivered = events.filter((event) => event.type === 'message_user').at(-1)?.data;
      expect(delivered).toMatchObject({ from: 'session', fromSessionId: 'sess-sender' });
    } finally {
      vi.restoreAllMocks();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a message a session sends to itself', async () => {
    const sender = fakeSession('sess-a', 'alpha');
    const { send } = service([sender]);
    expect(await as('sess-a', () => send.send({ toSessionId: 'sess-a', content: 'x', mode: 'queue' })))
      .toMatchObject({ ok: false, code: 'self' });
  });

  it('returns not_found without creating or resuming a session', async () => {
    const sender = fakeSession('sess-a', 'alpha');
    const { send, resume } = service([sender]);
    expect(await as('sess-a', () => send.send({ toSessionId: 'sess-missing', content: 'x', mode: 'queue' })))
      .toMatchObject({ ok: false, code: 'not_found' });
    expect(resume).toHaveBeenCalledWith('sess-missing');
  });

  it('returns the receiver\'s own refusal for a session that cannot take a message', async () => {
    const sender = fakeSession('sess-a', 'alpha');
    const receiver = fakeSession('sess-b', 'beta', { messageRefusal: () => 'A workflow run takes no messages: answer its questions through /input.' });
    const { send } = service([sender, receiver]);
    expect(await as('sess-a', () => send.send({ toSessionId: 'sess-b', content: 'x', mode: 'queue' })))
      .toMatchObject({ ok: false, code: 'refused_by_target', reason: expect.stringContaining('/input') });
  });

  it('reports an unknown sending session instead of guessing', async () => {
    const receiver = fakeSession('sess-b', 'beta');
    const { send } = service([receiver]);
    expect(await as('sess-gone', () => send.send({ toSessionId: 'sess-b', content: 'x', mode: 'queue' })))
      .toMatchObject({ ok: false, code: 'unavailable' });
  });

  it('clears a paused task on the dashboard when the message is queued', async () => {
    const sender = fakeSession('sess-a', 'alpha');
    const receiver = fakeSession('sess-b', 'beta');
    const { send, clearPause } = service([sender, receiver]);
    await as('sess-a', () => send.send({ toSessionId: 'sess-b', content: 'x', mode: 'queue' }));
    expect(clearPause).toHaveBeenCalledWith('sess-b');
  });
});

describe('the hop limit', () => {
  it('stops a chain at the hop limit', async () => {
    const sessions = ['s1', 's2', 's3', 's4', 's5', 's6'].map((id) => fakeSession(id, 'alpha'));
    const { send } = service(sessions);
    // s1 → s2 → s3 → s4 → s5 is four hops.
    expect(await as('s1', () => send.send({ toSessionId: 's2', content: 'one', mode: 'queue' }))).toMatchObject({ ok: true, hops: 1 });
    expect(await as('s2', () => send.send({ toSessionId: 's3', content: 'two', mode: 'queue' }))).toMatchObject({ ok: true, hops: 2 });
    expect(await as('s3', () => send.send({ toSessionId: 's4', content: 'three', mode: 'queue' }))).toMatchObject({ ok: true, hops: 3 });
    expect(await as('s4', () => send.send({ toSessionId: 's5', content: 'four', mode: 'queue' }))).toMatchObject({ ok: true, hops: SESSION_MESSAGE_MAX_HOPS });
    expect(await as('s5', () => send.send({ toSessionId: 's6', content: 'five', mode: 'queue' })))
      .toMatchObject({ ok: false, code: 'hop_limit' });
  });

  it('resets the hop ledger when the receiver gets a user message', async () => {
    const sessions = ['s1', 's2', 's3', 's4', 's5', 's6'].map((id) => fakeSession(id, 'alpha'));
    const { send } = service(sessions);
    for (const [from, to, text] of [['s1', 's2', 'a'], ['s2', 's3', 'b'], ['s3', 's4', 'c'], ['s4', 's5', 'd']]) {
      expect(await as(from, () => send.send({ toSessionId: to, content: text, mode: 'queue' }))).toMatchObject({ ok: true });
    }
    // The user speaks to s5: the chain from s1 is over.
    resetSessionMessageHops('s5');
    expect(await as('s5', () => send.send({ toSessionId: 's6', content: 'e', mode: 'queue' }))).toMatchObject({ ok: true, hops: 1 });
  });

  it('expires a stale hop ledger entry after 15 minutes', async () => {
    vi.useFakeTimers();
    try {
      const sessions = ['s1', 's2', 's3', 's4', 's5', 's6'].map((id) => fakeSession(id, 'alpha'));
      const { send } = service(sessions);
      for (const [from, to, text] of [['s1', 's2', 'a'], ['s2', 's3', 'b'], ['s3', 's4', 'c'], ['s4', 's5', 'd']]) {
        await as(from, () => send.send({ toSessionId: to, content: text, mode: 'queue' }));
      }
      vi.advanceTimersByTime(15 * 60_000 + 1);
      expect(await as('s5', () => send.send({ toSessionId: 's6', content: 'e', mode: 'queue' }))).toMatchObject({ ok: true, hops: 1 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('the duplicate guard', () => {
  it('refuses a duplicate that is already queued for the receiver', async () => {
    const sender = fakeSession('sess-a', 'alpha');
    const receiver = fakeSession('sess-b', 'beta');
    const { send } = service([sender, receiver]);
    await as('sess-a', () => send.send({ toSessionId: 'sess-b', content: 'the same text', mode: 'queue' }));
    receiver.queued.push({ content: 'the same text', from: 'session', fromSessionId: 'sess-a' });
    expect(await as('sess-a', () => send.send({ toSessionId: 'sess-b', content: 'the same text', mode: 'queue' })))
      .toMatchObject({ ok: false, code: 'duplicate' });
  });
});

describe('the project restriction', () => {
  it('refuses a restricted project\'s session targeting another project and names the restriction', async () => {
    const sender = fakeSession('sess-a', 'client');
    const receiver = fakeSession('sess-b', 'beta');
    const { send, restrict } = service([sender, receiver]);
    restrict('client', true);
    const result = await as('sess-a', () => send.send({ toSessionId: 'sess-b', content: 'x', mode: 'queue' }));
    expect(result).toMatchObject({ ok: false, code: 'restricted' });
    expect((result as { reason: string }).reason).toContain('The project "Client" is restricted');
    expect(receiver.sent).toHaveLength(0);
  });

  it('refuses a restricted project\'s session targeting a session with no project', async () => {
    const sender = fakeSession('sess-a', 'client');
    const receiver = fakeSession('sess-b');
    const { send, restrict } = service([sender, receiver]);
    restrict('client', true);
    const result = await as('sess-a', () => send.send({ toSessionId: 'sess-b', content: 'x', mode: 'queue' }));
    expect(result).toMatchObject({ ok: false, code: 'restricted', reason: expect.stringContaining('belongs to no project') });
  });

  it('allows an unrestricted sender to message into a restricted project', async () => {
    const sender = fakeSession('sess-a', 'alpha');
    const receiver = fakeSession('sess-b', 'client');
    const { send, restrict } = service([sender, receiver]);
    restrict('client', true);
    expect(await as('sess-a', () => send.send({ toSessionId: 'sess-b', content: 'x', mode: 'queue' }))).toMatchObject({ ok: true });
  });

  it('delivers between two sessions in the same restricted project', async () => {
    const sender = fakeSession('sess-a', 'client');
    const receiver = fakeSession('sess-b', 'client');
    const { send, restrict } = service([sender, receiver]);
    restrict('client', true);
    expect(await as('sess-a', () => send.send({ toSessionId: 'sess-b', content: 'x', mode: 'queue' }))).toMatchObject({ ok: true });
  });

  it('returns restricted, not unavailable, when the target is busy', async () => {
    const sender = fakeSession('sess-a', 'client');
    const receiver = fakeSession('sess-b', 'beta', { status: 'running' });
    const { send, restrict } = service([sender, receiver]);
    restrict('client', true);
    expect(await as('sess-a', () => send.send({ toSessionId: 'sess-b', content: 'x', mode: 'queue' })))
      .toMatchObject({ ok: false, code: 'restricted' });
  });

  it('re-reads the flag on every send', async () => {
    const sender = fakeSession('sess-a', 'client');
    const receiver = fakeSession('sess-b', 'beta');
    const { send, restrict } = service([sender, receiver]);
    expect(await as('sess-a', () => send.send({ toSessionId: 'sess-b', content: 'first', mode: 'queue' }))).toMatchObject({ ok: true });
    restrict('client', true);
    expect(await as('sess-a', () => send.send({ toSessionId: 'sess-b', content: 'second', mode: 'queue' })))
      .toMatchObject({ ok: false, code: 'restricted' });
  });
});

describe('the provider', () => {
  it('installs the provider when the server registers the service', async () => {
    const receiver = fakeSession('sess-b', 'beta');
    registerSessionMessaging({
      getSession: (id) => (id === 'sess-b' ? receiver : null),
      getOrResumeSession: async () => null,
    });
    try {
      const provider = getSessionMessagingProvider();
      expect(provider).toBeDefined();
      expect(typeof provider?.send).toBe('function');
    } finally {
      const { setSessionMessagingProvider } = await import('@syndatis-agent/core/services');
      setSessionMessagingProvider(undefined);
    }
  });
});
