/**
 * The message POST carries image/audio attachments. The wire contract is
 * `{content, attachments, options}` with `attachments` an array of
 * `{data, mimeType, name?}` (raw base64, no `data:` prefix) — and a text-only
 * message must not carry the key at all.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SyndatisClient } from '../../src/api/client';

interface Sent {
  path: string;
  body: Record<string, unknown>;
}

function installFakeServer(): Sent[] {
  const sent: Sent[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    if (path === '/api/sessions') {
      return new Response(JSON.stringify({ sessionId: 'abc', sessionCookie: 'connect.sid=x' }), {
        status: 201,
        headers: { 'content-type': 'application/json' },
      });
    }
    sent.push({ path, body: JSON.parse(String(init.body ?? '{}')) });
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  return sent;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SyndatisClient.sendMessage attachments', () => {
  it('omits the attachments key for a plain text message', async () => {
    const sent = installFakeServer();
    const client = new SyndatisClient({ baseUrl: 'http://server:4040', apiKey: 'k' });

    await client.sendMessage('s1', 'hello');

    expect(sent).toHaveLength(1);
    expect(sent[0].path).toBe('/api/agent-sessions/s1/messages');
    expect(sent[0].body).toEqual({ content: 'hello', options: undefined });
    expect('attachments' in sent[0].body).toBe(false);
  });

  it('carries the attachments array verbatim when there are some', async () => {
    const sent = installFakeServer();
    const client = new SyndatisClient({ baseUrl: 'http://server:4040', apiKey: 'k' });
    const attachments = [
      { data: 'aGVsbG8=', mimeType: 'image/png', name: 'pic.png' },
      { data: 'd29ybGQ=', mimeType: 'audio/wav' },
    ];

    await client.sendMessage('s1', 'look', attachments);

    expect(sent[0].body).toEqual({ content: 'look', attachments, options: undefined });
  });

  it('treats an empty array like no attachments', async () => {
    const sent = installFakeServer();
    const client = new SyndatisClient({ baseUrl: 'http://server:4040', apiKey: 'k' });

    await client.sendMessage('s1', 'look', []);

    expect('attachments' in sent[0].body).toBe(false);
  });

  it('sends an attachment-only message with empty content', async () => {
    const sent = installFakeServer();
    const client = new SyndatisClient({ baseUrl: 'http://server:4040', apiKey: 'k' });

    await client.sendMessage('s1', '', [{ data: 'aGVsbG8=', mimeType: 'image/png' }]);

    expect(sent[0].body.content).toBe('');
    expect(sent[0].body.attachments).toEqual([{ data: 'aGVsbG8=', mimeType: 'image/png' }]);
  });
});
