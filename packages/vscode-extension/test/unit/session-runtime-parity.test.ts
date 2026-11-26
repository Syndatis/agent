/**
 * The session runtime's side of the parity features: it asks for the outline
 * replay, reads a closed run and a cut event on the webview's request, hands
 * the TODO state over with the seed, and runs only the session commands it
 * knows when the webview asks.
 */
import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

import { SessionRuntime } from '../../src/panels/session-runtime';

import { fakeLink } from './fake-link';
import { element, snapshot } from './todo-fixtures';

function harness() {
  const client = {
    getSession: vi.fn().mockResolvedValue({ id: 's1', type: 'chat', status: 'idle', title: 'T' }),
    subscribeSession: vi.fn(() => ({ close: vi.fn() })),
    getRunEvents: vi.fn().mockResolvedValue({ events: [{ seq: 5, event: { type: 'subagent_message', data: {} } }], omitted: 2 }),
    getSessionEvent: vi.fn().mockRejectedValue(new Error('gone')),
    getTodoSnapshot: vi.fn().mockResolvedValue(snapshot([element('a')])),
    getTodoList: vi.fn(),
    subscribeTodoLists: vi.fn(() => ({ close: vi.fn() })),
    sendMessage: vi.fn().mockResolvedValue(undefined),
    cancelQueuedMessage: vi.fn().mockRejectedValueOnce(new Error('That message is no longer waiting')).mockResolvedValue(undefined),
  };
  const link = fakeLink(client) as any;
  const posted: any[] = [];
  let receive: ((msg: unknown) => Promise<void> | void) | undefined;
  const webview = {
    options: {},
    html: '',
    cspSource: 'vscode-resource:',
    asWebviewUri: (u: unknown) => u,
    postMessage: vi.fn((m: unknown) => {
      posted.push(m);
      return Promise.resolve(true);
    }),
    onDidReceiveMessage: vi.fn((cb: (msg: unknown) => void) => {
      receive = cb;
      return { dispose: vi.fn() };
    }),
  } as any;
  const runtime = new SessionRuntime(link, { path: '/ext' } as any, 's1');
  runtime.bind(webview);
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  return { runtime, client, posted, send: async (m: unknown) => { await receive?.(m); await settle(); }, settle };
}

describe('SessionRuntime parity', () => {
  it('subscribes with the outline replay', async () => {
    const h = harness();
    await h.settle();
    expect(h.client.subscribeSession).toHaveBeenCalledWith('s1', expect.any(Function), expect.any(Function), { outline: true, onGone: expect.any(Function) });
    h.runtime.dispose();
  });

  it('hands the TODO state over with the seed', async () => {
    const h = harness();
    await h.settle();
    h.posted.length = 0;
    await h.send({ type: 'ready' });
    expect(h.posted[0]).toMatchObject({ type: 'seed', todo: { snapshot: { elements: [{ id: 'a' }] } } });
    h.runtime.dispose();
  });

  it('reads a closed run’s steps, and reports a cut event it could not read', async () => {
    const h = harness();
    await h.settle();
    h.posted.length = 0;
    await h.send({ type: 'load-run', runId: 'r1', from: 3, to: 9 });
    expect(h.client.getRunEvents).toHaveBeenCalledWith('s1', 'r1', 3, 9);
    expect(h.posted).toContainEqual(expect.objectContaining({ type: 'run-loaded', runId: 'r1', omitted: 2 }));
    await h.send({ type: 'load-event', seq: 7 });
    expect(h.posted).toContainEqual({ type: 'event-failed', seq: 7, message: 'gone' });
    h.runtime.dispose();
  });

  it('sends a message to a busy chat the way the webview asked, and nothing it did not', async () => {
    const h = harness();
    await h.settle();
    await h.send({ type: 'send', content: 'steer this', attachments: [], delivery: 'steer' });
    await h.send({ type: 'send', content: 'queue this', attachments: [], delivery: 'queue' });
    await h.send({ type: 'send', content: 'plain', attachments: [], delivery: 'shout' });
    expect(h.client.sendMessage.mock.calls).toEqual([
      ['s1', 'steer this', [], undefined, 'steer'],
      ['s1', 'queue this', [], undefined, 'queue'],
      ['s1', 'plain', []],
    ]);
    h.runtime.dispose();
  });

  it('takes a waiting message back, warning when it was already delivered', async () => {
    const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockImplementation(async () => undefined);
    const h = harness();
    await h.settle();
    h.posted.length = 0;
    await h.send({ type: 'cancel-queued', id: 'q1' });
    await h.send({ type: 'cancel-queued', id: 'q2' });
    expect(h.client.cancelQueuedMessage.mock.calls).toEqual([['s1', 'q1'], ['s1', 'q2']]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('no longer waiting');
    // The composer is not touched: nothing was sent.
    expect(h.posted).not.toContainEqual(expect.objectContaining({ type: 'action-failed' }));
    warn.mockRestore();
    h.runtime.dispose();
  });

  it('runs the session commands it knows, with the webview’s goal, and no others', async () => {
    const execute = vi.fn().mockResolvedValue(undefined);
    (vscode.commands as any).executeCommand = execute;
    const h = harness();
    await h.settle();
    await h.send({ type: 'command', command: 'syndatis.session.goal', goal: null });
    await h.send({ type: 'command', command: 'workbench.action.terminal.new' });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith('syndatis.session.goal', 's1', { goal: null });
    h.runtime.dispose();
  });
  it('opens a deliverable link from a message on the address the editor reaches the server by', async () => {
    const h = harness();
    (h.client as any).linkUrl = (href: string) => `http://127.0.0.1:4040${href}`;
    const asExternalUri = vi.spyOn(vscode.env, 'asExternalUri').mockImplementation(async (uri: any) => ({ external: uri.toString() }) as any);
    const openExternal = vi.spyOn(vscode.env, 'openExternal').mockImplementation(async () => true);
    const path = '/api/deliverables/s1/Tok3nForTestsOnly0123456789abcde/clip.mp4';
    await h.send({ type: 'open-server-link', url: `http://lan-host:4040${path}` });
    expect(asExternalUri).toHaveBeenCalledTimes(1);
    expect(openExternal).toHaveBeenCalledWith({ external: `http://127.0.0.1:4040${path}` });

    // Anything else the webview might send this way is ignored.
    openExternal.mockClear();
    await h.send({ type: 'open-server-link', url: 'https://example.com/elsewhere' });
    expect(openExternal).not.toHaveBeenCalled();
    asExternalUri.mockRestore();
    openExternal.mockRestore();
    h.runtime.dispose();
  });
});
