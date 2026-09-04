/**
 * Auth-handshake tests for the HTTP client.
 *
 * The server accepts a raw `x-api-key` header only when it matches the
 * process's SIDECAR_AUTH_TOKEN. Every other key — the ones in
 * api_keys.sqlite — is exchanged at POST /api/sessions for an express-session
 * cookie, and Node's fetch has no cookie jar. Forgetting to replay that
 * cookie makes login succeed and every later call 401, which is exactly the
 * failure these tests exist to prevent.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SyndatisClient } from '../../src/api/client';
import { ApiError } from '../../src/api/types';

const SIDECAR_TOKEN = 'sidecar-token';
const DB_KEY = 'db-backed-key';
const COOKIE = 'connect.sid=s%3Aabc.def';

interface Call {
  path: string;
  headers: Record<string, string>;
}

/**
 * Stand-in for the server's auth rules, faithful to `requireAuth` and the
 * `POST /api/sessions` handler.
 */
function installFakeServer(options: {
  sessionsValid?: () => boolean;
  omitSidecarCookie?: boolean;
} = {}): Call[] {
  const calls: Call[] = [];
  const sessionsValid = options.sessionsValid ?? (() => true);
  const issued = new Set<string>();

  vi.stubGlobal('fetch', async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    const headers = Object.fromEntries(
      Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [
        k.toLowerCase(),
        v,
      ]),
    );
    calls.push({ path, headers });

    const key = headers['x-api-key'];
    const cookie = headers['cookie'];

    if (path === '/api/sessions') {
      if (key !== SIDECAR_TOKEN && key !== DB_KEY) {
        return jsonResponse(401, { error: 'Invalid API key.' });
      }
      const sessionCookie = options.omitSidecarCookie && key === SIDECAR_TOKEN
        ? undefined
        : COOKIE;
      if (sessionCookie) issued.add(sessionCookie);
      return jsonResponse(201, { sessionId: 'abc', sessionCookie });
    }

    // The header alone authorises only the sidecar token.
    const viaHeader = key === SIDECAR_TOKEN;
    const viaCookie = cookie !== undefined && issued.has(cookie) && sessionsValid();
    if (!viaHeader && !viaCookie) {
      return jsonResponse(401, { error: 'Authentication required.' });
    }
    return jsonResponse(200, { connections: [{ id: 'c1', name: 'C', provider: 'openai' }] });
  });

  return calls;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('SyndatisClient auth', () => {
  it('replays the login cookie so a DB-backed key works past the handshake', async () => {
    const calls = installFakeServer();
    const client = new SyndatisClient({ baseUrl: 'http://server:4040', apiKey: DB_KEY });

    await expect(client.ping()).resolves.toBeUndefined();

    const connectionsCall = calls.find((c) => c.path === '/api/connections');
    expect(connectionsCall?.headers.cookie).toBe(COOKIE);
  });

  it('still works for a sidecar token, which needs no cookie', async () => {
    const calls = installFakeServer({ omitSidecarCookie: true });
    const client = new SyndatisClient({ baseUrl: 'http://server:4040', apiKey: SIDECAR_TOKEN });
    await expect(client.ping()).resolves.toBeUndefined();

    const connectionsCall = calls.find((c) => c.path === '/api/connections');
    expect(connectionsCall?.headers.cookie).toBeUndefined();
    expect(connectionsCall?.headers['x-api-key']).toBe(SIDECAR_TOKEN);
  });

  it('reports the server’s own message when the key is genuinely rejected', async () => {
    installFakeServer();
    const client = new SyndatisClient({ baseUrl: 'http://server:4040', apiKey: 'nonsense' });

    await expect(client.ping()).rejects.toMatchObject({
      status: 401,
      message: 'Invalid API key.',
    });
  });

  it('re-handshakes once when a restarted server invalidates the cookie', async () => {
    let sessionsAlive = true;
    const calls = installFakeServer({ sessionsValid: () => sessionsAlive });
    const client = new SyndatisClient({ baseUrl: 'http://server:4040', apiKey: DB_KEY });
    await client.ping();

    // Server restarts: the in-memory session store is gone, so the cookie we
    // hold stops being recognised until we log in again.
    sessionsAlive = false;
    const before = calls.length;
    const recover = client.getConnections();
    sessionsAlive = true;

    await expect(recover).resolves.toHaveLength(1);
    const since = calls.slice(before);
    expect(since.filter((c) => c.path === '/api/sessions')).toHaveLength(1);
    expect(since.filter((c) => c.path === '/api/connections')).toHaveLength(2);
  });

  it('surfaces an unreachable server as a status-0 ApiError', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed');
    });
    const onConnectionLost = vi.fn();
    const client = new SyndatisClient({
      baseUrl: 'http://nowhere:4040',
      apiKey: DB_KEY,
      onConnectionLost,
    });

    const err = await client.getConnections().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(0);
    expect((err as ApiError).message).toContain('http://nowhere:4040');
    expect(onConnectionLost).toHaveBeenCalledTimes(1);
  });
});
