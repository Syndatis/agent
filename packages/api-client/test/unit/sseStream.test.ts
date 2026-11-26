import { describe, expect, it, vi } from 'vitest';

import { openSseStream, reconnectDelay, type SseFrame } from '../../src/index.js';

function streamOf(text: string): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }), { status: 200 });
}

/** A sleep the test releases, so each reconnect is observed in turn. */
function controlledSleep() {
  const delays: number[] = [];
  let release: (() => void) | undefined;
  return {
    delays,
    sleep: (ms: number) => { delays.push(ms); return new Promise<void>((resolve) => { release = resolve; }); },
    next: () => release?.(),
  };
}

describe('openSseStream', () => {
  it('resumes from the last id after the stream ends', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(streamOf('id: 7\ndata: {"a":1}\n\n'))
      .mockResolvedValue(streamOf(''));
    const frames: SseFrame[] = [];
    const clock = controlledSleep();
    const stream = openSseStream('http://s/stream', { fetchImpl, headers: () => ({ 'x-api-key': 'k' }), sleep: clock.sleep }, (f) => frames.push(f));
    await vi.waitFor(() => expect(clock.delays).toHaveLength(1));
    expect(frames).toEqual([{ id: '7', data: '{"a":1}' }]);
    clock.next();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    const headers = fetchImpl.mock.calls[1]![1]!.headers as Record<string, string>;
    expect(headers['last-event-id']).toBe('7');
    expect(headers['x-api-key']).toBe('k');
    stream.close();
  });

  it('waits longer after each failure in a row', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new TypeError('Failed to fetch'));
    const clock = controlledSleep();
    const onError = vi.fn();
    const stream = openSseStream('http://s/stream', { fetchImpl, sleep: clock.sleep, onError }, () => {});
    for (let i = 0; i < 3; i++) {
      await vi.waitFor(() => expect(clock.delays).toHaveLength(i + 1));
      clock.next();
    }
    stream.close();
    expect(clock.delays[1]).toBeGreaterThanOrEqual(clock.delays[0]);
    expect(onError).toHaveBeenCalled();
    expect(reconnectDelay(1, { baseMs: 500, maxMs: 15_000 }, () => 1)).toBe(500);
    expect(reconnectDelay(3, { baseMs: 500, maxMs: 15_000 }, () => 1)).toBe(2000);
    expect(reconnectDelay(20, { baseMs: 500, maxMs: 15_000 }, () => 1)).toBe(15_000);
    expect(reconnectDelay(1, { baseMs: 500, maxMs: 15_000 }, () => 0)).toBe(250);
  });

  it('stops for good when the resource is gone', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response('{"error":"not found"}', { status: 404 }));
    const onTerminal = vi.fn();
    const clock = controlledSleep();
    openSseStream('http://s/stream', { fetchImpl, onTerminal, sleep: clock.sleep }, () => {});
    await vi.waitFor(() => expect(onTerminal).toHaveBeenCalledWith(404));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(clock.delays).toHaveLength(0);
  });

  it('retries a 401 once the credential was refreshed, and stops when it cannot be', async () => {
    let key = 'old';
    const fetchImpl = vi.fn<typeof fetch>(async (_url, init) =>
      (init?.headers as Record<string, string>)['x-api-key'] === 'new' ? new Response('{}', { status: 404 }) : new Response('', { status: 401 }));
    const onTerminal = vi.fn();
    const clock = controlledSleep();
    openSseStream('http://s/stream', {
      fetchImpl, sleep: clock.sleep, onTerminal,
      headers: () => ({ 'x-api-key': key }),
      onUnauthorized: () => { key = 'new'; return true; },
    }, () => {});
    await vi.waitFor(() => expect(clock.delays).toHaveLength(1));
    clock.next();
    await vi.waitFor(() => expect(onTerminal).toHaveBeenCalledWith(404));

    const refused = vi.fn();
    openSseStream('http://s/stream', {
      fetchImpl: vi.fn<typeof fetch>().mockResolvedValue(new Response('', { status: 401 })),
      sleep: clock.sleep, onTerminal: refused, onUnauthorized: () => false,
    }, () => {});
    await vi.waitFor(() => expect(refused).toHaveBeenCalledWith(401));
  });
});
