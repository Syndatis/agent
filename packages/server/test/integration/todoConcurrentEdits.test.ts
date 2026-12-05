/**
 * Concurrent edits and what clients see of them.
 *
 * Three delegates, each working in its own element of one shared list and free
 * to note the rest of it, write at the same time through the three doors the
 * tools have: in process (as a persona subagent does), and twice over the MCP
 * bridge (as Claude Code and Codex do). Two clients follow the list over REST
 * and the invalidation stream.
 * Then everything that holds state in memory is stopped and started again on
 * the same files.
 *
 * Asserted: nothing a delegate adds lands outside its own element, nothing it
 * writes reaches another list, no acknowledged write is lost, and REST equals
 * what both clients hold, before and after the restart.
 */
import {
  assignDelegate, createHostedTodoTools, runWithTodoRun, topLevelTodoRun, type TodoElement, type TodoRun,
} from '@syndatis-agent/core/services/todo/index';

import { knowledgeMcpBridge } from '../../src/services/KnowledgeMcpBridge.js';
import type { TodoSnapshot } from '../../src/services/TodoService.js';

import { API_KEY, bridgeClient, TodoClient, TodoFixture, type BridgeClient } from './todoFixture.js';

const ROOT = 'concurrent-root';
const LIST = `session:${ROOT}`;
const NAMES = ['Indexer', 'Parser', 'Renderer'] as const;
const ROUNDS = 12;

let fx: TodoFixture;
const hosted = Object.fromEntries(createHostedTodoTools().map((tool) => [tool.name, tool]));
const root = topLevelTodoRun(ROOT, 'Chat');

/** One delegate's door to the tools: the same call shape whichever way it goes. */
type Door = (name: string, args: Record<string, unknown>) => Promise<any>;
const inProcess = (run: TodoRun): Door => async (name, args) => JSON.parse(String(await runWithTodoRun(run, () => hosted[name].executor(args))));
const overBridge = (client: BridgeClient): Door => async (name, args) => (await client.call(name, args)).json;

interface Worker { name: string; run: TodoRun; element: string; door: Door; close(): Promise<void> }
const acknowledged: Array<{ worker: string; rev: number; added: string[]; changed: string[] }> = [];
const refused: Array<{ worker: string; error: string }> = [];
const retries: string[] = [];

/** The delegates as they stand: bound once, reached again through fresh doors after a restart. */
async function workers(bind: boolean): Promise<Worker[]> {
  const out: Worker[] = [];
  for (const [i, name] of NAMES.entries()) {
    const runId = `run-${name.toLowerCase()}`;
    const assigned = await assignDelegate({ caller: root, runId, actorId: `delegate:${name}`, label: name, titles: [], element: `Rework the ${name}` });
    if (bind) expect(assigned.error).toBeUndefined();
    expect(assigned.element?.title).toBe(`Rework the ${name}`);
    if (i === 0) {
      out.push({ name, run: assigned.run, element: assigned.element!.id, door: inProcess(assigned.run), close: async () => {} });
      continue;
    }
    const provider = i === 1 ? 'claude-code' : 'codex';
    const lease = knowledgeMcpBridge.issue({ sessionId: runId, provider, projectDirectory: fx.work, projectId: 'general', taskId: 'general:default', readOnly: true, todo: assigned.run });
    const client = await bridgeClient(lease);
    out.push({ name, run: assigned.run, element: assigned.element!.id, door: overBridge(client), close: async () => { await client.close(); await lease.close(); } });
  }
  return out;
}

