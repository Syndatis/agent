/**
 * The session runtime's side of the parity features: it asks for the outline
 * replay, reads a closed run and a cut event on the webview's request, hands
 * the TODO state over with the seed, and runs only the session commands it
 * knows when the webview asks.
 */
import { describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';

import { SessionRuntime } from '../../src/panels/session-runtime';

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
  };
  const link = { client, current: { status: 'connected' } } as any;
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
    expect(h.client.subscribeSession).toHaveBeenCalledWith('s1', expect.any(Function), expect.any(Function), { outline: true });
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
});
