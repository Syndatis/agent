/**
 * The TODO list's data path: a snapshot carrying `rev`, and a stream of
 * `{list, rev}` invalidations with nothing to replay. The client has to be
 * subscribed before the snapshot it trusts is loaded, drop what is not newer,
 * load again on what is, and load again after every reconnect.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { TodoInvalidation, TodoSnapshot } from '../../src/lib/api';
import { legacyTodoTasks, RETRY_BASE_MS, RETRY_MAX_MS, TodoSync, type TodoSyncState, type TodoTransport } from '../../src/lib/todo-sync';

import { element, PROJECT_LIST, scopeEntries, snapshot, TASK_LIST } from './todoFixtures';

/** A transport whose snapshot answers and stream frames the test hands out one by one. */
function harness() {
  const log: string[] = [];
  const waiting: Array<{ resolve: (s: TodoSnapshot) => void; reject: (e: unknown) => void }> = [];
  const waitingLists: Array<{ resolve: (s: TodoSnapshot) => void; reject: (e: unknown) => void }> = [];
  let onChange: ((change: TodoInvalidation) => void) | undefined;
  let handlers: { onOpen: () => void; onError: (err: unknown) => void } | undefined;
  const transport: TodoTransport = {
    snapshot: (sessionId) => {
      log.push(`snapshot ${sessionId}`);
      return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
    },
    list: (address) => {
      log.push(`list ${address}`);
      return new Promise((resolve, reject) => waitingLists.push({ resolve, reject }));
    },
    // One connection for every list the server named; a single list reads as before.
    subscribe: async (lists, change, h) => {
      log.push(`subscribe ${lists.join(',')}`);
      onChange = change;
      handlers = h;
      return () => log.push(`end ${lists.join(',')}`);
    },
  };
  const states: TodoSyncState[] = [];
  const sync = new TodoSync('s1', transport, (state) => states.push(state));
  // Under fake timers nothing fires by itself: let what is due now run, and no more.
  const settle = (): Promise<void> => vi.isFakeTimers()
    ? vi.advanceTimersByTimeAsync(0).then(() => undefined)
    : new Promise<void>((resolve) => setTimeout(resolve, 0));
  return {
    sync, log, states,
    loads: () => log.filter((line) => line.startsWith('snapshot')).length,
    waiting: () => waiting.length,
    async answer(s: TodoSnapshot) { waiting.shift()!.resolve(s); await settle(); },
    async fail(err: unknown) { waiting.shift()!.reject(err); await settle(); },
    /** Answer the oldest request for a wider list (`/list?list=`). */
    async answerList(s: TodoSnapshot) { waitingLists.shift()!.resolve(s); await settle(); },
    async failList(err: unknown) { waitingLists.shift()!.reject(err); await settle(); },
    waitingLists: () => waitingLists.length,
    frame(rev: number, list = 'session:s1') { onChange?.({ list, rev }); },
    async open() { handlers!.onOpen(); await settle(); },
    /** Start, name the list, connect the stream, and land the snapshot loaded after it connected. */
    async ready(s: TodoSnapshot) {
      sync.start();
      await this.answer(s);
      await this.open();
      await this.answer(s);
    },
  };
}

const one = [element(1, 'Rewrite the parser')];

