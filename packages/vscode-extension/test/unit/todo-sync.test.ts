/**
 * The host-side TODO follower: subscribed before the snapshot that counts,
 * reloading on a newer revision only, and on every (re)connection.
 */
import { describe, expect, it, vi } from 'vitest';

import type { TodoInvalidation, TodoSnapshot } from '../../src/api/todo-types';
import { TodoSync, shownTodoList, type TodoSyncState, type TodoTransport } from '../../src/todo/todo-sync';

import { element, snapshot } from './todo-fixtures';

function harness(first: TodoSnapshot) {
  let current = first;
  const opened: Array<{ lists: string[]; onChange: (c: TodoInvalidation) => void; onOpen: () => void }> = [];
  const transport: TodoTransport = {
    snapshot: vi.fn(async () => current),
    list: vi.fn(async (address: string) => snapshot([element('w')], { list: address, scope: 'task', rev: 7 })),
    subscribe: vi.fn(async (lists, onChange, handlers) => {
      opened.push({ lists, onChange, onOpen: handlers.onOpen });
      return () => undefined;
    }),
  };
  const states: TodoSyncState[] = [];
  const sync = new TodoSync('s1', transport, (s) => states.push(s));
  return {
    sync,
    transport,
    opened,
    states,
    serve: (next: TodoSnapshot) => {
      current = next;
    },
    last: () => states[states.length - 1],
  };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

describe('TodoSync', () => {
  it('loads the session’s list and follows every list the server names', async () => {
    const h = harness(
      snapshot([element('a')], {
        scopes: [
          { scope: 'session', list: 'session:s1', rev: 1, open: 1, total: 1 },
          { scope: 'task', list: 'task:p:t', rev: 4, open: 0, total: 0 },
        ],
      }),
    );
    h.sync.start();
    await flush();
    expect(h.last().snapshot?.elements).toHaveLength(1);
    expect(h.opened).toHaveLength(1);
    expect(h.opened[0].lists).toEqual(['session:s1', 'task:p:t']);
    h.sync.stop();
  });

  it('reloads on a newer revision and ignores one it already holds', async () => {
    const h = harness(snapshot([element('a')], { rev: 3 }));
    h.sync.start();
    await flush();
    const calls = vi.mocked(h.transport.snapshot).mock.calls.length;
    h.opened[0].onChange({ list: 'session:s1', rev: 3 });
    await flush();
    expect(vi.mocked(h.transport.snapshot).mock.calls.length).toBe(calls);
    h.serve(snapshot([element('a'), element('b')], { rev: 4 }));
    h.opened[0].onChange({ list: 'session:s1', rev: 4 });
    await flush();
    expect(h.last().snapshot?.rev).toBe(4);
    expect(h.last().snapshot?.elements).toHaveLength(2);
    h.sync.stop();
  });

  it('loads again on every connection of the stream', async () => {
    const h = harness(snapshot([element('a')]));
    h.sync.start();
    await flush();
    const calls = vi.mocked(h.transport.snapshot).mock.calls.length;
    h.opened[0].onOpen();
    await flush();
    expect(vi.mocked(h.transport.snapshot).mock.calls.length).toBe(calls + 1);
    h.sync.stop();
  });

  it('reads a wider list only while it is on display', async () => {
    const h = harness(
      snapshot([element('a')], {
        scopes: [
          { scope: 'session', list: 'session:s1', rev: 1, open: 1, total: 1 },
          { scope: 'task', list: 'task:p:t', rev: 7, open: 1, total: 1 },
        ],
      }),
    );
    h.sync.start();
    await flush();
    h.sync.select('task');
    await flush();
    expect(h.transport.list).toHaveBeenCalledWith('task:p:t');
    expect(shownTodoList(h.last())?.list).toBe('task:p:t');
    h.sync.select('session');
    expect(h.last().wider).toBeUndefined();
    h.sync.stop();
  });

  it('marks a server without TODO routes unavailable and stops asking', async () => {
    const h = harness(snapshot([]));
    vi.mocked(h.transport.snapshot).mockRejectedValueOnce(Object.assign(new Error('Not Found'), { status: 404 }));
    h.sync.start();
    await flush();
    expect(h.last()).toMatchObject({ unavailable: true, loading: false });
    expect(h.opened).toHaveLength(0);
    h.sync.stop();
  });
});
