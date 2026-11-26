/** @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { SessionEvent } from '../../src/lib/api.js';

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  onopen: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent<string>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  closed = false;

  constructor(
    readonly url: string,
    readonly options?: EventSourceInit,
  ) {
    FakeEventSource.instances.push(this);
  }

  close(): void {
    this.closed = true;
  }
}

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, String(value)); },
  };
}

describe('desktop API client', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.stubGlobal('localStorage', memoryStorage());
    FakeEventSource.instances = [];
    delete (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.stubGlobal('EventSource', FakeEventSource);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test('uses the configured server and sends the API key as a header', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ connections: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const api = await import('../../src/lib/api.js');
    api.setServerUrl('http://127.0.0.1:4040');
    api.setApiKey('secret-header');

    await expect(api.getConnections()).resolves.toEqual([]);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://127.0.0.1:4040/api/connections');
    expect((init?.headers as Headers).get('x-api-key')).toBe('secret-header');
    expect(init?.credentials).toBe('include');
  });

  test.each([true, false])('resolves an old workflow dashboard with archived project present=%s', async (exists) => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (url) => new Response(JSON.stringify(
      String(url).includes('/api/workflow-history/sessions/')
        ? { execution: { projectId: 'archived-project' } }
        : { projects: exists ? [{ id: 'archived-project', archived: true }] : [] },
    ), { status: 200, headers: { 'content-type': 'application/json' } }));
    vi.stubGlobal('fetch', fetchMock);
    const api = await import('../../src/lib/api.js');
    api.setServerUrl('http://127.0.0.1:4040');
    await expect(api.getWorkflowProjectId('old-execution')).resolves.toBe(exists ? 'archived-project' : 'general');
    expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(expect.arrayContaining([
      'http://127.0.0.1:4040/api/workflow-history/sessions/old-execution',
      'http://127.0.0.1:4040/api/projects?includeArchived=1',
    ]));
  });

  test('performs one re-login and retries a protected request after 401', async () => {
    localStorage.setItem('syndatis.apiKey', 'fresh-key');
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'expired' }), { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ sessionId: 'new-session' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ connections: [{ id: 'c' }] }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const api = await import('../../src/lib/api.js');
    api.setServerUrl('http://server');
    api.setApiKey('stale-key');

    await expect(api.getConnections()).resolves.toEqual([{ id: 'c' }]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      'http://server/api/connections',
      'http://server/api/sessions',
      'http://server/api/connections',
    ]);
    expect((fetchMock.mock.calls[2]?.[1]?.headers as Headers).get('x-api-key')).toBe('fresh-key');
  });

  test('wraps network failures in an ApiError with status zero', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('connection refused'); }));
    const api = await import('../../src/lib/api.js');
    api.setServerUrl('http://offline');

    await expect(api.getConnections()).rejects.toMatchObject({
      name: 'ApiError',
      status: 0,
      message: expect.stringContaining('connection refused'),
    });
  });

  test('a PDF preview refuses HTML bytes returned through a symlink', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<script>bad()</script>', { headers: { 'content-type': 'text/html; charset=utf-8' } })));
    const api = await import('../../src/lib/api.js');
    api.setServerUrl('http://server');
    await expect(api.projectFileObjectUrl('/report.pdf', 's1', 'pdf')).rejects.toThrow('content type does not match');
  });

  test('uses short-lived stream tickets and resumes from the last SSE id', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ticket: 'ticket-1', expiresAt: 'later' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ticket: 'ticket-2', expiresAt: 'later' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const api = await import('../../src/lib/api.js');
    api.setServerUrl('https://example.test');
    api.setApiKey('must-not-enter-url');
    const events: SessionEvent[] = [];

    const unsubscribe = await api.subscribeSession('session/one', (event) => events.push(event));
    const first = FakeEventSource.instances[0];
    expect(first.url).toContain('/api/agent-sessions/session%2Fone/stream?stream_ticket=ticket-1');
    expect(first.url).not.toContain('must-not-enter-url');
    expect(first.options).toEqual({ withCredentials: true });

    first.onopen?.(new Event('open'));
    first.onmessage?.({ data: JSON.stringify({ type: 'message_assistant', data: { content: 'ok' } }), lastEventId: '42' } as MessageEvent<string>);
    expect(events[0]).toMatchObject({ type: 'message_assistant', seq: 42 });

    first.onerror?.(new Event('error'));
    expect(first.closed).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(2));
    expect(FakeEventSource.instances[1].url).toContain('stream_ticket=ticket-2');
    expect(FakeEventSource.instances[1].url).toContain('last_event_id=42');

    unsubscribe();
    expect(FakeEventSource.instances[1].closed).toBe(true);
  });
  test('a stream whose first ticket request fails is retried, not given up', async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ticket: 'ticket-1', expiresAt: 'later' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const api = await import('../../src/lib/api.js');
    api.setServerUrl('https://example.test');
    const onError = vi.fn();

    const unsubscribe = await api.subscribeSession('s1', () => {}, onError);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(FakeEventSource.instances).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1000);
    await vi.waitFor(() => expect(FakeEventSource.instances).toHaveLength(1));
    expect(FakeEventSource.instances[0].url).toContain('stream_ticket=ticket-1');
    unsubscribe();
  });

  test('a stream that will not open because its session is gone is not asked for again', async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>(async (url) =>
      String(url).endsWith('/api/stream-tickets')
        ? new Response(JSON.stringify({ ticket: 't', expiresAt: 'later' }), { status: 200 })
        : new Response(JSON.stringify({ error: 'Session not found' }), { status: 404 }));
    vi.stubGlobal('fetch', fetchMock);
    const api = await import('../../src/lib/api.js');
    api.setServerUrl('https://example.test');

    await api.subscribeSession('deleted', () => {});
    FakeEventSource.instances[0].onerror?.(new Event('error'));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    // The ticket, then the one probe that read the 404 (with its own ticket).
    expect(fetchMock.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      '/api/stream-tickets', '/api/stream-tickets', '/api/agent-sessions/deleted/stream',
    ]);
  });

  test('clears a field with null, ends a workflow editor with keepalive, and throws a refused compaction', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/compact')) return new Response(JSON.stringify({ ok: false, message: 'A turn is running.' }), { status: 409 });
      return new Response(JSON.stringify({ connection: { id: 'c1' } }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const api = await import('../../src/lib/api.js');
    api.setServerUrl('http://server.test');

    await api.updateConnection('c1', { baseUrl: null, model: 'm' });
    expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual({ baseUrl: null, model: 'm' });
    await api.deleteWorkflowEditor('e1', { keepalive: true });
    expect(fetchMock.mock.calls.at(-1)?.[1]).toMatchObject({ method: 'DELETE', keepalive: true });
    await expect(api.compactSession('s1')).rejects.toMatchObject({ name: 'ApiError', status: 409, message: 'A turn is running.' });
  });

  test('keeps the chosen server and a typed key under their storage keys', async () => {
    const api = await import('../../src/lib/api.js');
    expect(api.getStoredServerUrl()).toBeNull();
    api.setServerUrl('http://192.0.2.10:4040');
    expect(localStorage.getItem(api.SERVER_URL_STORAGE_KEY)).toBe('http://192.0.2.10:4040');
    expect(api.getStoredServerUrl()).toBe('http://192.0.2.10:4040');
    api.storeApiKey('typed-key');
    expect(localStorage.getItem(api.API_KEY_STORAGE_KEY)).toBe('typed-key');
    api.clearStoredApiKey();
    expect(localStorage.getItem(api.API_KEY_STORAGE_KEY)).toBeNull();
  });

  test('reads a CLI connection\'s status, drives its sign-in, and changes a chat\'s model and effort alone', async () => {
    const login = { id: 'l 1', provider: 'codex', state: 'waiting', startedAt: '2026-11-15T10:00:00.000Z' };
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      const url = String(input);
      const body = url.includes('/agent/login') ? { login }
        : url.includes('/agent') ? { auth: { provider: 'codex', binary: { found: true }, authenticated: true, checkedAt: '' } }
        : { ok: true, model: 'm', effort: 'high', continued: false };
      return new Response(JSON.stringify(body), { status: init?.method === 'POST' ? 202 : 200, headers: { 'content-type': 'application/json' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    const api = await import('../../src/lib/api.js');
    api.setServerUrl('http://server.test');
    const sent = () => { const [url, init] = fetchMock.mock.calls.at(-1)!; return { url: String(url), method: init?.method ?? 'GET', body: init?.body }; };

    expect((await api.getAgentStatus('my cx')).auth.authenticated).toBe(true);
    expect(sent()).toMatchObject({ url: 'http://server.test/api/connections/my%20cx/agent', method: 'GET' });
    await api.getAgentStatus('cx', { usage: true });
    expect(sent().url).toBe('http://server.test/api/connections/cx/agent?usage=1');
    expect(await api.startAgentLogin('cx')).toEqual(login);
    expect(sent()).toMatchObject({ url: 'http://server.test/api/connections/cx/agent/login', method: 'POST' });
    expect(await api.getAgentLogin('cx', 'l 1')).toEqual(login);
    expect(sent()).toMatchObject({ url: 'http://server.test/api/connections/cx/agent/login/l%201', method: 'GET' });
    expect(await api.cancelAgentLogin('cx', 'l 1')).toEqual(login);
    expect(sent()).toMatchObject({ url: 'http://server.test/api/connections/cx/agent/login/l%201', method: 'DELETE' });

    await api.switchSessionConnection('s1', undefined, { model: 'm', effort: 'high' });
    expect(sent()).toMatchObject({ url: 'http://server.test/api/agent-sessions/s1/connection', method: 'PATCH', body: JSON.stringify({ model: 'm', effort: 'high' }) });
    // null is sent: it puts the model or the effort back to its default; a key left out is unchanged.
    await api.switchSessionConnection('s1', undefined, { model: null, effort: null });
    expect(sent().body).toBe(JSON.stringify({ model: null, effort: null }));
    await api.switchSessionConnection('s1', undefined, { effort: null });
    expect(sent().body).toBe(JSON.stringify({ effort: null }));
    await api.switchSessionConnection('s1', 'other', { note: 'why' });
    expect(sent().body).toBe(JSON.stringify({ connectionId: 'other', note: 'why' }));
  });
});
