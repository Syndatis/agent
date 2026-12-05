/**
 * A workflow state's tools run under the execution id, while the rest of the
 * server knows the session by its own id: a message from a workflow must name
 * the session the receiver can answer, not the execution.
 */
import { runWithSessionContext } from '@syndatis-agent/core/lib/session-context';

import { clearSessionMessageLedger, createSessionMessagingService, type MessagingSession } from '../../../src/services/SessionMessagingService.js';

function fakeSession(id: string, projectId?: string, over: Partial<MessagingSession> = {}): MessagingSession & { sent: Array<{ content: string; options?: Record<string, unknown> }> } {
  const sent: Array<{ content: string; options?: Record<string, unknown> }> = [];
  return {
    id, status: 'idle', sent,
    getHead: () => ({ metadata: projectId ? { projectId } : {} }),
    queuedMessages: () => [],
    messageRefusal: () => null,
    sendMessage: async (content, _attachments, options) => { sent.push({ content, options }); },
    ...over,
  } as never;
}

beforeEach(() => clearSessionMessageLedger());
afterEach(() => clearSessionMessageLedger());

const asExecution = <T>(executionId: string, work: () => Promise<T>): Promise<T> =>
  runWithSessionContext({ sessionId: executionId, kind: 'workflow' }, work);

describe('a message from a workflow run', () => {
  it('records the sender\'s own session id, not the workflow execution id', async () => {
    const workflow = fakeSession('sess-wf', 'alpha');
    const receiver = fakeSession('sess-b', 'beta');
    const byId = new Map([['sess-wf', workflow], ['sess-b', receiver]]);
    const send = createSessionMessagingService({
      getSession: (id) => byId.get(id) ?? null,
      getOrResumeSession: async () => null,
      sessionIdForExecution: (executionId) => (executionId === 'exec-1' ? 'sess-wf' : null),
    });
    const result = await asExecution('exec-1', () => send.send({ toSessionId: 'sess-b', content: 'the build is green', mode: 'queue' }));
    expect(result).toMatchObject({ ok: true, toSessionId: 'sess-b' });
    expect((receiver as unknown as { sent: Array<{ options?: Record<string, unknown> }> }).sent[0]?.options)
      .toMatchObject({ fromSessionId: 'sess-wf' });
  });

  it('returns not_found for an execution id with no owning session', async () => {
    const receiver = fakeSession('sess-b', 'beta');
    const send = createSessionMessagingService({
      getSession: (id) => (id === 'sess-b' ? receiver : null),
      getOrResumeSession: async () => null,
      sessionIdForExecution: () => null,
    });
    expect(await asExecution('exec-orphan', () => send.send({ toSessionId: 'sess-b', content: 'x', mode: 'queue' })))
      .toMatchObject({ ok: false, code: 'unavailable' });
  });

  it('refuses a workflow run in a restricted project messaging another project', async () => {
    const workflow = fakeSession('sess-wf', 'client');
    const receiver = fakeSession('sess-b', 'beta');
    const byId = new Map([['sess-wf', workflow], ['sess-b', receiver]]);
    const send = createSessionMessagingService({
      getSession: (id) => byId.get(id) ?? null,
      getOrResumeSession: async () => null,
      sessionIdForExecution: () => 'sess-wf',
      project: (id) => ({ id, name: id === 'client' ? 'Client' : id, restricted: id === 'client' }),
    });
    expect(await asExecution('exec-1', () => send.send({ toSessionId: 'sess-b', content: 'x', mode: 'queue' })))
      .toMatchObject({ ok: false, code: 'restricted' });
  });

  it('keeps the workflow\'s own refusal for a message it cannot take', async () => {
    const workflow = fakeSession('sess-wf', 'alpha');
    const other = fakeSession('sess-wf2', 'alpha');
    const receiver = fakeSession('sess-b', 'beta', {
      messageRefusal: () => 'A workflow run takes no messages: answer its questions through /input.',
    });
    const byId = new Map([['sess-wf', workflow], ['sess-wf2', other], ['sess-b', receiver]]);
    const send = createSessionMessagingService({
      getSession: (id) => byId.get(id) ?? null,
      getOrResumeSession: async () => null,
      sessionIdForExecution: () => 'sess-wf',
    });
    expect(await asExecution('exec-1', () => send.send({ toSessionId: 'sess-b', content: 'x', mode: 'queue' })))
      .toMatchObject({ ok: false, code: 'refused_by_target', reason: expect.stringContaining('/input') });
  });
});
