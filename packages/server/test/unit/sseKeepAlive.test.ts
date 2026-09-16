import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SSE_KEEP_ALIVE_MS, initSSE } from '../../src/types/external-agent.js';

/**
 * An idle stream was cut by the client's body timeout every five minutes;
 * a comment line inside that window keeps it open and is ignored by the
 * event parser.
 */
function fakeResponse() {
  const res = new EventEmitter() as EventEmitter & {
    headers: Record<string, string>;
    written: string[];
    setHeader: (k: string, v: string) => void;
    flushHeaders: () => void;
    write: (chunk: string) => boolean;
  };
  res.headers = {};
  res.written = [];
  res.setHeader = (k, v) => { res.headers[k] = v; };
  res.flushHeaders = () => {};
  res.write = (chunk) => { res.written.push(chunk); return true; };
  return res;
}

describe('initSSE keep-alive', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('sends a comment line every 25s while the connection is open', () => {
    const res = fakeResponse();
    initSSE(res as never);
    expect(res.headers['Content-Type']).toBe('text/event-stream');
    vi.advanceTimersByTime(SSE_KEEP_ALIVE_MS * 3);
    expect(res.written).toEqual([': keep-alive\n\n', ': keep-alive\n\n', ': keep-alive\n\n']);
    // Well inside undici's 300s body timeout.
    expect(SSE_KEEP_ALIVE_MS).toBeLessThan(300_000 / 2);
  });

  it('stops when the connection closes', () => {
    const res = fakeResponse();
    initSSE(res as never);
    vi.advanceTimersByTime(SSE_KEEP_ALIVE_MS);
    res.emit('close');
    vi.advanceTimersByTime(SSE_KEEP_ALIVE_MS * 5);
    expect(res.written).toHaveLength(1);
  });

  it('stops if a write throws (socket already gone)', () => {
    const res = fakeResponse();
    let writes = 0;
    res.write = () => { writes++; throw new Error('EPIPE'); };
    initSSE(res as never);
    vi.advanceTimersByTime(SSE_KEEP_ALIVE_MS * 4);
    expect(writes).toBe(1);
  });
});
