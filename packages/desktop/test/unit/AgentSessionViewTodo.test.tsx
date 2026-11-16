/**
 * @vitest-environment jsdom
 *
 * The TODO panel inside the session window, on the real hooks: what it shows
 * as the list goes from empty to its first element, that an explicit hide
 * holds, and what makes it reload: the list's own invalidation stream, a
 * `todo_*` call finishing in the session stream, window focus, and time.
 *
 * `lib/api` is mocked: the snapshot is whatever `serverList` holds, and the
 * invalidation stream is driven by hand. The wire itself (EventSource, the
 * stream ticket) is not exercised here.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TodoInvalidation, TodoSnapshot } from '../../src/lib/api';

import { element, PROJECT_LIST, scopeEntries, snapshot, TASK_LIST, todoId } from './todoFixtures';

if (typeof globalThis.ResizeObserver === 'undefined') {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

/** What the server would answer now. */
let serverList: TodoSnapshot = snapshot([], { rev: 0 });
const snapshotSpy = vi.fn(async (_sessionId: string) => serverList);
const order: string[] = [];
/** What the server would answer for a wider list, by its address. */
let serverLists: Record<string, TodoSnapshot> = {};
const listSpy = vi.fn(async (list: string) => serverLists[list]);
let todoStream: { list: string[]; onChange: (change: TodoInvalidation) => void; onOpen: () => void } | null = null;
let pushEvent: ((e: { type: string; data: unknown }) => void) | null = null;

vi.mock('../../src/lib/api', () => ({
  DELIVERABLES_DIR: '.synagent/deliverables',
  getTodoSnapshot: (sessionId: string) => {
    order.push('snapshot');
    return snapshotSpy(sessionId);
  },
  getTodoListSnapshot: (list: string) => {
    order.push(`list ${list}`);
    return listSpy(list);
  },
  subscribeTodoList: async (
    list: string | string[],
    onChange: (change: TodoInvalidation) => void,
    handlers: { onOpen?: () => void },
  ) => {
    const lists = Array.isArray(list) ? list : [list];
    order.push(`subscribe ${lists.join(',')}`);
    todoStream = { list: lists, onChange, onOpen: () => handlers.onOpen?.() };
    // The connection opens after the subscription is made, as an EventSource's does.
    void Promise.resolve().then(() => handlers.onOpen?.());
    return () => {
      todoStream = null;
    };
  },
  getRunEvents: async () => ({ events: [], omitted: 0 }),
  getSessionEvent: async () => ({ seq: 0, event: { type: '', data: {} } }),
  sendSessionMessage: async () => undefined,
  interruptSession: async () => undefined,
  subscribeSession: vi.fn(async (_id: string, onEvent: (e: { type: string; data: unknown }) => void) => {
    pushEvent = onEvent;
    onEvent({ type: 'replay_complete', data: {} });
    return () => {
      pushEvent = null;
    };
  }),
}));

/* eslint-disable import-x/order -- deferred until after vi.mock('../../src/lib/api') so the component picks up the mocked api. */
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';

import AgentSessionView from '../../src/components/AgentSessionView';
import { STALE_CHECK_MS, useTodoList } from '../../src/hooks/useTodoList';
import { TODO_PANEL_STORAGE_KEY } from '../../src/hooks/useTodoPanel';
/* eslint-enable import-x/order */

const parser = element(1, 'Rewrite the parser');

const chat = {
  id: 's1', type: 'chat' as const, status: 'idle' as const,
  createdAt: '2026-11-15T00:00:00.000Z', updatedAt: '2026-11-15T00:00:00.000Z', title: 'Plan the importer', messages: [],
};

/** Mount the session window and wait until the list has been loaded with the stream open. */
async function mount() {
  render(<AgentSessionView sessionId="s1" session={chat} />);
  await waitFor(() => expect(order).toEqual(['snapshot', 'subscribe session:s1', 'snapshot']));
  await act(async () => {
    await Promise.resolve();
  });
}