/** One delegate's work: start its element, then rounds of add / note / finish, with trespasses mixed in. */
async function work(worker: Worker, others: Worker[], phase: string): Promise<void> {
  const write = async (name: string, args: Record<string, unknown>, expectRefusal = false) => {
    const result = await worker.door(name, args);
    if (result.ok === true) {
      expect(expectRefusal, `${worker.name} ${name} ${JSON.stringify(args)} should have been refused`).toBe(false);
      acknowledged.push({ worker: worker.name, rev: result.rev, added: (result.added ?? []).map((a: { id: string }) => a.id), changed: (result.changed ?? []).map((c: { id: string }) => c.id) });
    } else {
      expect(expectRefusal, `${worker.name} ${name}: ${JSON.stringify(result)}`).toBe(true);
      refused.push({ worker: worker.name, error: result.errors.map((e: { error: string }) => e.error).join(' | ') });
    }
    return result;
  };
  const tag = `${worker.name}-${phase}`;
  await write('todo_update', { receipt: `${tag}-start`, changes: [{ ref: `Rework the ${worker.name}`, status: 'in_progress', note: `${worker.name} starts (${phase}).` }] });
  for (let i = 0; i < ROUNDS; i += 1) {
    const title = `Trace the ${worker.name} path ${phase} ${i}`;
    await write('todo_add', { receipt: `${tag}-add-${i}`, items: [{ title }] });
    await write('todo_update', { receipt: `${tag}-note-${i}`, changes: [{ ref: title, status: 'in_progress', note: `Looking at ${title}.` }] });
    if (i % 4 === 0) {
      const other = others[i % others.length];
      // The caller's plan is the work: another delegate's element and the
      // caller's own take a note. A root of its own and another list do not.
      await write('todo_update', { receipt: `${tag}-trespass-${i}`, changes: [{ ref: `Rework the ${other.name}`, note: `${worker.name} was here.` }] });
      await write('todo_update', { receipt: `${tag}-shared-${i}`, changes: [{ ref: 'Keep the release notes', note: `${worker.name} added what the notes need (${phase}).` }] });
      await write('todo_add', { receipt: `${tag}-root-${i}`, items: [{ title: `A root for ${worker.name} ${phase} ${i}`, parent: null }] }, true);
      await write('todo_add', { list: 'session:another-root', receipt: `${tag}-list-${i}`, items: [{ title: `Elsewhere for ${worker.name} ${i}` }] }, true);
    }
    await write('todo_update', { receipt: `${tag}-done-${i}`, changes: [{ ref: title, status: 'finished', note: `${title} is traced.` }] });
    // An exact retry writes nothing. The store replays its acknowledgement
    // only while the list still stands at that revision; once another
    // delegate has written, it refuses the retry and says so.
    if (i === 3) {
      const retry = await worker.door('todo_update', { receipt: `${tag}-done-${i}`, changes: [{ ref: title, status: 'finished', note: `${title} is traced.` }] });
      if (retry.ok) expect(retry.replayed).toBe(true);
      else expect(retry.errors[0].error).toMatch(/Receipt was used at rev \d+; nothing was written/);
      retries.push(retry.ok ? 'replayed' : 'refused');
    }
  }
}

/** A snapshot as REST sends it: through JSON. */
const wire = (snapshot: TodoSnapshot): TodoSnapshot => JSON.parse(JSON.stringify(snapshot));
const subtree = (elements: TodoElement[], rootId: string): TodoElement[] => {
  const inside = new Set([rootId]);
  for (let grew = true; grew;) {
    grew = false;
    for (const e of elements) if (e.parent && inside.has(e.parent) && !inside.has(e.id)) { inside.add(e.id); grew = true; }
  }
  return elements.filter((e) => inside.has(e.id));
};

beforeAll(async () => {
  fx = await new TodoFixture('concurrent').start();
  const added = JSON.parse(String(await runWithTodoRun(root, () => hosted.todo_add.executor({ receipt: 'plan', items: [
    ...NAMES.map((name) => ({ title: `Rework the ${name}` })), { title: 'Keep the release notes' },
  ] }))));
  expect(added).toMatchObject({ ok: true, list: LIST, rev: 1 });
}, 60_000);
afterAll(async () => { await fx.stop(); }, 60_000);

