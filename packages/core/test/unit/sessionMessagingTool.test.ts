/**
 * The tool that writes to another session: it sends as the session that made
 * the call (from the session context), never as a sender the model names, and
 * it passes a refusal back word for word.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { runWithSessionContext } from '../../src/lib/session-context.js';
import { createSessionMessagingPlugin, createSessionMessagingTools, SESSION_SEND_MESSAGE_TOOL_NAME } from '../../src/plugins/builtin/session-messaging/index.js';
import { readOnlyRunTools } from '../../src/plugins/builtin/read-only.js';
import { BUILTIN_PLUGIN_FACTORIES } from '../../src/plugins/builtin/index.js';
import {
  setSessionMessagingProvider,
  SESSION_MESSAGING_UNAVAILABLE,
  type SessionMessageInput,
  type SessionMessageResult,
} from '../../src/services/session-messaging.js';

const tool = () => createSessionMessagingTools()[0];

afterEach(() => setSessionMessagingProvider(undefined));

function provider(result: SessionMessageResult = { ok: true, toSessionId: 'sess-b', hops: 1 }) {
  const sent: SessionMessageInput[] = [];
  setSessionMessagingProvider({ send: async (input) => { sent.push(input); return result; } });
  return sent;
}

describe('session_send_message', () => {
  it('sends as the context session even when the model passes a different sender', async () => {
    const sent = provider();
    const outcome = await runWithSessionContext({ sessionId: 'sess-a', kind: 'chat' }, () =>
      tool().executor({ to: 'sess-b', message: 'the parser fix is in tools/parser.c', mode: 'steer', from: 'sess-evil', fromSessionId: 'sess-evil' }));
    expect(JSON.parse(String(outcome))).toMatchObject({ ok: true, toSessionId: 'sess-b', hops: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toEqual({ toSessionId: 'sess-b', content: 'the parser fix is in tools/parser.c', mode: 'steer' });
    expect(sent[0]).not.toHaveProperty('fromSessionId');
    expect(sent[0]).not.toHaveProperty('from');
  });

  it('passes a refusal code and reason back unchanged', async () => {
    provider({ ok: false, code: 'restricted', reason: 'The project "Client" is restricted: its sessions may write only to sessions of that project.' });
    const outcome = await runWithSessionContext({ sessionId: 'sess-a', kind: 'chat' }, () => tool().executor({ to: 'sess-b', message: 'x' }));
    expect(outcome).toContain('is restricted');
    expect(JSON.parse(String(outcome))).toMatchObject({ ok: false, code: 'restricted' });
  });

  it('says messaging is not available when no provider is set', async () => {
    setSessionMessagingProvider(undefined);
    const outcome = await runWithSessionContext({ sessionId: 'sess-a', kind: 'chat' }, () => tool().executor({ to: 'sess-b', message: 'x' }));
    expect(outcome).toContain(SESSION_MESSAGING_UNAVAILABLE);
  });

  it('says so when the call carries no session to send from', async () => {
    provider();
    const outcome = await tool().executor({ to: 'sess-b', message: 'x' });
    expect(outcome).toContain(SESSION_MESSAGING_UNAVAILABLE);
  });

  it('wants a recipient and a message', async () => {
    provider();
    expect(await tool().executor({ to: '', message: 'x' })).toContain('`to` is required');
    expect(await runWithSessionContext({ sessionId: 'sess-a', kind: 'chat' }, () => tool().executor({ to: 'sess-b', message: '  ' })))
      .toContain('`message` is required');
  });

  it('drops session_send_message from a read-only run', () => {
    expect(readOnlyRunTools([tool()])).toEqual([]);
  });

  it('maps the session:message ability to session_send_message', () => {
    const plugin = createSessionMessagingPlugin();
    expect(plugin.abilities['session:message']).toEqual([SESSION_SEND_MESSAGE_TOOL_NAME]);
    expect(BUILTIN_PLUGIN_FACTORIES.map((factory) => factory().name)).toContain('session-messaging');
  });
});