/** Let a debounced reload (150 ms) run, or prove none was scheduled. */
const pause = (ms = 260) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

beforeEach(() => {
  serverList = snapshot([], { rev: 0 });
  serverLists = {};
  snapshotSpy.mockClear();
  listSpy.mockClear();
  order.length = 0;
  todoStream = null;
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  pushEvent = null;
});

describe('AgentSessionView: the TODO panel', () => {
  it('asks by session, opens the stream on the list the server named, then loads again', async () => {
    await mount();
    expect(snapshotSpy).toHaveBeenCalledWith('s1');
    // Subscribed before the snapshot it keeps: the load after the stream opened.
    expect(order).toEqual(['snapshot', 'subscribe session:s1', 'snapshot']);
    expect(todoStream?.list).toEqual(['session:s1']);
  });

  it('is a rail while the list is empty and opens when the stream announces the first element', async () => {
    await mount();
    expect(screen.getByTestId('todo-rail')).toBeTruthy();
    expect(screen.queryByTestId('todo-panel')).toBeNull();
    expect(screen.getByRole('button', { name: 'Hide TODO' })).toBeTruthy();

    // The opening line of the stream repeats the revision already held: nothing to load.
    const before = snapshotSpy.mock.calls.length;
    await act(async () => { todoStream!.onChange({ list: 'session:s1', rev: 0 }); });
    expect(snapshotSpy.mock.calls.length).toBe(before);

    serverList = snapshot([parser], { rev: 1 });
    await act(async () => { todoStream!.onChange({ list: 'session:s1', rev: 1 }); });
    await waitFor(() => expect(screen.getByTestId('todo-panel')).toBeTruthy());
    expect(snapshotSpy.mock.calls.length).toBe(before + 1);
    expect(screen.queryByTestId('todo-rail')).toBeNull();
    expect(screen.getByTestId('todo-panel').textContent).toContain('Rewrite the parser');

    // A frame older than what is held is dropped.
    await act(async () => { todoStream!.onChange({ list: 'session:s1', rev: 1 }); });
    await act(async () => { todoStream!.onChange({ list: 'session:s1', rev: 0 }); });
    expect(snapshotSpy.mock.calls.length).toBe(before + 1);
  });

  it('stays hidden when a delegate adds the first element, and shows it only when asked', async () => {
    localStorage.setItem(TODO_PANEL_STORAGE_KEY, 'hidden');
    await mount();
    expect(screen.queryByTestId('todo-rail')).toBeNull();
    expect(screen.getByRole('button', { name: 'Show TODO' })).toBeTruthy();

    serverList = snapshot([parser, element(2, 'Cover the parser with tests')], { rev: 2 });
    await act(async () => { todoStream!.onChange({ list: 'session:s1', rev: 2 }); });
    // The list was loaded, and the top bar counts it, but the panel stays away.
    const show = await screen.findByRole('button', { name: 'Show TODO (2)' });
    expect(screen.queryByTestId('todo-panel')).toBeNull();
    expect(screen.queryByTestId('todo-rail')).toBeNull();
    expect(localStorage.getItem(TODO_PANEL_STORAGE_KEY)).toBe('hidden');

    fireEvent.click(show);
    expect(screen.getByTestId('todo-panel').textContent).toContain('Cover the parser with tests');
    expect(localStorage.getItem(TODO_PANEL_STORAGE_KEY)).toBe('open');
    fireEvent.click(screen.getByRole('button', { name: 'Hide TODO' }));
    expect(screen.queryByTestId('todo-panel')).toBeNull();
  });

  it('reloads the list when a todo_* call finishes in the session stream, and not for other tools', async () => {
    await mount();
    const before = snapshotSpy.mock.calls.length;

    // Another tool finishing says nothing about the list.
    await act(async () => { pushEvent!({ type: 'tool_call', data: { id: 'r1', name: 'fs_read', arguments: { path: 'a.ts' } } }); });
    await act(async () => { pushEvent!({ type: 'tool_result', data: { id: 'r1', name: 'fs_read', result: 'x' } }); });
    // A TODO call that has only started says nothing yet either.
    await act(async () => {
      pushEvent!({ type: 'tool_call', data: { id: 't1', name: 'todo_add', arguments: { receipt: 'r', items: [{ title: 'Rewrite the parser' }] } } });
    });
    await pause();
    expect(snapshotSpy.mock.calls.length).toBe(before);

    serverList = snapshot([parser], { rev: 1 });
    await act(async () => {
      pushEvent!({
        type: 'tool_result',
        data: { id: 't1', result: JSON.stringify({ ok: true, list: 'session:s1', rev: 1, replayed: false, added: [{ id: parser.id, title: parser.title }], changed: [], warnings: [] }) },
      });
    });
    await waitFor(() => expect(snapshotSpy.mock.calls.length).toBe(before + 1));
    await waitFor(() => expect(screen.getByTestId('todo-panel').textContent).toContain('Rewrite the parser'));
  });

  it('reloads for a delegate’s TODO call too, whichever door it came through, once per burst', async () => {
    await mount();
    const before = snapshotSpy.mock.calls.length;
    await act(async () => {
      // A persona subagent, then Claude Code over the bridge (its result carries no tool name).
      pushEvent!({ type: 'subagent_started', data: { personaId: 'coder', personaName: 'Coder', runId: 'run-1' } });
      pushEvent!({ type: 'subagent_tool_call', data: { personaId: 'coder', runId: 'run-1', id: 'a1', name: 'todo_update', arguments: { receipt: 'r', changes: [{ ref: 'Rewrite the parser', status: 'in_progress' }] } } });
      pushEvent!({ type: 'subagent_tool_result', data: { personaId: 'coder', runId: 'run-1', id: 'a1', result: '{"ok":true}' } });
      pushEvent!({ type: 'tool_call', data: { id: 'b1', name: 'mcp__syndatis_knowledge__todo_list', arguments: {} } });
      pushEvent!({ type: 'tool_result', data: { id: 'b1', result: [{ type: 'text', text: '{"ok":true}' }] } });
      // Codex: the finished item names the tool itself.
      pushEvent!({ type: 'tool_result', data: { id: 'c1', name: 'mcp_tool_call', result: { type: 'mcp_tool_call', tool: 'todo_add', status: 'completed' } } });
    });
    await pause();
    expect(snapshotSpy.mock.calls.length).toBe(before + 1);
  });

  it('labels a TODO call in the transcript by the element’s title, never its id', async () => {
    serverList = snapshot([parser], { rev: 1 });
    await mount();
    await act(async () => {
      pushEvent!({ type: 'tool_call', data: { id: 'u1', name: 'todo_update', arguments: { receipt: 'r', changes: [{ ref: parser.id, status: 'finished', outcome: 'Merged' }] } } });
    });
    await act(async () => {
      pushEvent!({ type: 'tool_result', data: { id: 'u1', result: JSON.stringify({ ok: true, list: 'session:s1', rev: 2, replayed: false, added: [], changed: [parser.id], warnings: [] }) } });
    });
    const label = await screen.findByText('TODO: Rewrite the parser → finished');
    expect(label.getAttribute('title')).toBe('todo_update');
    // The id is in the call's raw arguments, which stay as the model wrote them, and nowhere in the label.
    expect(label.textContent).not.toMatch(/td_/);
    fireEvent.click(label);
    expect(screen.getByTestId('transcript').textContent).toContain(todoId(1));
  });

  it('labels an update made by id from the title its result acknowledged, when the panel does not hold the element', async () => {
    // The list on screen does not have this element (it was written by a delegate into another list).
    serverList = snapshot([parser], { rev: 1 });
    await mount();
    const other = todoId(77);
    await act(async () => {
      pushEvent!({ type: 'tool_call', data: { id: 'u2', name: 'todo_update', arguments: { receipt: 'r2', changes: [{ ref: other, status: 'in_progress' }] } } });
    });
    await act(async () => {
      pushEvent!({ type: 'tool_result', data: { id: 'u2', result: JSON.stringify({
        ok: true, list: 'session:s1', rev: 3, replayed: false, added: [], changed: [{ id: other, title: 'Cover the parser with tests' }], warnings: [],
      }) } });
    });
    const label = await screen.findByText('TODO: Cover the parser with tests → in progress');
    expect(label.textContent).not.toMatch(/td_/);
  });

  it('points at the archived task list the server names, on the rail and in the panel, until it is dismissed', async () => {
    const archive = '/work/parser/.synagent/tasks.json';
    serverList = snapshot([], { rev: 0, legacyTasks: { path: archive, entries: 35 } });
    await mount();
    // An empty list: the rail carries the way to the note.
    fireEvent.click(within(screen.getByTestId('todo-rail')).getByTestId('todo-rail-legacy'));
    expect(screen.getByTestId('todo-legacy-hint').textContent).toContain(archive);

    serverList = snapshot([parser], { rev: 1, legacyTasks: { path: archive, entries: 35 } });
    await act(async () => { todoStream!.onChange({ list: 'session:s1', rev: 1 }); });
    await waitFor(() => expect(screen.getByTestId('todo-panel')).toBeTruthy());
    expect(within(screen.getByTestId('todo-panel')).getByTestId('todo-legacy-hint').textContent).toContain('(35 entries)');
    fireEvent.click(screen.getByTestId('todo-legacy-dismiss'));
    expect(screen.queryByTestId('todo-legacy-hint')).toBeNull();

    // The next load names the file again: it stays dismissed.
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await pause(50);
    expect(screen.queryByTestId('todo-legacy-hint')).toBeNull();
    expect(screen.getByTestId('todo-panel').textContent).toContain('Rewrite the parser');
  });

  it('reloads on window focus, also at an unchanged revision', async () => {
    serverList = snapshot([element(1, 'Rewrite the parser', { status: 'in_progress' })], { rev: 3 });
    await mount();
    expect(screen.queryByTestId('todo-stale')).toBeNull();
    const before = snapshotSpy.mock.calls.length;
    // Two hours on, nothing was written: the revision is the same, the flag is new.
    serverList = snapshot(serverList.elements, { rev: 3, derived: { [todoId(1)]: { stale: true } } });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(screen.getByTestId('todo-stale')).toBeTruthy());
    expect(snapshotSpy.mock.calls.length).toBe(before + 1);
  });

  it('loads a fresh snapshot when the stream reconnects', async () => {
    await mount();
    const before = snapshotSpy.mock.calls.length;
    serverList = snapshot([parser], { rev: 0 });
    await act(async () => { todoStream!.onOpen(); });
    await waitFor(() => expect(screen.getByTestId('todo-panel')).toBeTruthy());
    expect(snapshotSpy.mock.calls.length).toBe(before + 1);
  });
});

