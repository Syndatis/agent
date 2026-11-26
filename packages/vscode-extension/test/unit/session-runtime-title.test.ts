import { describe, expect, it, vi } from 'vitest';

import { SessionRuntime } from '../../src/panels/session-runtime';

import { fakeLink } from './fake-link';

/**
 * A chat is titled after its first turn, by an event on its stream. A
 * session opened in its own window before that kept the generic tab title
 * for good: the host set the title from the snapshot once and never looked
 * at the stream.
 */
function harness(snapshot: Record<string, unknown>) {
  let onEvent: ((e: unknown) => void) | undefined;
  const client = {
    getSession: vi.fn().mockResolvedValue({ id: 's1', type: 'chat', status: 'idle', ...snapshot }),
    subscribeSession: vi.fn((_id: string, cb: (e: unknown) => void) => {
      onEvent = cb;
      return { close: vi.fn() };
    }),
  };
  const webview = {
    options: {},
    html: '',
    cspSource: 'vscode-resource:',
    asWebviewUri: (u: unknown) => u,
    postMessage: vi.fn(() => Promise.resolve(true)),
    onDidReceiveMessage: vi.fn(() => ({ dispose: vi.fn() })),
  } as any;
  const runtime = new SessionRuntime(fakeLink(client) as any, { path: '/ext' } as any, 's1');
  const titles: string[] = [];
  runtime.onDidChangeTitle((t) => titles.push(t));
  runtime.bind(webview);
  const settled = async () => {
    await Promise.resolve();
    await Promise.resolve();
  };
  return { runtime, titles, emit: (e: unknown) => onEvent?.(e), settled };
}

describe('SessionRuntime title', () => {
  it('takes a title assigned mid-session and tells its host', async () => {
    const h = harness({});
    await h.settled();
    expect(h.runtime.title).toBe('Chat');
    h.emit({ type: 'title_updated', seq: 1, data: { title: '  Refactor the parser  ' } });
    expect(h.runtime.title).toBe('Refactor the parser');
    expect(h.titles).toEqual(['Refactor the parser']);
  });

  it('ignores an empty title', async () => {
    const h = harness({ title: 'Kept' });
    await h.settled();
    h.emit({ type: 'title_updated', seq: 1, data: { title: '   ' } });
    expect(h.runtime.title).toBe('Kept');
    expect(h.titles).toEqual([]);
  });
});
