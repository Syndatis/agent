/** @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

/**
 * The desktop shell's login: the token it hands over can go stale (the tray
 * restarted the server it joined), and the server it started may not be
 * listening yet when the page first asks.
 */

const invoke = vi.fn<(command: string) => Promise<unknown>>();

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('desktop login through the Tauri shell', () => {
  beforeEach(() => {
    vi.resetModules();
    invoke.mockReset();
    vi.doMock('@tauri-apps/api/core', () => ({ invoke }));
    (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
  });

  afterEach(() => {
    delete (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.doUnmock('@tauri-apps/api/core');
    vi.unstubAllGlobals();
  });

  test('a refused shell token is read again from the shell and the login retried', async () => {
    let token = 'stale';
    invoke.mockImplementation(async (command) => {
      if (command === 'get_server_url') return 'http://127.0.0.1:4040';
      if (command === 'get_api_key') return token;
      if (command === 'refresh_server') {
        token = 'fresh';
        return { url: 'http://127.0.0.1:4040', authToken: 'fresh' };
      }
      throw new Error(`unexpected ${command}`);
    });
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
      const key = new Headers(init?.headers).get('x-api-key');
      return key === 'fresh' ? json({ sessionId: 's' }) : json({ error: 'Authentication required.' }, 401);
    });
    vi.stubGlobal('fetch', fetchMock);
    const api = await import('../../src/lib/api.js');

    await expect(api.ensureLoggedIn()).resolves.toBe(true);
    expect(invoke).toHaveBeenCalledWith('refresh_server');
    const keys = fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get('x-api-key'));
    expect(keys).toEqual(['stale', 'fresh']);
  });

  test('a token the shell cannot replace is reported, not retried for ever', async () => {
    invoke.mockImplementation(async (command) => {
      if (command === 'get_server_url') return 'http://127.0.0.1:4040';
      if (command === 'get_api_key') return 'stale';
      if (command === 'refresh_server') return { url: 'http://127.0.0.1:4040', authToken: 'stale' };
      throw new Error(`unexpected ${command}`);
    });
    const fetchMock = vi.fn<typeof fetch>(async () => json({ error: 'Authentication required.' }, 401));
    vi.stubGlobal('fetch', fetchMock);
    const api = await import('../../src/lib/api.js');

    await expect(api.ensureLoggedIn()).resolves.toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(api.getLastLoginError()).toBe('The server rejected this API key.');
  });

  test('waits for a sidecar that is not listening yet', async () => {
    invoke.mockImplementation(async (command) => {
      if (command === 'get_server_url') return 'http://127.0.0.1:5123';
      if (command === 'get_api_key') return 'launch-token';
      throw new Error(`unexpected ${command}`);
    });
    let calls = 0;
    const fetchMock = vi.fn<typeof fetch>(async () => {
      calls += 1;
      if (calls < 3) throw new TypeError('Failed to fetch');
      return json({ sessionId: 's' });
    });
    vi.stubGlobal('fetch', fetchMock);
    const api = await import('../../src/lib/api.js');

    await expect(api.ensureLoggedIn()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
