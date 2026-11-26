/**
 * The extension's streams run on api-client's `openSseStream`: what the
 * client adds is its credentials, the login after a 401, the event's sequence
 * id, and which refusal means the session is gone.
 */
import { afterEach, describe, expect, test, vi } from 'vitest';

import { SyndatisClient } from '../../src/api/client';
import type { SessionEvent } from '../../src/api/types';

function responseFromChunks(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(body, { status });
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const client = () => new SyndatisClient({ baseUrl: 'http://server:4040', apiKey: 'key' });

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('SyndatisClient streams', () => {
  test('carries the key, and the frame id onto an event that has no seq', async () => {
    const fetchMock = vi.fn(async () => responseFromChunks([
      'id: 41\r\ndata: {"type":"message_user",',
      '"data":{"content":"hi"}}\r\n\r\n',
    ]));
    vi.stubGlobal('fetch', fetchMock);

    const events: SessionEvent[] = [];
    const stream = client().subscribeSession('s 1', (event) => {
      events.push(event);
      stream.close();
    });

    await vi.waitFor(() => expect(events).toEqual([{ type: 'message_user', data: { content: 'hi' }, seq: 41 }]));
    expect(fetchMock).toHaveBeenCalledWith(
      'http://server:4040/api/agent-sessions/s%201/stream',
      expect.objectContaining({ headers: expect.objectContaining({ 'x-api-key': 'key', accept: 'text/event-stream' }) }),
    );
  });

  test('logs in again after a 401 and resumes from the last event id with the new cookie', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const streamCalls: RequestInit[] = [];
    let streams = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/api/sessions')) return json({ sessionId: 'a', sessionCookie: 'connect.sid=fresh' }, 201);
      streamCalls.push(init);
      streams += 1;
      if (streams === 1) return responseFromChunks(['id: 7\ndata: {"type":"a","data":{}}\n\n']);
      if (streams === 2) return new Response(null, { status: 401 });
      return responseFromChunks(['id: 8\ndata: {"type":"b","data":{}}\n\n']);
    }));

    const seen: string[] = [];
    const stream = client().subscribeSession('s1', (event) => {
      seen.push(event.type);
      if (event.type === 'b') stream.close();
    });

    await vi.waitFor(() => expect(seen).toEqual(['a']));
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => expect(streamCalls).toHaveLength(2));
    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(seen).toEqual(['a', 'b']));
    expect(streamCalls[1].headers).toMatchObject({ 'last-event-id': '7' });
    expect(streamCalls[2].headers).toMatchObject({ 'last-event-id': '7', cookie: 'connect.sid=fresh' });
  });

  test('stops at a 404 and says the session is gone, instead of retrying for ever', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    const gone = vi.fn();
    const errors = vi.fn();
    client().subscribeSession('deleted', () => undefined, errors, { onGone: gone });

    await vi.waitFor(() => expect(gone).toHaveBeenCalledWith(404));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(errors).not.toHaveBeenCalled();
  });

  test('stops when the key itself is refused, and reports it', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn(async (url: string) => (url.endsWith('/api/sessions')
      ? json({ error: 'Invalid API key.' }, 401)
      : new Response(null, { status: 401 })));
    vi.stubGlobal('fetch', fetchMock);
    const errors: unknown[] = [];
    client().subscribeTodoLists(['session:s1'], () => undefined, { onError: (err) => errors.push(err) });

    await vi.waitFor(() => expect(errors).toHaveLength(1));
    expect(errors[0]).toMatchObject({ status: 401 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('keeps retrying a server that is down, then reads it once it is back', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      calls += 1;
      if (calls < 3) throw new TypeError('fetch failed');
      return responseFromChunks(['data: {"list":"session:s1","rev":2}\n\n']);
    }));
    const changes: unknown[] = [];
    const stream = client().subscribeTodoLists(['session:s1'], (change) => {
      changes.push(change);
      stream.close();
    });

    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(changes).toEqual([{ list: 'session:s1', rev: 2 }]));
    expect(calls).toBe(3);
  });
});