describe('TodoSync', () => {
  it('asks by session, subscribes to the list the server named, and loads the snapshot again once the stream is open', async () => {
    const h = harness();
    h.sync.start();
    expect(h.sync.current().loading).toBe(true);
    await h.answer(snapshot(one, { rev: 3 }));
    // The first load names the list; the stream is opened on that address, never one the client built.
    expect(h.log).toEqual(['snapshot s1', 'subscribe session:s1']);
    await h.open();
    // Subscribed first, then the snapshot that invalidations are judged against.
    expect(h.log).toEqual(['snapshot s1', 'subscribe session:s1', 'snapshot s1']);
    await h.answer(snapshot(one, { rev: 3 }));
    expect(h.sync.current()).toMatchObject({ loading: false, unavailable: false, snapshot: { rev: 3 } });
    expect(h.waiting()).toBe(0);
  });

  it('drops a frame at or below the snapshot revision and loads again on a newer one', async () => {
    const h = harness();
    await h.ready(snapshot(one, { rev: 5 }));
    const before = h.loads();
    h.frame(5); // the stream's opening line: the revision already held
    h.frame(4); // older than the snapshot
    h.frame(1);
    expect(h.loads()).toBe(before);
    h.frame(6);
    expect(h.loads()).toBe(before + 1);
    await h.answer(snapshot([...one, element(2, 'Cover the parser with tests')], { rev: 6 }));
    expect(h.sync.current().snapshot?.elements).toHaveLength(2);
    expect(h.waiting()).toBe(0);
  });

  it('holds a frame that arrives while a snapshot is loading and judges it against that snapshot', async () => {
    const h = harness();
    h.sync.start();
    await h.answer(snapshot(one, { rev: 2 }));
    await h.open(); // the second load is now in flight
    h.frame(2);
    h.frame(3);
    expect(h.loads()).toBe(2); // nothing started while one is in flight
    await h.answer(snapshot(one, { rev: 3 }));
    // The snapshot already covers revision 3: the held frames are dropped.
    expect(h.waiting()).toBe(0);
    expect(h.loads()).toBe(2);

    // The same race, with the snapshot read before the write the frame announced.
    h.frame(4);
    expect(h.loads()).toBe(3);
    h.frame(5);
    await h.answer(snapshot(one, { rev: 4 }));
    expect(h.loads()).toBe(4); // 5 is newer than what landed: one more load
    await h.answer(snapshot(one, { rev: 5 }));
    expect(h.waiting()).toBe(0);
    expect(h.sync.current().snapshot?.rev).toBe(5);
  });

  it('loads a fresh snapshot on every reconnect, even when the revision did not move', async () => {
    const h = harness();
    await h.ready(snapshot(one, { rev: 7 }));
    const before = h.loads();
    await h.open(); // the stream dropped and came back
    expect(h.loads()).toBe(before + 1);
    h.frame(7); // the new connection's opening line
    await h.answer(snapshot(one, { rev: 7 }));
    expect(h.loads()).toBe(before + 1);
    expect(h.waiting()).toBe(0);
  });

  it('replaces the snapshot on refresh at the same revision, because stale changes with time alone', async () => {
    const h = harness();
    const working = [element(1, 'Rewrite the parser', { status: 'in_progress' })];
    await h.ready(snapshot(working, { rev: 9 }));
    expect(h.sync.current().snapshot?.derived).toEqual({});
    h.sync.refresh();
    await h.answer(snapshot(working, { rev: 9, derived: { [working[0].id]: { stale: true } } }));
    expect(h.sync.current().snapshot?.rev).toBe(9);
    expect(h.sync.current().snapshot?.derived[working[0].id]).toEqual({ stale: true });
  });

  it('folds refreshes made during a load into one load after it', async () => {
    const h = harness();
    await h.ready(snapshot(one, { rev: 1 }));
    const before = h.loads();
    h.sync.refresh();
    h.sync.refresh();
    h.sync.refresh();
    h.sync.refresh();
    expect(h.loads()).toBe(before + 1);
    await h.answer(snapshot(one, { rev: 1 }));
    expect(h.loads()).toBe(before + 2);
    await h.answer(snapshot(one, { rev: 1 }));
    expect(h.waiting()).toBe(0);
    expect(h.loads()).toBe(before + 2);
  });

  it('ignores frames for another list, and follows the session to a new list when the server names one', async () => {
    const h = harness();
    await h.ready(snapshot(one, { rev: 2 }));
    const before = h.loads();
    h.frame(99, 'session:someone-else');
    expect(h.loads()).toBe(before);
    // The session now resolves to its caller's list (a binding appeared).
    h.sync.refresh();
    await h.answer(snapshot(one, { rev: 1, list: 'session:caller', focus: one[0].id }));
    expect(h.log.slice(-2)).toEqual(['end session:s1', 'subscribe session:caller']);
    h.frame(50, 'session:s1'); // the old list's frames no longer count
    expect(h.waiting()).toBe(0);
    h.frame(2, 'session:caller');
    expect(h.waiting()).toBe(1);
  });

  it('marks a server without TODO routes unavailable, stops asking, and tries again on refresh', async () => {
    const h = harness();
    h.sync.start();
    await h.fail(Object.assign(new Error('Not found'), { status: 404 }));
    expect(h.sync.current()).toMatchObject({ loading: false, unavailable: true });
    expect(h.sync.current().snapshot).toBeUndefined();
    expect(h.log).toEqual(['snapshot s1']); // no stream was opened against it
    h.sync.refresh();
    await h.answer(snapshot(one, { rev: 1 }));
    expect(h.sync.current()).toMatchObject({ unavailable: false, snapshot: { rev: 1 } });
  });

  it('keeps the snapshot it has when a later load fails, and says why', async () => {
    const h = harness();
    await h.ready(snapshot(one, { rev: 4 }));
    h.sync.refresh();
    await h.fail(new Error('Failed to reach server'));
    expect(h.sync.current()).toMatchObject({ unavailable: false, error: 'Failed to reach server', snapshot: { rev: 4 } });
    h.sync.refresh();
    await h.answer(snapshot(one, { rev: 4 }));
    expect(h.sync.current().error).toBeUndefined();
  });

  it('holds the archived task list the server named with the session\'s list, and drops it when the server stops naming it', async () => {
    const h = harness();
    const legacyTasks = { path: '/work/parser/.synagent/tasks.json', entries: 35 };
    await h.ready(snapshot(one, { rev: 1, legacyTasks }));
    expect(legacyTodoTasks(h.sync.current())).toEqual(legacyTasks);
    // A failed load keeps the snapshot, and what it said about the file.
    h.sync.refresh();
    await h.fail(new Error('network down'));
    expect(legacyTodoTasks(h.sync.current())).toEqual(legacyTasks);
    // The file is gone: the next snapshot does not name it.
    h.sync.refresh();
    await h.answer(snapshot(one, { rev: 1 }));
    expect(legacyTodoTasks(h.sync.current())).toBeUndefined();
    // What is not a path, or not a count, is not passed on.
    h.sync.refresh();
    await h.answer({ ...snapshot(one, { rev: 1 }), legacyTasks: { path: '/a/.synagent/tasks.json', entries: -2 } });
    expect(legacyTodoTasks(h.sync.current())).toEqual({ path: '/a/.synagent/tasks.json' });
    h.sync.refresh();
    await h.answer({ ...snapshot(one, { rev: 1 }), legacyTasks: { path: '  ' } });
    expect(legacyTodoTasks(h.sync.current())).toBeUndefined();
  });

  it('ends the stream on stop and reports nothing afterwards', async () => {
    const h = harness();
    await h.ready(snapshot(one, { rev: 1 }));
    const reported = h.states.length;
    h.sync.stop();
    expect(h.log.at(-1)).toBe('end session:s1');
    h.frame(9);
    h.sync.refresh();
    expect(h.waiting()).toBe(0);
    expect(h.states).toHaveLength(reported);
  });
});

