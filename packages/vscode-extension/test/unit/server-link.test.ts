/**
 * The link's key lookup and reconnects: a settings change during a connect
 * attempt, a SecretStorage lookup that answers at once, and a stored key the
 * server rejects while another source holds a good one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

import { ServerLink } from '../../src/server-link';

const settings: Record<string, string> = {};
let configListener: ((e: { affectsConfiguration: (key: string) => boolean }) => void) | undefined;
let secret: string | undefined;
const logged: string[] = [];

function context() {
  return {
    secrets: {
      get: vi.fn(async () => secret),
      store: vi.fn(async (_k: string, v: string) => { secret = v; }),
      delete: vi.fn(async () => { secret = undefined; }),
      onDidChange: () => ({ dispose: () => undefined }),
    },
  } as unknown as vscode.ExtensionContext;
}

/** A fetch that answers per base URL and key: `login` decides the login call, `/api/connections` always answers. */
function serverFetch(answer: (url: string, key: string) => Promise<Response> | Response) {
  return vi.fn(async (url: string | URL, init?: RequestInit) => {
    const key = (init?.headers as Record<string, string> | undefined)?.['x-api-key'] ?? '';
    return answer(String(url), key);
  });
}

const ok = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

beforeEach(() => {
  for (const k of Object.keys(settings)) delete settings[k];
  secret = undefined;
  logged.length = 0;
  delete process.env.SYNDATIS_API_KEY;
  vi.spyOn(vscode.window, 'createStatusBarItem').mockReturnValue({ show: () => undefined, dispose: () => undefined } as never);
  vi.spyOn(vscode.workspace, 'getConfiguration').mockReturnValue({ get: (key: string) => settings[key] } as never);
  vi.spyOn(vscode.workspace, 'onDidChangeConfiguration').mockImplementation(((listener: typeof configListener) => {
    configListener = listener;
    return { dispose: () => undefined };
  }) as never);
  vi.spyOn(vscode.commands, 'executeCommand').mockResolvedValue(undefined as never);
  vi.spyOn(vscode.window, 'createOutputChannel').mockReturnValue({
    info: (m: string) => logged.push(m),
    error: (m: string) => logged.push(`ERROR ${m}`),
    dispose: () => undefined,
  } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  delete process.env.SYNDATIS_API_KEY;
});

describe('ServerLink', () => {
  it('connects again when the server URL changes while an attempt is under way', async () => {
    settings.serverUrl = 'http://old.example.com';
    secret = 'k1';
    let releaseOld: (() => void) | undefined;
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    vi.stubGlobal('fetch', serverFetch(async (url) => {
      if (url.startsWith('http://old.example.com')) await oldGate;
      return url.endsWith('/api/sessions') ? ok({ sessionId: 'x' }) : ok({ connections: [] });
    }));
    const link = new ServerLink(context());
    const first = link.connect();
    await vi.waitFor(() => expect(link.current.status).toBe('connecting'));

    settings.serverUrl = 'http://new.example.com';
    configListener?.({ affectsConfiguration: (key) => key === 'syndatis.serverUrl' });
    releaseOld?.();

    const state = await first;
    expect(state.status).toBe('connected');
    expect(link.client?.server).toBe('http://new.example.com');
    link.dispose();
  });

  it('does not log a SecretStorage timeout when the lookup answered', async () => {
    vi.useFakeTimers();
    const { initLog } = await import('../../src/log');
    initLog({ subscriptions: [] } as unknown as vscode.ExtensionContext);
    settings.serverUrl = 'http://srv.example.com';
    secret = 'k1';
    vi.stubGlobal('fetch', serverFetch((url) => (url.endsWith('/api/sessions') ? ok({ sessionId: 'x' }) : ok({ connections: [] }))));
    const link = new ServerLink(context());
    await link.connect();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(logged.filter((m) => m.includes('did not answer'))).toEqual([]);
    link.dispose();
  });

  it('falls back to SYNDATIS_API_KEY when the stored key is rejected', async () => {
    settings.serverUrl = 'http://srv.example.com';
    secret = 'stale';
    process.env.SYNDATIS_API_KEY = 'fresh';
    vi.stubGlobal('fetch', serverFetch((url, key) => {
      if (key !== 'fresh') return new Response(JSON.stringify({ error: 'Invalid API key' }), { status: 401 });
      return url.endsWith('/api/sessions') ? ok({ sessionId: 'x' }) : ok({ connections: [] });
    }));
    const link = new ServerLink(context());
    const state = await link.connect();
    expect(state.status).toBe('connected');
    link.dispose();
  });

  it('removes the stored key on Clear Stored API Key', async () => {
    secret = 'stale';
    vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Remove' as never);
    vi.spyOn(vscode.window, 'showInformationMessage').mockResolvedValue(undefined as never);
    const ctx = context();
    const link = new ServerLink(ctx);
    await link.clearApiKey();
    expect(ctx.secrets.delete).toHaveBeenCalledWith('syndatis.apiKey');
    link.dispose();
  });
});
