/**
 * A session surface recovers from a failed first load once the link comes
 * up, tells a rebuilt webview why it shows nothing, moves to the new client
 * when the link changes server, stops streaming a deleted session, and tells
 * the webview which send failed.
 */
import { describe, expect, it, vi } from 'vitest';

import { SessionRuntime } from '../../src/panels/session-runtime';

import { fakeLink } from './fake-link';
import { snapshot } from './todo-fixtures';

function webviewStub() {
  const posted: Array<{ type: string; [k: string]: unknown }> = [];
  let receive: ((msg: unknown) => void) | undefined;
  const webview = {
    options: {},
    html: '',
    cspSource: 'vscode-resource:',
    asWebviewUri: (u: unknown) => u,
    postMessage: vi.fn((m: { type: string }) => { posted.push(m); return Promise.resolve(true); }),
    onDidReceiveMessage: vi.fn((cb: (msg: unknown) => void) => { receive = cb; return { dispose: vi.fn() }; }),
  } as any;
  return { webview, posted, send: async (msg: unknown) => receive?.(msg) };
}

function clientStub(server = 'http://srv.example.com', key = 'k') {
  let gone: ((status: number) => void) | undefined;
  const client = {
    server,
    key,
    getSession: vi.fn().mockResolvedValue({ id: 's1', type: 'chat', status: 'idle', title: 'T' }),
    subscribeSession: vi.fn((_id: string, _onEvent: unknown, _onError: unknown, options: { onGone?: (status: number) => void }) => {
      gone = options?.onGone;
      return { close: vi.fn() };
    }),
    subscribeTodoLists: vi.fn(() => ({ close: vi.fn() })),
    getTodoSnapshot: vi.fn().mockResolvedValue(snapshot([])),
    listReflections: vi.fn().mockResolvedValue([]),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    sameServerAs: (other: { server: string; key: string }) => other.server === server && other.key === key,
  };
  return { client, gone: (status: number) => gone?.(status) };
}

const settle = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe('SessionRuntime recovery', () => {
  it('loads the session once the link comes up after a failed first load', async () => {
    const link = fakeLink(undefined);
    const runtime = new SessionRuntime(link as any, { path: '/ext' } as any, 's1');
    const first = webviewStub();
    runtime.bind(first.webview);
    await settle();
    expect(first.posted.map((m) => m.type)).toEqual(['fatal']);

    const { client } = clientStub();
    link.change('connected', client);
    await settle();
    expect(client.getSession).toHaveBeenCalledTimes(1);
    expect(client.subscribeSession).toHaveBeenCalledTimes(1);
    runtime.dispose();
  });

  it('tells a webview bound after the failure why it is empty, instead of showing "No messages yet."', async () => {
    const link = fakeLink(undefined);
    const runtime = new SessionRuntime(link as any, { path: '/ext' } as any, 's1');
    runtime.bind(webviewStub().webview);
    await settle();
    const second = webviewStub();
    runtime.bind(second.webview);
    await second.send({ type: 'ready' });
    expect(second.posted).toEqual([{ type: 'fatal', message: 'Not connected to a Syndatis server.' }]);
    runtime.dispose();
  });

  it('starts over on the new client when the link moves to another server, and keeps the stream on a reconnect to the same one', async () => {
    const old = clientStub('http://old.example.com');
    const link = fakeLink(old.client);
    const runtime = new SessionRuntime(link as any, { path: '/ext' } as any, 's1');
    runtime.bind(webviewStub().webview);
    await settle();
    expect(old.client.subscribeSession).toHaveBeenCalledTimes(1);

    const same = clientStub('http://old.example.com');
    link.change('connected', same.client);
    await settle();
    expect(same.client.getSession).not.toHaveBeenCalled();

    const moved = clientStub('http://new.example.com');
    link.change('connected', moved.client);
    await settle();
    const oldStream = old.client.subscribeSession.mock.results[0].value as { close: ReturnType<typeof vi.fn> };
    expect(oldStream.close).toHaveBeenCalled();
    expect(moved.client.getSession).toHaveBeenCalledTimes(1);
    expect(moved.client.subscribeSession).toHaveBeenCalledTimes(1);
    runtime.dispose();
  });

  it('stops streaming a session deleted elsewhere and says so', async () => {
    const { client, gone } = clientStub();
    const runtime = new SessionRuntime(fakeLink(client) as any, { path: '/ext' } as any, 's1');
    const view = webviewStub();
    runtime.bind(view.webview);
    await settle();
    gone(404);
    const stream = client.subscribeSession.mock.results[0].value as { close: ReturnType<typeof vi.fn> };
    expect(stream.close).toHaveBeenCalled();
    expect(view.posted.at(-1)).toEqual({ type: 'fatal', message: 'This session no longer exists on the server.' });
    runtime.dispose();
  });

  it('names the send that failed, so the webview can give its text back', async () => {
    const { client } = clientStub();
    client.sendMessage.mockRejectedValueOnce(new Error('busy'));
    const runtime = new SessionRuntime(fakeLink(client) as any, { path: '/ext' } as any, 's1');
    const view = webviewStub();
    runtime.bind(view.webview);
    await settle();
    const vscode = await import('vscode');
    const shown = vi.spyOn(vscode.window, 'showErrorMessage').mockResolvedValue(undefined as never);
    await view.send({ type: 'send', sendId: 'send-1', content: 'hello' });
    await settle();
    expect(view.posted.at(-1)).toEqual({ type: 'action-failed', message: 'busy', action: 'send', sendId: 'send-1' });
    expect(shown).toHaveBeenCalled();
    shown.mockRestore();
    runtime.dispose();
  });
});
