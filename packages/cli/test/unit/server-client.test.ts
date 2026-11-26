import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, ServerClient, isRetryableStreamError, type ServerSessionEvent } from '../../src/lib/server-client';

function jsonResponse(body: unknown, status = 200, headers?: HeadersInit): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  }), {
    headers: { 'content-type': 'text/event-stream' },
  });
}

describe('ServerClient transport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('re-authenticates once after a 401 and retries with the fresh cookie', async () => {
    const requests: Array<{ url: string; headers: Headers }> = [];
    const responses = [
      jsonResponse({ sessionCookie: 'sid=first' }),
      jsonResponse({ error: 'expired' }, 401),
      jsonResponse({ sessionCookie: 'sid=second' }),
      jsonResponse({ personas: [{ id: 'planner' }] }),
    ];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) });
      const response = responses.shift();
      if (!response) throw new Error('unexpected fetch');
      return response;
    }));

    const client = new ServerClient({ baseUrl: 'http://agent.test/', apiKey: 'secret' });
    await expect(client.listPersonas()).resolves.toEqual([{ id: 'planner' }]);

    expect(requests.map((request) => request.url)).toEqual([
      'http://agent.test/api/sessions',
      'http://agent.test/api/personas',
      'http://agent.test/api/sessions',
      'http://agent.test/api/personas',
    ]);
    expect(requests[1].headers.get('cookie')).toBe('sid=first');
    expect(requests[3].headers.get('cookie')).toBe('sid=second');
    expect(requests[3].headers.get('x-api-key')).toBe('secret');
  });

  it('parses chunk-split CRLF frames and resumes from the last event id', async () => {
    const streamHeaders: Headers[] = [];
    let streamNumber = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/sessions')) return jsonResponse({ sessionCookie: 'sid=ok' });
      streamHeaders.push(new Headers(init?.headers));
      streamNumber += 1;
      if (streamNumber === 1) {
        return sseResponse([
          'id: 4\r\nda',
          'ta: {"type":"message_user",',
          '"data":{"content":"hello"}}\r\n\r\n',
        ]);
      }
      return sseResponse([
        'id: 5\n',
        'data: {"type":"message_assistant","data":{"content":"world"}}\n\n',
      ]);
    }));

    const controller = new AbortController();
    const client = new ServerClient({ baseUrl: 'http://agent.test', apiKey: 'secret' });
    const events: ServerSessionEvent[] = [];
    for await (const event of client.streamSession('chat/a b', controller.signal)) {
      events.push(event);
      if (events.length === 2) controller.abort();
    }

    expect(events).toEqual([
      { type: 'message_user', data: { content: 'hello' }, seq: 4 },
      { type: 'message_assistant', data: { content: 'world' }, seq: 5 },
    ]);
    expect(streamHeaders[0].get('last-event-id')).toBeNull();
    expect(streamHeaders[1].get('last-event-id')).toBe('4');
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[1][0]).toBe(
      'http://agent.test/api/agent-sessions/chat%2Fa%20b/stream',
    );
  });

  it('carries the project and task onto the creation payload, and asks for archived projects', async () => {
    const bodies: Array<string | undefined> = [];
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/api/sessions')) return jsonResponse({ sessionCookie: 'sid=ok' });
      bodies.push(init?.body as string | undefined);
      if (url.includes('/api/projects')) return jsonResponse({ projects: [] });
      return jsonResponse({ sessionId: 'chat/1' });
    }));

    const client = new ServerClient({ baseUrl: 'http://agent.test', apiKey: 'secret' });
    await client.listProjects({ includeArchived: true });
    await client.createSession({
      type: 'chat',
      projectDirectory: '/work/checkout',
      projectId: 'my-rpg-engine',
      taskId: 'my-rpg-engine:combat',
    });

    expect(urls).toContain('http://agent.test/api/projects?includeArchived=1');
    expect(JSON.parse(bodies[1]!)).toEqual({
      type: 'chat',
      projectDirectory: '/work/checkout',
      projectId: 'my-rpg-engine',
      taskId: 'my-rpg-engine:combat',
    });
  });

  it('stops a reconnect wait promptly when aborted', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/api/sessions')) return jsonResponse({ sessionCookie: 'sid=ok' });
      return sseResponse([]);
    }));

    const controller = new AbortController();
    const client = new ServerClient({ baseUrl: 'http://agent.test', apiKey: 'secret' });
    const collecting = (async () => {
      for await (const _event of client.streamSession('run', controller.signal)) {
        throw new Error('empty streams must not emit events');
      }
    })();
    setTimeout(() => controller.abort(), 10);

    await expect(collecting).resolves.toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('gives up on a stream when the key is refused, rather than retrying it for ever', async () => {
    let logins = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request) => {
      if (String(input).endsWith('/api/sessions')) {
        logins++;
        return jsonResponse({ error: 'Invalid API key.' }, 401);
      }
      return new Response('nope', { status: 401 });
    }));
    const client = new ServerClient({ baseUrl: 'http://agent.test', apiKey: 'revoked' });
    const reading = (async () => {
      for await (const _event of client.streamSession('run')) { /* nothing arrives */ }
    })();
    await expect(reading).rejects.toMatchObject({ status: 401 });
    expect(logins).toBe(1);
  });

  it('gives up when no server can be found, and retries only what can recover', async () => {
    const client = new ServerClient(async () => {
      throw new Error('no Syndatis server answers at http://127.0.0.1:4040, and starting one was turned off.');
    });
    const reading = (async () => {
      for await (const _event of client.streamSession('run')) { /* nothing arrives */ }
    })();
    await expect(reading).rejects.toThrow('starting one was turned off');

    expect(isRetryableStreamError(new TypeError('fetch failed'))).toBe(true);
    expect(isRetryableStreamError(new ApiError('bad gateway', 502))).toBe(true);
    expect(isRetryableStreamError(new ApiError('login failed', 401))).toBe(false);
    expect(isRetryableStreamError(new ApiError('gone', 404))).toBe(false);
    expect(isRetryableStreamError(new Error('the server is not built'))).toBe(false);
  });
});
