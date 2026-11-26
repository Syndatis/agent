import { afterEach, describe, expect, it, vi } from 'vitest';

import { runSession } from '../../src/commands/session';

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

/** A stream that sends nothing and stays open until its request is aborted. */
function openStream(signal: AbortSignal | null | undefined): Response {
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      signal?.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true });
    },
  }), { headers: { 'content-type': 'text/event-stream' } });
}

describe('session --headless', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('ends, with the error, when the first message is refused', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const sigintBefore = process.listenerCount('SIGINT');
    let streams = 0;
    let streamSignal: AbortSignal | null | undefined;
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/api/sessions')) return json({ sessionCookie: 'sid=1' });
      if (url.endsWith('/api/agent-sessions')) return json({ sessionId: 's1' }, 201);
      if (url.includes('/stream')) {
        streams++;
        streamSignal = init?.signal;
        return openStream(init?.signal);
      }
      if (url.endsWith('/messages')) return json({ error: 'attachments too large' }, 400);
      throw new Error(`unexpected ${url}`);
    }));
    const run = runSession({ server: 'http://agent.test', apiKey: 'k', headless: true, message: 'hi', connection: 'c1' });
    const outcome = await Promise.race([
      run.then(() => 'resolved', (error: Error) => `rejected: ${error.message}`),
      new Promise((resolve) => setTimeout(() => resolve('still waiting'), 3_000)),
    ]);
    expect(outcome).toBe('rejected: attachments too large');
    expect(streams).toBe(1);
    // The stream is closed and nothing keeps the process waiting on an idle session.
    expect(streamSignal?.aborted).toBe(true);
    expect(process.listenerCount('SIGINT')).toBe(sigintBefore);
  });
});
