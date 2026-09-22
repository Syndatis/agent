/**
 * Server-sent events over a streaming fetch: the wire format parsed
 * incrementally, and a subscription that resumes from the last id.
 */
import { describe, expect, it, vi } from 'vitest';

import { SseParser, subscribeOverFetch, type SseMessage } from '../../src/lib/sse-fetch';

describe('SseParser', () => {
  it('dispatches on the blank line, joins data lines, and remembers the id', () => {
    const p = new SseParser();
    expect(p.feed('id: 7\nevent: token\ndata: {"a":1}\n')).toEqual([]);
    expect(p.feed('\n')).toEqual([{ id: '7', event: 'token', data: '{"a":1}' }]);
    expect(p.lastEventId).toBe('7');
    expect(p.feed('data: one\ndata: two\n\n')).toEqual([{ id: '', event: 'message', data: 'one\ntwo' }]);
  });

  it('survives chunk boundaries inside a line and CRLF endings', () => {
    const p = new SseParser();
    const out = [...p.feed('id: 1\r\nda'), ...p.feed('ta: hel'), ...p.feed('lo\r\n\r\n')];
    expect(out).toEqual([{ id: '1', event: 'message', data: 'hello' }]);
  });

  it('ignores comments (keep-alives) and dispatches nothing for them', () => {
    const p = new SseParser();
    expect(p.feed(': keep-alive\n\n')).toEqual([]);
  });
});

/** A fake streaming fetch that serves the given chunks per connection, then ends. */
function streamingFetch(connections: string[][], seen: Array<Record<string, string>>) {
  let n = 0;
  return vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
    seen.push(Object.fromEntries(new Headers(init?.headers).entries()));
    const chunks = connections[n++] ?? [];
    const body = new ReadableStream<Uint8Array>({
      start(ctl) {
        for (const c of chunks) ctl.enqueue(new TextEncoder().encode(c));
        ctl.close();
      },
    });
    return new Response(body, { status: 200 });
  }) as unknown as typeof fetch;
}

describe('subscribeOverFetch', () => {
  it('delivers messages, then reconnects from the last id when the stream ends', async () => {
    const seen: Array<Record<string, string>> = [];
    const fetchImpl = streamingFetch(
      [
        ['id: 1\ndata: {"seq":1}\n\n', 'id: 2\ndata: {"seq":2}\n\n'],
        ['id: 3\ndata: {"seq":3}\n\n'],
      ],
      seen,
    );
    const got: SseMessage[] = [];
    const stop = subscribeOverFetch('http://x/stream', { fetchImpl, headers: { 'x-api-key': 'k' }, retryMs: 5 }, (m) => got.push(m));
    await vi.waitFor(() => expect(got).toHaveLength(3));
    stop();
    expect(got.map((m) => m.id)).toEqual(['1', '2', '3']);
    expect(seen[0]['x-api-key']).toBe('k');
    expect(seen[0].accept).toBe('text/event-stream');
    expect(seen[0]['last-event-id']).toBeUndefined();
    expect(seen[1]['last-event-id']).toBe('2');
  });

  it('reports a failed connection and keeps trying until stopped', async () => {
    const errors: unknown[] = [];
    let calls = 0;
    const fetchImpl = vi.fn(async () => {
      calls += 1;
      throw new Error('down');
    }) as unknown as typeof fetch;
    const stop = subscribeOverFetch('http://x/stream', { fetchImpl, retryMs: 5 }, () => {}, (e) => errors.push(e));
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    stop();
    const after = calls;
    await new Promise((r) => setTimeout(r, 20));
    expect(calls).toBe(after);
    expect(errors.length).toBeGreaterThanOrEqual(1);
  });
});