describe('TodoSync: a revision announced while every load came back older', () => {
  afterEach(() => { vi.useRealTimers(); });

  /** Revisions 2 to 5 arrive while the loads return 1 to 4: the chase is used up with revision 5 still unread. */
  async function behindAfterTheChase() {
    vi.useFakeTimers();
    const h = harness();
    await h.ready(snapshot(one, { rev: 0 }));
    const before = h.loads();
    h.frame(1); // starts a load
    for (const rev of [1, 2, 3, 4]) {
      h.frame(rev + 1); // announced while that load is on its way
      await h.answer(snapshot(one, { rev }));
    }
    // One load for the first frame and three chasing it; the fourth answer started none.
    expect(h.loads()).toBe(before + 4);
    expect(h.waiting()).toBe(0);
    expect(h.sync.current().snapshot?.rev).toBe(4);
    return { h, before };
  }

  it('loads again after a wait, with no further frame, until the list holds the announced revision', async () => {
    const { h, before } = await behindAfterTheChase();
    // Nothing else will ask: no frame, no focus, nothing in progress. One load waits.
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(RETRY_BASE_MS - 1);
    expect(h.loads()).toBe(before + 4);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.loads()).toBe(before + 5);
    await h.answer(snapshot(one, { rev: 5 }));
    expect(h.sync.current().snapshot?.rev).toBe(5);
    // Caught up: no load in flight, and none left waiting.
    expect(h.waiting()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(RETRY_MAX_MS * 4);
    expect(h.loads()).toBe(before + 5);
  });

  it('waits longer each time the load is still behind, up to a limit, and starts over once caught up', async () => {
    const { h, before } = await behindAfterTheChase();
    let loads = before + 4;
    let wait = RETRY_BASE_MS;
    // The server keeps answering revision 4: every wait doubles until the limit, then stays there.
    for (let round = 0; round < 8; round += 1) {
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(h.loads()).toBe(loads);
      await vi.advanceTimersByTimeAsync(1);
      loads += 1;
      expect(h.loads()).toBe(loads);
      await h.answer(snapshot(one, { rev: 4 }));
      wait = Math.min(wait * 2, RETRY_MAX_MS);
    }
    expect(wait).toBe(RETRY_MAX_MS);
    await vi.advanceTimersByTimeAsync(RETRY_MAX_MS);
    await h.answer(snapshot(one, { rev: 5 }));
    expect(h.sync.current().snapshot?.rev).toBe(5);
    expect(vi.getTimerCount()).toBe(0);

    // Behind again later: the wait is the first one again.
    loads = h.loads();
    h.frame(6);
    for (const rev of [5, 5, 5, 5]) {
      h.frame(7);
      await h.answer(snapshot(one, { rev }));
    }
    expect(h.loads()).toBe(loads + 4);
    await vi.advanceTimersByTimeAsync(RETRY_BASE_MS);
    expect(h.loads()).toBe(loads + 5);
  });

  it('keeps the wait when a waiting load fails, and drops it on stop', async () => {
    const { h, before } = await behindAfterTheChase();
    await vi.advanceTimersByTimeAsync(RETRY_BASE_MS);
    expect(h.loads()).toBe(before + 5);
    await h.fail(new Error('network down'));
    // Still behind and still nothing else to ask: the next load waits, longer.
    expect(h.sync.current().error).toBe('network down');
    expect(vi.getTimerCount()).toBe(1);
    h.sync.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(RETRY_MAX_MS * 4);
    expect(h.loads()).toBe(before + 5);
    expect(h.waiting()).toBe(0);
  });

  it('forgets what an earlier connection announced, so a list made again at a lower revision is not chased for ever', async () => {
    const { h } = await behindAfterTheChase();
    expect(vi.getTimerCount()).toBe(1);
    // The list was removed and the stream ended; the new connection opens on the list as it is now.
    await h.open();
    h.frame(0);
    await h.answer(snapshot([], { rev: 0 }));
    expect(h.sync.current().snapshot?.rev).toBe(0);
    expect(h.waiting()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('TodoSync: the task\'s and the project\'s lists', () => {
  const shipping = [element(10, 'Ship the scope selector')];
  const releasing = [element(20, 'Release the panel')];
  /** The session's answer, naming the three lists with the revisions and counts given. */
  const withScopes = (rev: number, wider: { task?: TodoSnapshot; project?: TodoSnapshot } = {}): TodoSnapshot => {
    const own = snapshot(one, { rev });
    return { ...own, scopes: scopeEntries({ session: own, ...wider }) };
  };
  const taskAt = (rev: number) => snapshot(shipping, { rev, list: TASK_LIST });
  const projectAt = (rev: number) => snapshot(releasing, { rev, list: PROJECT_LIST });
  const ALL = `session:s1,${TASK_LIST},${PROJECT_LIST}`;

  it('starts on the session\'s list, and follows every list the server named on one stream without loading the wider ones', async () => {
    const h = harness();
    expect(h.sync.current().selected).toBe('session');
    await h.ready(withScopes(3, { task: taskAt(2), project: projectAt(7) }));
    // The addresses are the server's; the client subscribed to them as given.
    expect(h.log).toEqual(['snapshot s1', `subscribe ${ALL}`, 'snapshot s1']);
    expect(h.sync.current()).toMatchObject({ selected: 'session', snapshot: { list: 'session:s1', rev: 3 } });
    expect(h.sync.current().wider).toBeUndefined();
    expect(h.sync.current().scopes.map((scope) => [scope.scope, scope.list, scope.open])).toEqual([
      ['session', 'session:s1', 1], ['task', TASK_LIST, 1], ['project', PROJECT_LIST, 1],
    ]);
    expect(h.waitingLists()).toBe(0);
    // A list that is not on display is judged against the revision beside its address.
    const before = h.loads();
    h.frame(7, PROJECT_LIST);
    h.frame(2, TASK_LIST);
    expect(h.loads()).toBe(before);
    h.frame(8, PROJECT_LIST);
    expect(h.loads()).toBe(before + 1);
    await h.answer(withScopes(3, { task: taskAt(2), project: projectAt(8) }));
    expect(h.sync.current().scopes[2]).toMatchObject({ rev: 8 });
    // Still nothing was asked for by address: the session's list is what is shown.
    expect(h.log.filter((line) => line.startsWith('list'))).toEqual([]);
  });

  it('loads the chosen list by the address the server named and keeps the session\'s beside it', async () => {
    const h = harness();
    await h.ready(withScopes(3, { task: taskAt(2) }));
    h.sync.select('task');
    // At once: the choice is shown, with nothing to show under it yet.
    expect(h.sync.current()).toMatchObject({ selected: 'task', snapshot: { list: 'session:s1' } });
    expect(h.sync.current().wider).toBeUndefined();
    await h.answer(withScopes(3, { task: taskAt(2) }));
    expect(h.log.at(-1)).toBe(`list ${TASK_LIST}`);
    await h.answerList(taskAt(2));
    const state = h.sync.current();
    expect(state.wider).toMatchObject({ list: TASK_LIST, scope: 'task', rev: 2 });
    expect(state.wider?.elements.map((e) => e.title)).toEqual(['Ship the scope selector']);
    // The two lists are held apart.
    expect(state.snapshot?.elements.map((e) => e.title)).toEqual(['Rewrite the parser']);
    // One stream still: the choice did not open another.
    expect(h.log.filter((line) => line.startsWith('subscribe'))).toEqual([`subscribe ${ALL}`]);

    // A frame for the list on display: dropped at the held revision, loaded on a newer one.
    const before = h.loads();
    h.frame(2, TASK_LIST);
    expect(h.loads()).toBe(before);
    h.frame(3, TASK_LIST);
    expect(h.loads()).toBe(before + 1);
    await h.answer(withScopes(3, { task: taskAt(3) }));
    await h.answerList(snapshot([...shipping, element(11, 'Write the selector tests')], { rev: 3, list: TASK_LIST }));
    expect(h.sync.current().wider).toMatchObject({ rev: 3, counts: { total: 2 } });
    expect(h.sync.current().scopes[1]).toMatchObject({ rev: 3, open: 2, total: 2 });
  });

  it('goes back to the session\'s list without loading, and drops the wider one', async () => {
    const h = harness();
    await h.ready(withScopes(3, { task: taskAt(2) }));
    h.sync.select('task');
    await h.answer(withScopes(3, { task: taskAt(2) }));
    await h.answerList(taskAt(2));
    const before = h.log.length;
    h.sync.select('session');
    expect(h.sync.current().selected).toBe('session');
    expect(h.sync.current().wider).toBeUndefined();
    expect(h.sync.current().snapshot?.list).toBe('session:s1');
    expect(h.log.length).toBe(before);
  });

  it('does not show the old choice\'s list under a choice made while it was loading', async () => {
    const h = harness();
    await h.ready(withScopes(3, { task: taskAt(2), project: projectAt(7) }));
    h.sync.select('task');
    await h.answer(withScopes(3, { task: taskAt(2), project: projectAt(7) }));
    // The task's list is on its way when the user chooses the project's.
    h.sync.select('project');
    await h.answerList(taskAt(2));
    expect(h.sync.current()).toMatchObject({ selected: 'project' });
    expect(h.sync.current().wider).toBeUndefined();
    // One more load, for the choice that stands.
    await h.answer(withScopes(3, { task: taskAt(2), project: projectAt(7) }));
    expect(h.log.at(-1)).toBe(`list ${PROJECT_LIST}`);
    await h.answerList(projectAt(7));
    expect(h.sync.current().wider).toMatchObject({ list: PROJECT_LIST, rev: 7 });
  });

  it('ignores a scope the server did not name, and returns to the session\'s list when the server stops naming the chosen one', async () => {
    const h = harness();
    // A server that names no scopes: the session's own list alone.
    await h.ready(snapshot(one, { rev: 3 }));
    expect(h.sync.current().scopes).toEqual([{ scope: 'session', list: 'session:s1', rev: 3, open: 1, total: 1 }]);
    h.sync.select('task');
    expect(h.sync.current().selected).toBe('session');
    expect(h.waiting()).toBe(0);

    const k = harness();
    await k.ready(withScopes(3, { task: taskAt(2) }));
    k.sync.select('task');
    await k.answer(withScopes(3, { task: taskAt(2) }));
    await k.answerList(taskAt(2));
    k.sync.refresh();
    await k.answer(snapshot(one, { rev: 3 }));
    expect(k.sync.current()).toMatchObject({ selected: 'session' });
    expect(k.sync.current().wider).toBeUndefined();
    expect(k.waitingLists()).toBe(0);
  });

  it('follows a session that was filed elsewhere to the lists the server names now', async () => {
    const h = harness();
    await h.ready(withScopes(3, { task: taskAt(2) }));
    h.sync.select('task');
    await h.answer(withScopes(3, { task: taskAt(2) }));
    await h.answerList(taskAt(2));
    // Its task was deleted: the stream ended, reconnected, and the server names the Default task's list.
    const moved = snapshot(one, { rev: 3 });
    const elsewhere: TodoSnapshot = { ...moved, scopes: [
      { scope: 'session', list: 'session:s1', rev: 3, open: 1, total: 1 },
      { scope: 'task', list: 'task:panel-work:default', name: 'Default', rev: 0, open: 0, total: 0 },
      { scope: 'project', list: PROJECT_LIST, name: 'Panel work', rev: 0, open: 0, total: 0 },
    ] };
    await h.open();
    await h.answer(elsewhere);
    expect(h.log.at(-1)).toBe('list task:panel-work:default');
    await h.answerList(snapshot([], { rev: 0, list: 'task:panel-work:default' }));
    expect(h.sync.current()).toMatchObject({ selected: 'task', wider: { list: 'task:panel-work:default', elements: [] } });
    expect(h.log).toContain(`end ${ALL}`);
    expect(h.log).toContain(`subscribe session:s1,task:panel-work:default,${PROJECT_LIST}`);
  });

  it('keeps the session\'s list and says why when the wider one cannot be loaded', async () => {
    const h = harness();
    await h.ready(withScopes(3, { task: taskAt(2) }));
    h.sync.select('task');
    await h.answer(withScopes(4, { task: taskAt(2) }));
    await h.failList(new Error('Failed to reach server'));
    expect(h.sync.current()).toMatchObject({ selected: 'task', snapshot: { rev: 4 }, error: 'Failed to reach server' });
    expect(h.sync.current().wider).toBeUndefined();
  });
});
