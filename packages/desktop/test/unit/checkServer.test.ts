/**
 * @vitest-environment jsdom
 *
 * "Failed to fetch" is all the browser says, whatever went wrong. The
 * server check tells the causes apart so the connect screen can name one.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { checkServer, explainFetchFailure } from '../../src/lib/api';

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function fetchThat(handler: (url: string, init?: RequestInit) => Promise<Response>) {
  globalThis.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init),
  ) as typeof fetch;
}

describe('checkServer', () => {
  it('is fine when the health route answers', async () => {
    fetchThat(async () => new Response('{"status":"ok"}', { status: 200 }));
    expect(await checkServer('http://192.0.2.10:3333')).toEqual({ ok: true });
  });

  it('says when the address answers but is not a Syndatis server', async () => {
    fetchThat(async () => new Response('nope', { status: 404 }));
    const r = await checkServer('http://192.0.2.10:3333');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('answered 404');
  });

  it('blames the content security policy when a violation fired for the address', async () => {
    fetchThat(async () => {
      const event = new Event('securitypolicyviolation') as Event & { blockedURI: string; violatedDirective: string };
      Object.assign(event, { blockedURI: 'http://192.0.2.10:3333/api/health', violatedDirective: 'connect-src' });
      document.dispatchEvent(event);
      throw new TypeError('Failed to fetch');
    });
    const r = await checkServer('http://192.0.2.10:3333');
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.reason).toContain('content security policy');
      expect(r.reason).toContain('connect-src');
      expect(r.reason).toContain(window.location.origin);
    }
  });

  it('blames missing CORS headers when an opaque request still gets through', async () => {
    fetchThat(async (_url, init) => {
      if (init?.mode === 'no-cors') return new Response(null, { status: 200 });
      throw new TypeError('Failed to fetch');
    });
    const r = await checkServer('http://192.0.2.10:3333');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('refused cross-origin access');
  });

  it('calls it a network failure when nothing answers at all', async () => {
    fetchThat(async () => {
      throw new TypeError('Failed to fetch');
    });
    const r = await checkServer('http://192.0.2.10:3333');
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('not listening');
  });

  it('says timed out on a timeout', async () => {
    fetchThat(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        }),
    );
    const r = await checkServer('http://192.0.2.10:3333', 10);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('timed out');
  });

  it('explainFetchFailure includes the original error for a network failure', async () => {
    fetchThat(async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(await explainFetchFailure('http://x', new TypeError('Failed to fetch'))).toContain('Failed to fetch');
  });
});