describe('AgentSessionView: the task\'s and the project\'s list', () => {
  const selector = element(10, 'Ship the scope selector');
  const release = element(20, 'Release the panel');
  const ALL = `session:s1,${TASK_LIST},${PROJECT_LIST}`;
  const pressed = () => (['session', 'task', 'project'] as const).map((scope) => screen.getByTestId(`todo-scope-${scope}`).getAttribute('aria-pressed'));

  /** The server holds three lists, and names them in its answer for the session. */
  function serve(own = [parser], rev = 1) {
    serverLists = {
      [TASK_LIST]: snapshot([selector], { list: TASK_LIST, rev: 4 }),
      [PROJECT_LIST]: snapshot([release], { list: PROJECT_LIST, rev: 9 }),
    };
    const session = snapshot(own, { rev });
    serverList = { ...session, scopes: scopeEntries({ session, task: serverLists[TASK_LIST], project: serverLists[PROJECT_LIST] }) };
  }
  async function mountScoped() {
    render(<AgentSessionView sessionId="s1" session={chat} />);
    await waitFor(() => expect(order).toEqual(['snapshot', `subscribe ${ALL}`, 'snapshot']));
    await act(async () => { await Promise.resolve(); });
  }

  it('opens on the session\'s list, following the lists the server named on one stream', async () => {
    serve();
    await mountScoped();
    // The addresses subscribed to are the ones in the server's answer, as given.
    expect(todoStream?.list).toEqual(['session:s1', TASK_LIST, PROJECT_LIST]);
    expect(pressed()).toEqual(['true', 'false', 'false']);
    expect(screen.getByTestId('todo-scope-shown').textContent).toBe("Showing this session's list");
    expect(screen.getByTestId('todo-panel').textContent).toContain('Rewrite the parser');
    // Nothing was read by address: the wider lists are loaded only when chosen.
    expect(listSpy).not.toHaveBeenCalled();
  });

  it('shows the task\'s list when it is chosen, read by the address the server named, and goes back', async () => {
    serve();
    await mountScoped();
    fireEvent.click(screen.getByTestId('todo-scope-task'));
    await waitFor(() => expect(screen.getByTestId('todo-panel').textContent).toContain('Ship the scope selector'));
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenCalledWith(TASK_LIST);
    expect(pressed()).toEqual(['false', 'true', 'false']);
    expect(screen.getByTestId('todo-scope-shown').textContent).toContain('the list of the task Scope selector');
    expect(screen.getByTestId('todo-panel').textContent).not.toContain('Rewrite the parser');
    // The top bar still counts the session's own list.
    fireEvent.click(screen.getByRole('button', { name: 'Hide TODO' }));
    expect(screen.getByRole('button', { name: 'Show TODO (1)' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Show TODO (1)' }));

    // A newer revision of the list on display reloads it; the session's own did not move.
    serverLists[TASK_LIST] = snapshot([selector, element(11, 'Write the selector tests')], { list: TASK_LIST, rev: 5 });
    await act(async () => { todoStream!.onChange({ list: TASK_LIST, rev: 5 }); });
    await waitFor(() => expect(screen.getByTestId('todo-panel').textContent).toContain('Write the selector tests'));
    expect(screen.getByTestId('todo-counts').textContent).toBe('2 open of 2');

    fireEvent.click(screen.getByTestId('todo-scope-session'));
    expect(pressed()).toEqual(['true', 'false', 'false']);
    expect(screen.getByTestId('todo-panel').textContent).toContain('Rewrite the parser');
    expect(screen.getByTestId('todo-panel').textContent).not.toContain('Ship the scope selector');
  });

  it('reaches the wider lists from the rail while the session\'s own list is empty', async () => {
    serve([], 0);
    await mountScoped();
    expect(screen.getByTestId('todo-rail')).toBeTruthy();
    fireEvent.click(screen.getByTestId('todo-rail-scope-project'));
    await waitFor(() => expect(screen.getByTestId('todo-panel').textContent).toContain('Release the panel'));
    expect(listSpy).toHaveBeenCalledWith(PROJECT_LIST);
    expect(pressed()).toEqual(['false', 'false', 'true']);
    fireEvent.click(screen.getByTestId('todo-scope-session'));
    expect(screen.getByTestId('todo-rail')).toBeTruthy();
  });

  it('starts on the session\'s list again in a new window: the choice is not stored', async () => {
    serve();
    await mountScoped();
    fireEvent.click(screen.getByTestId('todo-scope-project'));
    await waitFor(() => expect(pressed()).toEqual(['false', 'false', 'true']));
    await waitFor(() => expect(screen.getByTestId('todo-panel').textContent).toContain('Release the panel'));
    expect(localStorage.length).toBe(0);

    cleanup();
    order.length = 0;
    listSpy.mockClear();
    await mountScoped();
    expect(pressed()).toEqual(['true', 'false', 'false']);
    expect(screen.getByTestId('todo-panel').textContent).toContain('Rewrite the parser');
    expect(listSpy).not.toHaveBeenCalled();
    // Hiding still writes its one key, and only that.
    fireEvent.click(screen.getByRole('button', { name: 'Hide TODO' }));
    expect(Object.keys(localStorage)).toEqual([TODO_PANEL_STORAGE_KEY]);
  });

  it('labels a TODO call from the list it named, and gives an id no title from another list', async () => {
    serve();
    await mountScoped();
    const result = (list: string, id: string) => JSON.stringify({ ok: true, list, rev: 6, replayed: false, added: [], changed: [id], warnings: [] });
    const call = async (id: string, args: Record<string, unknown>, list: string, changed: string) => {
      await act(async () => { pushEvent!({ type: 'tool_call', data: { id, name: 'todo_update', arguments: args } }); });
      await act(async () => { pushEvent!({ type: 'tool_result', data: { id, result: result(list, changed) } }); });
    };
    // The task's list is not on display, so it is not loaded: a call on it by id has no title to show.
    await call('u1', { list: TASK_LIST, receipt: 'r1', changes: [{ ref: selector.id, status: 'in_progress' }] }, TASK_LIST, selector.id);
    expect(await screen.findByText('Update a TODO element → in progress')).toBeTruthy();

    fireEvent.click(screen.getByTestId('todo-scope-task'));
    await waitFor(() => expect(screen.getByTestId('todo-panel').textContent).toContain('Ship the scope selector'));
    // Loaded now: the same call reads by title, from the list it named.
    expect(await screen.findByText('TODO: Ship the scope selector → in progress')).toBeTruthy();
    // A call on the session's own list that carries the task element's id gets no title:
    // the id is in a list that is loaded, but not in the list the call was about.
    await call('u2', { receipt: 'r2', changes: [{ ref: selector.id, status: 'finished' }] }, 'session:s1', selector.id);
    expect(await screen.findByText('Update a TODO element → finished')).toBeTruthy();
    // And the other way round: the session's element named in a call on the task's list.
    await call('u3', { list: TASK_LIST, receipt: 'r3', changes: [{ ref: parser.id, status: 'postponed' }] }, TASK_LIST, parser.id);
    expect(await screen.findByText('Update a TODO element → postponed')).toBeTruthy();
    // The session's own list still labels its own elements.
    await call('u4', { receipt: 'r4', changes: [{ ref: parser.id, status: 'finished' }] }, 'session:s1', parser.id);
    expect(await screen.findByText('TODO: Rewrite the parser → finished')).toBeTruthy();
    expect(screen.getByTestId('transcript').textContent).not.toMatch(/td_/);
  });
});

describe('useTodoList: stale moves with time', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reloads on a timer while an element is in progress, and not while none is', async () => {
    vi.useFakeTimers();
    serverList = snapshot([element(1, 'Rewrite the parser', { status: 'in_progress' })], { rev: 3 });
    const { result, unmount } = renderHook(() => useTodoList('s1'));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(result.current.state.snapshot?.rev).toBe(3);
    const before = snapshotSpy.mock.calls.length;

    await act(async () => { await vi.advanceTimersByTimeAsync(STALE_CHECK_MS - 1000); });
    expect(snapshotSpy.mock.calls.length).toBe(before);
    serverList = snapshot(serverList.elements, { rev: 3, derived: { [todoId(1)]: { stale: true } } });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(snapshotSpy.mock.calls.length).toBe(before + 1);
    expect(result.current.state.snapshot?.derived[todoId(1)]).toEqual({ stale: true });

    // Nothing in progress any more: the timer stops.
    serverList = snapshot([element(1, 'Rewrite the parser', { status: 'finished' })], { rev: 4 });
    await act(async () => { todoStream!.onChange({ list: 'session:s1', rev: 4 }); await vi.advanceTimersByTimeAsync(10); });
    const settled = snapshotSpy.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(STALE_CHECK_MS * 3); });
    expect(snapshotSpy.mock.calls.length).toBe(settled);
    unmount();
    expect(todoStream).toBeNull();
  });
});
