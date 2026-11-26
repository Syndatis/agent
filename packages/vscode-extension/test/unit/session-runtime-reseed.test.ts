import { describe, expect, it, vi } from 'vitest';

import { SessionRuntime } from '../../src/panels/session-runtime';

import { fakeLink } from './fake-link';

/**
 * The host keeps a bounded copy of the event log to re-seed a rebuilt webview.
 * Once that copy has lost its head it must not be used: a 11k-event session
 * re-seeded from the last 2000 showed only its final delegation.
 */
function harness(eventCount: number) {
  const subscriptions: Array<{ close: ReturnType<typeof vi.fn>; onEvent: (e: unknown) => void }> = [];
  const client = {
    getSession: vi.fn().mockResolvedValue({ id: 's1', type: 'chat', status: 'idle', title: 'T' }),
    subscribeSession: vi.fn((_id: string, onEvent: (e: unknown) => void) => {
      const sub = { close: vi.fn(), onEvent };
      subscriptions.push(sub);
      return sub;
    }),
  };
  const link = fakeLink(client) as any;
  const posted: any[] = [];
  let receive: ((msg: unknown) => void) | undefined;
  const webview = {
    options: {},
    html: '',
    cspSource: 'vscode-resource:',
    asWebviewUri: (u: unknown) => u,
    postMessage: vi.fn((m: unknown) => { posted.push(m); return Promise.resolve(true); }),
    onDidReceiveMessage: vi.fn((cb: (msg: unknown) => void) => { receive = cb; return { dispose: vi.fn() }; }),
  } as any;
  const runtime = new SessionRuntime(link, { path: '/ext' } as any, 's1');
  runtime.bind(webview);
  const replay = async () => {
    await Promise.resolve(); // snapshot resolves, subscription opens
    await Promise.resolve();
    for (let i = 1; i <= eventCount; i++) subscriptions[0].onEvent({ type: 'progress', seq: i, data: {} });
  };
  return { runtime, client, subscriptions, posted, webview, ready: () => receive?.({ type: 'ready' }), replay };
}

describe('SessionRuntime re-seeding', () => {
  it('re-seeds a rebuilt webview from its own copy while that copy is complete', async () => {
    const h = harness(50);
    await h.replay();
    h.posted.length = 0;
    h.ready();
    expect(h.posted[0].type).toBe('seed');
    expect(h.posted[0].events).toHaveLength(50);
    expect(h.client.subscribeSession).toHaveBeenCalledTimes(1);
  });

  it('once the copy has lost its head, seeds the snapshot alone and replays from the server', async () => {
    const h = harness(2500);
    await h.replay();
    h.posted.length = 0;
    h.ready();
    expect(h.posted[0].type).toBe('seed');
    expect(h.posted[0].events).toEqual([]);
    // The old stream is closed and a fresh one opened: the server replays from #0.
    expect(h.subscriptions[0].close).toHaveBeenCalled();
    expect(h.client.subscribeSession).toHaveBeenCalledTimes(2);
    // Events on the new stream reach the webview as usual.
    h.subscriptions[1].onEvent({ type: 'progress', seq: 1, data: {} });
    expect(h.posted[1]).toMatchObject({ type: 'event', event: { seq: 1 } });
  });
});
