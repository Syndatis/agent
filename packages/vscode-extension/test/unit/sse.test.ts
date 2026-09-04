import { afterEach, describe, expect, test, vi } from 'vitest';

import { openSseStream, type SseSubscription } from '../../src/api/sse.js';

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

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('openSseStream', () => {
  test('parses chunk-split CRLF frames and multiline data', async () => {
    const fetchMock = vi.fn(async () => responseFromChunks([
      'id: 41\r\ndata: first',
      '\r\ndata: second\r\n\r\n',
    ]));
    vi.stubGlobal('fetch', fetchMock);

    const received: Array<{ data: string; id?: string }> = [];
    let subscription: SseSubscription;
    subscription = openSseStream('http://server/stream', () => ({ authorization: 'x' }), {
      onEvent(data, id) {
        received.push({ data, id });
        subscription.close();
      },
    });

    await vi.waitFor(() => expect(received).toEqual([{ data: 'first\nsecond', id: '41' }]));
    expect(fetchMock).toHaveBeenCalledWith(
      'http://server/stream',
      expect.objectContaining({
        headers: expect.objectContaining({ authorization: 'x', accept: 'text/event-stream' }),
      }),
    );
  });

  test('reconnects with Last-Event-ID and refreshes credentials after a 401', async () => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const unauthorized = vi.fn(async () => undefined);
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(responseFromChunks(['id: 7\ndata: one\n\n']))
      .mockResolvedValueOnce(new Response(null, { status: 401, statusText: 'Unauthorized' }))
      .mockResolvedValueOnce(responseFromChunks(['id: 8\ndata: two\n\n']));
    vi.stubGlobal('fetch', fetchMock);

    const received: string[] = [];
    let subscription: SseSubscription;
    subscription = openSseStream('http://server/stream', () => ({ 'x-api-key': 'key' }), {
      onUnauthorized: unauthorized,
      onEvent(data) {
        received.push(data);
        if (data === 'two') subscription.close();
      },
    });

    await vi.waitFor(() => expect(received).toEqual(['one']));
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => expect(unauthorized).toHaveBeenCalledOnce());
    expect(fetchMock.mock.calls[1]?.[1]?.headers).toMatchObject({ 'last-event-id': '7' });

    await vi.advanceTimersByTimeAsync(500);
    await vi.waitFor(() => expect(received).toEqual(['one', 'two']));
    expect(fetchMock.mock.calls[2]?.[1]?.headers).toMatchObject({ 'last-event-id': '7' });
  });
});