test('the routes are authenticated and name their list', async () => {
  for (const path of ['/api/todos?sessionId=' + ROOT, `/api/todos/list?list=${LIST}`, `/api/todos/stream?list=${LIST}`]) {
    expect((await fetch(`${fx.base}${path}`)).status, path).toBe(401);
    expect((await fetch(`${fx.base}${path}`, { headers: { 'x-api-key': 'wrong' } })).status, path).toBe(401);
  }
  expect((await fx.get('/api/todos')).status).toBe(400);
  expect((await fx.get('/api/todos/list?list=nonsense')).status).toBe(400);
  expect((await fx.get('/api/todos/stream?list=session:')).status).toBe(400);
  const byList = await fx.get(`/api/todos/list?list=${LIST}`);
  expect(byList.status).toBe(200);
  expect(byList.body).toMatchObject({ list: LIST, scope: 'session', ownerId: ROOT, rev: 1, counts: { total: 4, open: 4, finished: 0, blocked: 0 } });
  // By session: the same snapshot, and the lists the session can look at. A
  // session the server has no record of is offered its own list only.
  const { scopes, ...bySession } = (await fx.get(`/api/todos?sessionId=${ROOT}`)).body;
  expect(bySession).toEqual(byList.body);
  expect(scopes).toEqual([{ scope: 'session', list: LIST, rev: 1, open: 4, total: 4 }]);
  // A list nobody has written is empty at revision 0, not an error.
  expect((await fx.get('/api/todos/list?list=session:nobody')).body).toMatchObject({ rev: 0, elements: [] });
});

test('three delegates write at once, each inside its own element; two clients and REST agree, before and after a restart', async () => {
  const clients = [new TodoClient(() => fx.base, LIST), new TodoClient(() => fx.base, LIST)];
  for (const client of clients) await client.connect();
  // Subscribed, then loaded: the stream opens with the revision the list is at.
  for (const client of clients) expect(client.snapshot?.rev).toBe(1);
  expect(fx.todos.subscriberCount(LIST)).toBe(2);

  let team = await workers(true);
  const setupRev = (await fx.snapshot(LIST)).rev;
  expect(setupRev).toBe(1 + NAMES.length);
  await Promise.all(team.map((worker) => work(worker, team.filter((w) => w !== worker), 'first')));

  const check = async (phaseAcks: number) => {
    const store = await fx.todos.store();
    const list = await store.read(LIST);
    // Every acknowledged write took a revision of its own, and none is missing.
    const revs = acknowledged.map((a) => a.rev).sort((a, b) => a - b);
    expect(new Set(revs).size).toBe(revs.length);
    expect(revs).toHaveLength(phaseAcks);
    expect(list.rev).toBe(setupRev + phaseAcks);
    expect(revs).toEqual(Array.from({ length: phaseAcks }, (_, i) => setupRev + 1 + i));
    expect((await store.changes(0, LIST)).map((c) => c.rev)).toEqual(Array.from({ length: list.rev }, (_, i) => i + 1));
    // Every element a write was acknowledged for is on file.
    const ids = new Set(list.elements.map((e) => e.id));
    for (const ack of acknowledged) for (const id of [...ack.added, ...ack.changed]) expect(ids.has(id), `${ack.worker} rev ${ack.rev}: ${id}`).toBe(true);
    // What a delegate added is inside its own element; what it noted may be any
    // element of its caller's list, which is what the wider rule allows.
    for (const worker of team) {
      const own = subtree(list.elements, worker.element);
      const ownIds = new Set(own.map((e) => e.id));
      for (const element of list.elements) {
        const created = element.createdBy.runId === worker.run.actor.runId;
        if (created) expect(ownIds.has(element.id), `${worker.name} created "${element.title}"`).toBe(true);
      }
      expect(own.filter((e) => e.id !== worker.element).every((e) => e.createdBy.runId === worker.run.actor.runId)).toBe(true);
      expect(own.filter((e) => e.id !== worker.element && e.status === 'finished').length).toBeGreaterThanOrEqual(ROUNDS);
    }
    // The caller's own element took every delegate's note, and no delegate may
    // finish it: its status is still the caller's to set.
    const shared = list.elements.find((e) => e.title === 'Keep the release notes')!;
    expect(shared.status).toBe('new');
    expect(shared.notes.length).toBeGreaterThan(0);
    expect(list.elements.filter((e) => e.parent === null).map((e) => e.title).sort()).toEqual(['Keep the release notes', ...NAMES.map((n) => `Rework the ${n}`)].sort());
    // Nothing reached another list.
    expect((await store.read('session:another-root')).rev).toBe(0);
    return list;
  };

  // Per delegate and phase: 1 start + ROUNDS × (add, note, finish), plus the
  // trespass note and the caller's own element on every 4th round; of the four
  // writes there, the root add and the other list are refused.
  const blocksPerPhase = Math.ceil(ROUNDS / 4);
  const acksPerPhase = NAMES.length * (1 + ROUNDS * 3 + blocksPerPhase * 2);
  const refusalsPerPhase = NAMES.length * blocksPerPhase * 2;
  await check(acksPerPhase);
  expect(refused).toHaveLength(refusalsPerPhase);
  expect(refused.filter((r) => /cannot add a root/.test(r.error))).toHaveLength(refusalsPerPhase / 2);
  expect(refused.filter((r) => /outside the writable scope/.test(r.error))).toHaveLength(refusalsPerPhase / 2);

  // Each delegate retried one write exactly; none of the retries wrote.
  expect(retries).toHaveLength(NAMES.length);

  // Both clients hold what REST answers, which is what the store holds.
  const agree = async () => {
    for (const client of clients) await client.settled();
    const rest = (await fx.get(`/api/todos/list?list=${LIST}`)).body as TodoSnapshot;
    expect(rest).toEqual(wire(await fx.snapshot(LIST)));
    for (const client of clients) expect(client.snapshot).toEqual(rest);
    return rest;
  };
  const before = await agree();
  expect(before.rev).toBe(setupRev + acksPerPhase);
  for (const client of clients) {
    // Invalidations carry a list and a revision, and nothing else.
    for (const change of client.seen) expect(Object.keys(change).sort()).toEqual(['list', 'rev']);
    expect(client.seen.every((change) => change.list === LIST)).toBe(true);
    expect(client.seen.at(-1)?.rev).toBe(before.rev);
    // Not one fetch per write: a client that is behind refetches once and drops what that already covered.
    expect(client.refetches).toBeLessThanOrEqual(client.seen.length + 1);
  }

  // Everything in memory goes down and comes back on the same files.
  for (const worker of team) await worker.close();
  for (const client of clients) client.disconnect();
  await fx.restart();
  expect(fx.todos.subscriberCount(LIST)).toBe(0);
  for (const client of clients) await client.connect();
  const after = await agree();
  // Nothing acknowledged before the restart was lost.
  expect(after).toEqual(before);

  // The bindings survived it: the same delegates are still confined to the same elements.
  team = await workers(false);
  await Promise.all(team.map((worker) => work(worker, team.filter((w) => w !== worker), 'second')));
  const list = await check(acksPerPhase * 2);
  expect(refused).toHaveLength(refusalsPerPhase * 2);
  const end = await agree();
  expect(end.rev).toBe(list.rev);
  expect(end.counts).toEqual({ total: list.elements.length, open: 1 + NAMES.length, finished: NAMES.length * ROUNDS * 2, blocked: 0 });
  for (const worker of team) await worker.close();
  for (const client of clients) client.disconnect();
}, 180_000);

test('a stream that is opened late starts at the current revision, and a write after it is announced once', async () => {
  const client = new TodoClient(() => fx.base, LIST);
  await client.connect();
  const rev = (await fx.snapshot(LIST)).rev;
  expect(client.seen[0]).toEqual({ list: LIST, rev });
  const noted = JSON.parse(String(await runWithTodoRun(root, () => hosted.todo_update.executor({ receipt: 'late-note', changes: [{ ref: 'Keep the release notes', note: 'Still to write.' }] }))));
  expect(noted).toMatchObject({ ok: true, rev: rev + 1 });
  await client.settled();
  expect(client.seen).toEqual([{ list: LIST, rev }, { list: LIST, rev: rev + 1 }]);
  expect(client.snapshot?.rev).toBe(rev + 1);
  // A read announces nothing, and neither does a refused write.
  await runWithTodoRun(root, () => hosted.todo_list.executor({}));
  await runWithTodoRun(root, () => hosted.todo_update.executor({ receipt: 'bad', changes: [{ ref: 'No such element', note: 'x' }] }));
  await client.settled();
  expect(client.seen).toHaveLength(2);
  client.disconnect();
  // The header key is the only credential these routes need; a ticket is for a browser's EventSource.
  expect((await fetch(`${fx.base}/api/todos/stream?list=${LIST}&x_api_key=${API_KEY}`)).status).toBe(401);
});
