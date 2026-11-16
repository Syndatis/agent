/**
 * Task and project scopes of the TODO, end to end on the server.
 *
 * Three chats: one filed under a project's task, one under the same project's
 * Default task, one unfiled. Asserted: the server names the lists a session
 * can look at; a session reads its task's and its project's lists, adds to
 * them and puts notes on what is there, and is refused the status, parent,
 * position, prerequisites, fields and outcome of an element another session
 * added (see `sessionTodoRun`); a delegate reads them and writes none; a
 * prerequisite or a parent in another list is refused with nothing written;
 * one stream follows several lists; deleting a task or a project removes its
 * list (and nothing else) before the registry entry goes; deleting a session
 * removes its own list unless a delegate that can come back is bound into it.
 *
 * See todoFixture.ts for what is real here and what stands in. Everything is
 * written under `.synagent/scratch/todo-c/`.
 */
import { dirname, join } from 'node:path';

import { getWorkspaceRegistry } from '@syndatis-agent/core/services';
import { createHostedTodoTools, runWithTodoRun, type TodoElement } from '@syndatis-agent/core/services/todo/index';

import { sessionTodoRun, SHARED_LIST_OPERATIONS } from '../../src/services/TodoService.js';

import { API_KEY, SCRATCH, TodoFixture, until, type ModelRequest } from './todoFixture.js';

const ALPHA = 'FIXTURE-CHAT-ALPHA';
const BETA = 'FIXTURE-CHAT-BETA';
const GAMMA = 'FIXTURE-CHAT-GAMMA';
const PROJECT = 'project:panel-work';
const TASK = 'task:panel-work:scope-selector';
const DEFAULT_TASK = 'task:panel-work:default';

let fx: TodoFixture;
let alpha: string;
let beta: string;
let gamma: string;
let taskId: string;

const hosted = Object.fromEntries(createHostedTodoTools().map((tool) => [tool.name, tool]));
const lastResult = (request: ModelRequest): any => request.toolResults.at(-1);
const errorsOf = (result: any): string => (result?.errors ?? []).map((e: { error: string }) => e.error).join(' | ');
const byTitle = async (title: string, list: string): Promise<TodoElement> => {
  const element = (await fx.snapshot(list)).elements.find((e) => e.title === title);
  if (!element) throw new Error(`No element "${title}" in ${list}`);
  return element;
};
/** The results of the tool calls of the turn that began with `message`, in order. */
const resultsOf = (who: string, message: string): any[] => {
  const requests = fx.model.of(who);
  const from = requests.findIndex((r) => r.lastUser.startsWith(message));
  return requests.slice(from + 1).filter((r) => r.lastUser.startsWith(message)).map(lastResult);
};
/** A write as a top-level session filed under `scope` would make it, without a model in between. */
const writeAs = async (sessionId: string, scope: { projectId?: string; taskId?: string }, tool: 'todo_add' | 'todo_update', args: Record<string, unknown>): Promise<any> =>
  JSON.parse(String(await runWithTodoRun(sessionTodoRun(sessionId, 'Chat', scope), () => hosted[tool].executor(args))));

/** What core says when a session changes more than it may of an element another session added. */
const notYours = (title: string, operations: string): RegExp =>
  new RegExp(`Unauthorized operation on "${title}": ${operations}\\. Chat added it; in this list you may only add and note on work you did not add`);

/** One connection to the list stream: the frames it received, and whether the server ended it. */
async function follow(lists: string[]): Promise<{ status: number; frames: Array<{ list: string; rev: number }>; ended: () => boolean; close: () => void }> {
  const abort = new AbortController();
  const query = lists.map((list) => `list=${encodeURIComponent(list)}`).join('&');
  const res = await fetch(`${fx.base}/api/todos/stream?${query}`, { headers: { 'x-api-key': API_KEY }, signal: abort.signal });
  const frames: Array<{ list: string; rev: number }> = [];
  let ended = false;
  if (res.ok && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) { ended = true; return; }
          buffer += decoder.decode(value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf('\n\n')) !== -1) {
            const data = buffer.slice(0, end).split('\n').find((line) => line.startsWith('data: '));
            buffer = buffer.slice(end + 2);
            if (data) frames.push(JSON.parse(data.slice(6)));
          }
        }
      } catch { /* closed by the test */ }
    })();
  } else {
    abort.abort();
  }
  return { status: res.status, frames, ended: () => ended, close: () => abort.abort() };
}

beforeAll(async () => {
  fx = await new TodoFixture('scopes', join(dirname(SCRATCH), 'todo-c')).start();
  fx.persona({ id: 'builder', name: 'Builder', prompt: 'FIXTURE-PERSONA-BUILDER. You build what you are assigned.' });
  const registry = getWorkspaceRegistry();
  const project = registry.createProject({ name: 'Panel work' });
  taskId = registry.createTask({ projectId: project.id, name: 'Scope selector' }).id;
  expect([project.id, taskId]).toEqual(['panel-work', 'panel-work:scope-selector']);
  alpha = await fx.chat(ALPHA, { projectId: project.id, taskId });
  beta = await fx.chat(BETA, { projectId: project.id });
  gamma = await fx.chat(GAMMA);
}, 60_000);
afterAll(async () => { await fx.stop(); }, 60_000);
afterEach(() => { expect(fx.model.unanswered).toEqual([]); });

describe('scope addressing', () => {
  test('the server names the lists a session can look at; a client builds no address', async () => {
    const bySession = await fx.get(`/api/todos?sessionId=${alpha}`);
    expect(bySession.status).toBe(200);
    expect(bySession.body).toMatchObject({ list: `session:${alpha}`, scope: 'session', rev: 0, elements: [] });
    expect(bySession.body.scopes).toEqual([
      { scope: 'session', list: `session:${alpha}`, rev: 0, open: 0, total: 0 },
      { scope: 'task', list: TASK, name: 'Scope selector', rev: 0, open: 0, total: 0 },
      { scope: 'project', list: PROJECT, name: 'Panel work', rev: 0, open: 0, total: 0 },
    ]);
    // The same, without the elements.
    expect((await fx.get(`/api/todos/scopes?sessionId=${alpha}`)).body).toEqual({ list: `session:${alpha}`, scopes: bySession.body.scopes });
    // A session filed under the project alone: the project's Default task.
    expect((await fx.get(`/api/todos/scopes?sessionId=${beta}`)).body.scopes.map((s: { list: string }) => s.list))
      .toEqual([`session:${beta}`, DEFAULT_TASK, PROJECT]);
    // An unfiled session: General's lists, like any other project's.
    expect((await fx.get(`/api/todos/scopes?sessionId=${gamma}`)).body.scopes).toEqual([
      { scope: 'session', list: `session:${gamma}`, rev: 0, open: 0, total: 0 },
      { scope: 'task', list: 'task:general:default', name: 'Default', rev: 0, open: 0, total: 0 },
      { scope: 'project', list: 'project:general', name: 'General', rev: 0, open: 0, total: 0 },
    ]);
    // A session the server has no record of: its own list only.
    expect((await fx.get('/api/todos/scopes?sessionId=nobody')).body.scopes).toEqual([{ scope: 'session', list: 'session:nobody', rev: 0, open: 0, total: 0 }]);

    expect((await fx.get('/api/todos/scopes')).status).toBe(400);
    expect((await fetch(`${fx.base}/api/todos/scopes?sessionId=${alpha}`)).status).toBe(401);
    // A wider list by address, as the panel reads it. One address, no more.
    const task = await fx.get(`/api/todos/list?list=${TASK}`);
    expect(task.body).toMatchObject({ list: TASK, scope: 'task', ownerId: 'panel-work:scope-selector', rev: 0, elements: [] });
    expect(task.body.scopes).toBeUndefined();
    expect((await fx.get(`/api/todos/list?list=${PROJECT}`)).body).toMatchObject({ list: PROJECT, scope: 'project', ownerId: 'panel-work', rev: 0 });
    expect((await fx.get(`/api/todos/list?list=${TASK}&list=${PROJECT}`)).status).toBe(400);
    expect((await fx.get(`/api/todos/list?sessionId=${alpha}`)).status).toBe(400);
    expect((await fx.get('/api/todos/list?list=task:panel-work')).status).toBe(400);
  });

  test('a session adds to its task\'s and its project\'s lists by naming them; its own list stays the default', async () => {
    fx.model.say(ALPHA,
      [{ name: 'todo_add', args: { receipt: 'own', items: [{ title: 'Draw the selector' }] } }],
      [{ name: 'todo_add', args: { list: TASK, receipt: 'task-1', items: [{ title: 'Ship the scope selector' }, { title: 'Write the selector tests', requires: ['Ship the scope selector'] }] } }],
      // What it added there itself is its own to start.
      [{ name: 'todo_update', args: { list: TASK, receipt: 'task-2', changes: [{ ref: 'Ship the scope selector', status: 'in_progress' }] } }],
      [{ name: 'todo_add', args: { list: PROJECT, receipt: 'project-1', items: [{ title: 'Release the panel' }] } }],
      [{ name: 'todo_list', args: { list: PROJECT } }],
      'Planned.');
    await fx.send(alpha, 'Plan the selector.');
    expect(fx.model.pending(ALPHA)).toBe(0);

    const [own, task, started, project, read] = resultsOf(ALPHA, 'Plan the selector.');
    expect(own).toMatchObject({ ok: true, list: `session:${alpha}`, rev: 1 });
    expect(task).toMatchObject({ ok: true, list: TASK, rev: 1 });
    expect(started).toMatchObject({ ok: true, list: TASK, rev: 2 });
    expect(project).toMatchObject({ ok: true, list: PROJECT, rev: 1 });
    expect(read).toMatchObject({ ok: true, list: PROJECT, counts: { total: 1, open: 1 } });
    expect(read.outline).toContain('Release the panel');

    // The addresses and what may be done there reach the model in its system prompt, after the protocol; nothing else does.
    const system = fx.model.of(ALPHA)[0].system;
    expect(system).toContain(`Wider TODO lists, shared by every session filed there: ${TASK} (this task's) and ${PROJECT} (this project's).`);
    expect(system).toContain('There you may add elements and put a note on any element.');
    expect(system).toContain("of an element another session added are that session's: a change to them is refused");
    expect(system).not.toContain('read-only for this run');
    expect(fx.model.of(ALPHA)[0].lastUser).toBe('Plan the selector.');
    // The run itself: three lists to read and to write, the two wider ones for adding and noting only.
    expect(fx.manager.getSession(alpha)).toBeTruthy();
    const { scope } = sessionTodoRun(alpha, 'Chat', { projectId: 'panel-work', taskId });
    expect(scope).toEqual({
      defaultList: `session:${alpha}`, writableLists: [`session:${alpha}`, TASK, PROJECT], readableLists: [`session:${alpha}`, TASK, PROJECT], requireBinding: false,
      operations: { [TASK]: ['add', 'note'], [PROJECT]: ['add', 'note'] },
    });
    expect(SHARED_LIST_OPERATIONS).toEqual(['add', 'note']);
    // No list but the session's own is writable without a limit: core leaves a writable list `operations` does not name unrestricted.
    for (const filed of [{ projectId: 'panel-work', taskId }, { projectId: 'panel-work' }, {}, undefined, { projectId: 'no-such-project' }]) {
      const run = sessionTodoRun('probe-grant', 'Chat', filed);
      const wider = run.scope.writableLists.filter((list) => list !== run.scope.defaultList);
      expect(wider, JSON.stringify(filed)).toHaveLength(2);
      for (const list of wider) expect(run.scope.operations?.[list], list).toEqual(['add', 'note']);
      expect(run.scope.operations?.[run.scope.defaultList]).toBeUndefined();
    }

    // Each list holds what was written to it.
    expect((await fx.snapshot(`session:${alpha}`)).elements.map((e) => e.title)).toEqual(['Draw the selector']);
    const taskList = await fx.snapshot(TASK);
    expect(taskList).toMatchObject({ scope: 'task', ownerId: 'panel-work:scope-selector', rev: 2, counts: { total: 2, open: 2, blocked: 1 } });
    expect(taskList.elements.map((e) => e.title)).toEqual(['Ship the scope selector', 'Write the selector tests']);
    expect(taskList.elements[0]).toMatchObject({ status: 'in_progress', owner: { id: alpha }, createdBy: { kind: 'agent', id: alpha } });
    expect((await fx.snapshot(PROJECT)).elements.map((e) => e.title)).toEqual(['Release the panel']);
    // The counts beside the addresses follow.
    expect((await fx.get(`/api/todos?sessionId=${alpha}`)).body.scopes.map((s: { rev: number; open: number; total: number }) => [s.rev, s.open, s.total]))
      .toEqual([[1, 1, 1], [2, 2, 2], [1, 1, 1]]);
  }, 60_000);

  test('in a shared list a session adds and notes; the rest of what another session added is refused', async () => {
    // Alpha added "Release the panel" to the project's list. Beta is filed
    // under the same project, and decides the element is of no use to it.
    const shared = await byTitle('Release the panel', PROJECT);
    expect(shared).toMatchObject({ createdBy: { id: alpha }, status: 'new', position: 0, parent: null });
    const before = JSON.stringify(shared);
    fx.model.say(BETA,
      [{ name: 'todo_list', args: { list: PROJECT } }],
      // Status, by title and by id.
      [{ name: 'todo_update', args: { list: PROJECT, receipt: 'beta-cancel', changes: [{ ref: 'Release the panel', status: 'cancelled', note: 'Not needed for my investigation.' }] } }],
      [{ name: 'todo_update', args: { list: PROJECT, receipt: 'beta-start', changes: [{ ref: shared.id, status: 'in_progress' }] } }],
      // Position.
      [{ name: 'todo_update', args: { list: PROJECT, receipt: 'beta-move', changes: [{ ref: 'Release the panel', position: 3 }] } }],
      // An add beside it: allowed.
      [{ name: 'todo_add', args: { list: PROJECT, receipt: 'beta-add', items: [{ title: 'Gate the release' }] } }],
      // Parent, prerequisites (adding one, and waiting on it from its own element is fine), outcome, fields.
      [{ name: 'todo_update', args: { list: PROJECT, receipt: 'beta-parent', changes: [{ ref: 'Release the panel', parent: 'Gate the release' }] } }],
      [{ name: 'todo_update', args: { list: PROJECT, receipt: 'beta-link', changes: [{ ref: 'Release the panel', addRequires: ['Gate the release'] }] } }],
      [{ name: 'todo_update', args: { list: PROJECT, receipt: 'beta-outcome', changes: [{ ref: 'Release the panel', outcome: 'Released, as far as I can tell.' }] } }],
      [{ name: 'todo_update', args: { list: PROJECT, receipt: 'beta-title', changes: [{ ref: 'Release the panel', title: 'Release something else', doneWhen: 'Never' }] } }],
      // A note carried by a refused change is not written either.
      [{ name: 'todo_update', args: { list: PROJECT, receipt: 'beta-both', changes: [{ ref: 'Release the panel', note: 'Smuggled in.', outcome: 'Decided for alpha.' }] } }],
      // A note on it, and an add beneath it: allowed.
      [{ name: 'todo_update', args: { list: PROJECT, receipt: 'beta-note', changes: [{ ref: 'Release the panel', note: 'The Default task needs the selector first.' }] } }],
      [{ name: 'todo_add', args: { list: PROJECT, receipt: 'beta-child', items: [{ title: 'Check the installer', parent: 'Release the panel' }] } }],
      // What beta added itself is its own: a field and a start.
      [{ name: 'todo_update', args: { list: PROJECT, receipt: 'beta-own', changes: [{ ref: 'Gate the release', status: 'in_progress', doneWhen: 'The gate is green.' }] } }],
      'Noted.');
    await fx.send(beta, 'Drop what my investigation does not need.');
    expect(fx.model.pending(BETA)).toBe(0);
    const [read, cancel, start, move, add, parent, link, outcome, title, both, note, child, mine] = resultsOf(BETA, 'Drop what my investigation does not need.');
    // The project's list is read by the project's sessions.
    expect(read.outline).toContain('Release the panel');
    expect(errorsOf(cancel)).toMatch(notYours('Release the panel', 'status'));
    expect(errorsOf(start)).toMatch(notYours('Release the panel', 'status'));
    expect(errorsOf(move)).toMatch(notYours('Release the panel', 'move'));
    expect(errorsOf(parent)).toMatch(notYours('Release the panel', 'move'));
    expect(errorsOf(link)).toMatch(notYours('Release the panel', 'prerequisite'));
    expect(errorsOf(outcome)).toMatch(notYours('Release the panel', 'outcome'));
    expect(errorsOf(title)).toMatch(notYours('Release the panel', 'update'));
    expect(errorsOf(both)).toMatch(notYours('Release the panel', 'outcome'));
    for (const refused of [cancel, start, move, parent, link, outcome, title, both]) expect(refused.ok).toBe(false);
    expect(add).toMatchObject({ ok: true, list: PROJECT, rev: 2, added: [{ title: 'Gate the release' }] });
    expect(note).toMatchObject({ ok: true, list: PROJECT, rev: 3 });
    expect(child).toMatchObject({ ok: true, list: PROJECT, rev: 4, added: [{ title: 'Check the installer' }] });
    expect(mine).toMatchObject({ ok: true, list: PROJECT, rev: 5 });

    // Alpha's element is as alpha left it, but for beta's one note.
    const list = await fx.snapshot(PROJECT);
    expect(list.rev).toBe(5);
    expect(list.elements.map((e) => e.title).sort()).toEqual(['Check the installer', 'Gate the release', 'Release the panel']);
    const element = (title: string) => list.elements.find((e) => e.title === title)!;
    const after = element('Release the panel');
    expect(after.notes).toMatchObject([{ kind: 'note', by: { id: beta }, text: 'The Default task needs the selector first.' }]);
    expect(JSON.stringify({ ...after, notes: [], updatedAt: shared.updatedAt })).toBe(before);
    expect(after).toMatchObject({ status: 'new', position: 0, parent: null, requires: [], title: 'Release the panel' });
    expect(after.outcome).toBeUndefined();
    expect(element('Gate the release')).toMatchObject({ createdBy: { id: beta }, status: 'in_progress', owner: { id: beta }, doneWhen: 'The gate is green.', parent: null, position: 1 });
    expect(element('Check the installer')).toMatchObject({ createdBy: { id: beta }, parent: shared.id, status: 'new' });

    // The other way round, and without a model: alpha may note on what beta added there, and no more.
    const asAlpha = (receipt: string, change: Record<string, unknown>) =>
      writeAs(alpha, { projectId: 'panel-work', taskId }, 'todo_update', { list: PROJECT, receipt, changes: [{ ref: 'Gate the release', ...change }] });
    expect(errorsOf(await asAlpha('alpha-cancel', { status: 'cancelled', note: 'Alpha does not want a gate.' }))).toMatch(notYours('Gate the release', 'status'));
    expect(errorsOf(await asAlpha('alpha-unlink', { removeRequires: ['Release the panel'], note: 'Unblock it.' }))).toMatch(notYours('Gate the release', 'prerequisite'));
    expect(errorsOf(await asAlpha('alpha-outcome', { outcome: 'Gate passed.' }))).toMatch(notYours('Gate the release', 'outcome'));
    expect((await fx.snapshot(PROJECT)).rev).toBe(5);
    expect(await asAlpha('alpha-note', { note: 'Agreed: the gate comes first.' })).toMatchObject({ ok: true, list: PROJECT, rev: 6 });
    // Its own element there stays its own, whoever else is in the list.
    expect(await writeAs(alpha, { projectId: 'panel-work', taskId }, 'todo_update', { list: PROJECT, receipt: 'alpha-own', changes: [{ ref: 'Release the panel', doneWhen: 'The installer is published.' }] }))
      .toMatchObject({ ok: true, list: PROJECT, rev: 7 });

    // The task's list is shared the same way: a second session filed under alpha's task.
    const inTask = (receipt: string, change: Record<string, unknown>) =>
      writeAs('second-in-task', { projectId: 'panel-work', taskId }, 'todo_update', { list: TASK, receipt, changes: [{ ref: 'Ship the scope selector', ...change }] });
    expect(errorsOf(await inTask('t-finish', { status: 'finished', outcome: 'Shipped.' }))).toMatch(notYours('Ship the scope selector', 'status, outcome'));
    expect(errorsOf(await inTask('t-move', { position: 1 }))).toMatch(notYours('Ship the scope selector', 'move'));
    expect(errorsOf(await inTask('t-link', { addRequires: ['Write the selector tests'] }))).toMatch(notYours('Ship the scope selector', 'prerequisite'));
    expect(await fx.snapshot(TASK)).toMatchObject({ rev: 2, elements: [{ title: 'Ship the scope selector', status: 'in_progress', position: 0, requires: [], notes: [{ kind: 'status' }] }, {}] });
    expect(await inTask('t-note', { note: 'The tests wait on this.' })).toMatchObject({ ok: true, list: TASK, rev: 3 });
    expect(await writeAs('second-in-task', { projectId: 'panel-work', taskId }, 'todo_add', { list: TASK, receipt: 't-add', items: [{ title: 'Document the selector' }] }))
      .toMatchObject({ ok: true, list: TASK, rev: 4 });
  }, 60_000);

  test('a session reaches its own task and project only', async () => {
    fx.model.say(BETA,
      [{ name: 'todo_list', args: { list: TASK } }],
      [{ name: 'todo_add', args: { list: TASK, receipt: 'beta-task', items: [{ title: 'Write into another task' }] } }],
      [{ name: 'todo_add', args: { list: `session:${alpha}`, receipt: 'beta-session', items: [{ title: 'Write into another session' }] } }],
      'Noted.');
    await fx.send(beta, 'Look at the project plan.');
    const [otherTaskRead, otherTaskWrite, otherSession] = resultsOf(BETA, 'Look at the project plan.');
    // Another task's list, and another session's, are neither read nor written.
    expect(errorsOf(otherTaskRead)).toMatch(/outside the readable scope/);
    expect(errorsOf(otherTaskWrite)).toMatch(/outside the writable scope/);
    expect(errorsOf(otherSession)).toMatch(/outside the writable scope/);
    expect(fx.model.of(BETA)[0].system).toContain(`${DEFAULT_TASK} (this task's) and ${PROJECT} (this project's)`);

    // An unfiled session has General's lists, to add to like any project's, and no other project's.
    fx.model.say(GAMMA,
      [{ name: 'todo_add', args: { list: 'project:general', receipt: 'gamma-general', items: [{ title: 'Tidy the unfiled sessions' }] } }],
      [{ name: 'todo_list', args: { list: PROJECT } }],
      [{ name: 'todo_add', args: { list: PROJECT, receipt: 'gamma-project', items: [{ title: 'Write into another project' }] } }],
      [{ name: 'todo_update', args: { list: PROJECT, receipt: 'gamma-note', changes: [{ ref: 'Release the panel', note: 'From another project.' }] } }],
      [{ name: 'todo_list', args: { list: 'project:general' } }],
      'Done.');
    await fx.send(gamma, 'Look around.');
    const [own, foreignRead, foreignWrite, foreignNote, general] = resultsOf(GAMMA, 'Look around.');
    expect(own).toMatchObject({ ok: true, list: 'project:general', rev: 1 });
    expect(errorsOf(foreignRead)).toMatch(/outside the readable scope/);
    expect(errorsOf(foreignWrite)).toMatch(/outside the writable scope/);
    expect(errorsOf(foreignNote)).toMatch(/outside the writable scope/);
    expect(general.outline).toContain('Tidy the unfiled sessions');
    expect((await fx.snapshot('project:general')).elements).toMatchObject([{ title: 'Tidy the unfiled sessions', createdBy: { id: gamma } }]);

    expect((await fx.snapshot(TASK)).rev).toBe(4);
    expect((await fx.snapshot(PROJECT)).rev).toBe(7);
    expect((await fx.snapshot(PROJECT)).elements.map((e) => e.title).sort()).toEqual(['Check the installer', 'Gate the release', 'Release the panel']);
    expect((await fx.snapshot(`session:${alpha}`)).rev).toBe(1);
  }, 60_000);

  test('a delegate reads the wider lists and writes none of them', async () => {
    const seen: Record<string, any> = {};
    fx.claude = async (_run, _lease, client) => {
      seen.read = await client.call('todo_list', { list: PROJECT });
      seen.write = await client.call('todo_add', { list: TASK, receipt: 'cc-task', items: [{ title: 'Claude Code writes the task list' }] });
      seen.note = await client.call('todo_update', { list: PROJECT, receipt: 'cc-project', changes: [{ ref: 'Release the panel', note: 'A delegate was here.' }] });
      return 'Read the plans.';
    };
    fx.model.say(ALPHA,
      [{ name: 'run_subagent', args: { persona: 'builder', instruction: 'Read the task plan and report what is open.' } }],
      [{ name: 'run_coding_agent', args: { provider: 'claude-code', instruction: 'Check the project plan against the code and report.', access: 'read-only' } }],
      'Both reported.');
    fx.model.say('builder',
      [{ name: 'todo_list', args: { list: TASK } }],
      [{ name: 'todo_add', args: { list: TASK, receipt: 'builder-task', items: [{ title: 'A persona writes the task list' }] } }],
      [{ name: 'todo_update', args: { list: PROJECT, receipt: 'builder-project', changes: [{ ref: 'Release the panel', status: 'finished' }] } }],
      [{ name: 'finalize', args: { report: 'Two elements are open in the task plan.' } }]);
    const before = { task: (await fx.snapshot(TASK)).rev, project: (await fx.snapshot(PROJECT)).rev };

    await fx.send(alpha, 'Have the plans read.');
    expect(fx.model.pending(ALPHA)).toBe(0);
    expect(fx.model.pending('builder')).toBe(0);

    const [personaRead, personaWrite, personaStatus] = fx.model.of('builder').slice(1).map(lastResult);
    expect(personaRead.outline).toContain('Ship the scope selector');
    expect(errorsOf(personaWrite)).toMatch(/outside the writable scope/);
    expect(errorsOf(personaStatus)).toMatch(/outside the writable scope/);

    expect(seen.read.json.outline).toContain('Release the panel');
    expect(errorsOf(seen.write.json)).toMatch(/outside the writable scope/);
    expect(errorsOf(seen.note.json)).toMatch(/outside the writable scope/);
    // Its run: one writable list (its caller's, inside its binding), three readable; told so.
    const started = fx.claudeRuns.at(-1)!;
    expect(started.run.todo?.scope).toEqual({
      defaultList: `session:${alpha}`, writableLists: [`session:${alpha}`], readableLists: [`session:${alpha}`, TASK, PROJECT], requireBinding: true,
    });
    expect(started.instructions).toContain(`${TASK} (this task's) and ${PROJECT} (this project's). You can read one with todo_list`);
    expect(started.instructions).not.toContain('Write to one only by naming');

    expect({ task: (await fx.snapshot(TASK)).rev, project: (await fx.snapshot(PROJECT)).rev }).toEqual(before);
  }, 60_000);
});

describe('what is deferred is refused', () => {
  test('a prerequisite or a parent in another list is refused, and nothing is written', async () => {
    const own = await byTitle('Draw the selector', `session:${alpha}`);
    const shared = await byTitle('Ship the scope selector', TASK);
    const before = { session: await fx.snapshot(`session:${alpha}`), task: await fx.snapshot(TASK) };
    fx.model.say(ALPHA,
      // A session element waiting for a task element, by id and by title.
      [{ name: 'todo_update', args: { receipt: 'cross-1', changes: [{ ref: 'Draw the selector', addRequires: [shared.id] }] } }],
      [{ name: 'todo_update', args: { receipt: 'cross-2', changes: [{ ref: 'Draw the selector', addRequires: ['Ship the scope selector'] }] } }],
      // A task element waiting for a session element.
      [{ name: 'todo_update', args: { list: TASK, receipt: 'cross-3', changes: [{ ref: 'Write the selector tests', addRequires: [own.id] }] } }],
      // A new element born with a prerequisite in another list.
      [{ name: 'todo_add', args: { receipt: 'cross-4', items: [{ title: 'Depend on the task plan', requires: [shared.id] }] } }],
      // A move under an element of another list, and an element named in a list it is not in.
      [{ name: 'todo_update', args: { receipt: 'cross-5', changes: [{ ref: 'Draw the selector', parent: shared.id }] } }],
      [{ name: 'todo_update', args: { list: TASK, receipt: 'cross-6', changes: [{ ref: own.id, note: 'Moved here.' }] } }],
      // There is no field that names a destination list.
      [{ name: 'todo_update', args: { receipt: 'cross-7', changes: [{ ref: 'Draw the selector', toList: TASK }] } }],
      'None of that is possible.');
    await fx.send(alpha, 'Tie the two plans together.');
    expect(fx.model.pending(ALPHA)).toBe(0);

    const results = resultsOf(ALPHA, 'Tie the two plans together.');
    expect(results).toHaveLength(7);
    for (const result of results) expect(result.ok).toBe(false);
    // Named in a list it is not in, an element is said to belong to another list: in the session's own list and in the task's alike.
    for (const i of [0, 1, 2, 3, 4, 5]) expect(errorsOf(results[i]), String(i)).toMatch(/belongs to another list.*cross-list prerequisites and moves are not supported/);
    expect(errorsOf(results[6])).toMatch(/toList/);

    // Not half-done: neither list moved, and no link or parent was recorded.
    const after = { session: await fx.snapshot(`session:${alpha}`), task: await fx.snapshot(TASK) };
    expect(after.session.rev).toBe(before.session.rev);
    expect(after.task.rev).toBe(before.task.rev);
    expect(after.session.elements).toEqual(before.session.elements);
    expect(after.task.elements).toEqual(before.task.elements);
    expect(after.session.elements.find((e) => e.id === own.id)).toMatchObject({ parent: null, requires: [] });
    // And there is no route to write through.
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const res = await fetch(`${fx.base}/api/todos/list?list=${TASK}`, { method, headers: { 'x-api-key': API_KEY, 'content-type': 'application/json' }, body: method === 'DELETE' ? undefined : '{}' });
      expect(res.status, method).toBe(404);
    }
  }, 60_000);
});

describe('the list stream', () => {
  test('one connection follows several lists and names the one that moved', async () => {
    const stream = await follow([`session:${alpha}`, TASK, PROJECT]);
    try {
      expect(stream.status).toBe(200);
      await until(() => stream.frames.length >= 3);
      expect(stream.frames.slice(0, 3)).toEqual([
        { list: `session:${alpha}`, rev: (await fx.snapshot(`session:${alpha}`)).rev },
        { list: TASK, rev: 4 },
        { list: PROJECT, rev: 7 },
      ]);
      // A session's note on another session's element in the project's list is announced on that list.
      const written = await writeAs(beta, { projectId: 'panel-work' }, 'todo_update', { list: PROJECT, receipt: 'stream-note', changes: [{ ref: 'Release the panel', note: 'Seen on the stream.' }] });
      expect(written).toMatchObject({ ok: true, list: PROJECT, rev: 8 });
      await until(() => stream.frames.length >= 4);
      expect(stream.frames[3]).toEqual({ list: PROJECT, rev: 8 });
      // A refused change announces nothing: it wrote nothing.
      expect(errorsOf(await writeAs(beta, { projectId: 'panel-work' }, 'todo_update', { list: PROJECT, receipt: 'stream-refused', changes: [{ ref: 'Release the panel', status: 'cancelled', note: 'Not written.' }] })))
        .toMatch(notYours('Release the panel', 'status'));
      expect((await fx.snapshot(PROJECT)).rev).toBe(8);
      expect(stream.frames).toHaveLength(4);
      expect(stream.ended()).toBe(false);
    } finally { stream.close(); }
    await until(() => fx.todos.subscriberCount(PROJECT) === 0);

    const nine = Array.from({ length: 9 }, (_, i) => `session:s${i}`);
    expect((await follow(nine)).status).toBe(400);
    expect((await follow([TASK, 'nonsense'])).status).toBe(400);
    expect(fx.todos.subscriberCount(TASK)).toBe(0);
  }, 60_000);
});

describe('deleting a task or a project', () => {
  test('a deleted task takes its list, and only its list, and the stream that followed it ends', async () => {
    const before = { project: await fx.snapshot(PROJECT), session: await fx.snapshot(`session:${alpha}`) };
    expect((await fx.snapshot(TASK)).elements).toHaveLength(3);
    const stream = await follow([`session:${alpha}`, TASK]);
    await until(() => stream.frames.length >= 2);

    // `force=1`: the fixture runs no knowledge base, and the route refuses to delete a scope whose knowledge it cannot reach.
    const res = await fx.delete(`/api/tasks/${encodeURIComponent(taskId)}?force=1`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ deleted: { projectIds: [], taskIds: [taskId] }, todosDeleted: 1, movedTo: { projectId: 'panel-work', taskId: 'panel-work:default' } });
    expect(getWorkspaceRegistry().getTask(taskId)).toBeUndefined();

    // The list is gone: an address nobody has written. Its revisions start
    // over, which no invalidation could say, so the stream was ended.
    expect(await fx.snapshot(TASK)).toMatchObject({ rev: 0, elements: [], counts: { total: 0 } });
    await until(() => stream.ended());
    expect(fx.todos.subscriberCount(TASK)).toBe(0);
    expect(fx.todos.subscriberCount(`session:${alpha}`)).toBe(0);
    // The project's list and the session's own are untouched.
    expect(await fx.snapshot(PROJECT)).toEqual(before.project);
    expect(await fx.snapshot(`session:${alpha}`)).toEqual(before.session);
    // The session is re-filed; the server now names the Default task's list.
    expect((await fx.get(`/api/todos/scopes?sessionId=${alpha}`)).body.scopes.map((s: { list: string }) => s.list))
      .toEqual([`session:${alpha}`, DEFAULT_TASK, PROJECT]);

    // A task created under the same name gets the same id, and a list with no
    // past: no elements, no revisions, and the old receipts are not remembered.
    const again = getWorkspaceRegistry().createTask({ projectId: 'panel-work', name: 'Scope selector' });
    expect(again.id).toBe(taskId);
    expect((await fx.get(`/api/todos/list?list=${TASK}`)).body).toMatchObject({ rev: 0, elements: [] });
    // Alpha used the receipt `task-1` in the old list, for another batch: remembered, it would refuse this one.
    const fresh = await writeAs(alpha, { projectId: 'panel-work', taskId }, 'todo_add', { list: TASK, receipt: 'task-1', items: [{ title: 'Start the selector over' }] });
    expect(fresh).toMatchObject({ ok: true, list: TASK, rev: 1, replayed: false });
    expect((await fx.snapshot(TASK)).elements.map((e) => e.title)).toEqual(['Start the selector over']);
  }, 60_000);

  test('a store that cannot remove the lists stops the deletion before the registry entry goes, and the answer says where it stopped', async () => {
    const before = { project: await fx.snapshot(PROJECT), task: await fx.snapshot(TASK) };
    const failing = vi.spyOn(fx.todos, 'purgeScopes').mockRejectedValueOnce(new Error('the TODO store is read-only'));
    try {
      const res = await fx.delete('/api/projects/panel-work?force=1');
      expect(res.status).toBe(500);
      expect(failing).toHaveBeenCalledWith({ projectIds: ['panel-work'], taskIds: expect.arrayContaining(['panel-work:default', taskId]) });
      expect(res.body).toMatchObject({
        partial: true,
        deletion: {
          kind: 'project', id: 'panel-work', attempts: 1,
          completed: [{ step: 'knowledge', removed: 0 }, { step: 'rules', removed: 0 }, { step: 'artifacts', removed: 0 }],
          failed: { step: 'todos', error: 'the TODO store is read-only' },
          notAttempted: ['registry', 'sessions'],
        },
      });
      expect(res.body.error).toMatch(/only partly deleted.*Removing its TODO lists failed: the TODO store is read-only.*Send the same DELETE again/s);
    } finally { failing.mockRestore(); }
    expect(getWorkspaceRegistry().getProject('panel-work')).toBeDefined();
    expect(getWorkspaceRegistry().getTask(taskId)).toBeDefined();
    expect(await fx.snapshot(PROJECT)).toEqual(before.project);
    expect(await fx.snapshot(TASK)).toEqual(before.task);
    // It stays listed as pending until the same DELETE finishes it (the next test).
    expect((await fx.get('/api/projects/deletions')).body.pending).toMatchObject([{ kind: 'project', id: 'panel-work', failed: { step: 'todos' } }]);
    expect((await fx.get('/api/projects')).body.projects.find((p: { id: string }) => p.id === 'panel-work').deletionPending).toMatchObject({ failed: { step: 'todos' } });
  }, 60_000);

  test('a deleted project takes its list and its tasks\' lists; session lists stay with their re-filed sessions', async () => {
    expect(await writeAs(beta, { projectId: 'panel-work' }, 'todo_add', { list: DEFAULT_TASK, receipt: 'default-1', items: [{ title: 'Sort the unsorted work' }] }))
      .toMatchObject({ ok: true, list: DEFAULT_TASK, rev: 1 });
    // A run minted while the project was there, as a turn in flight holds one.
    const held = sessionTodoRun(beta, 'Chat', { projectId: 'panel-work' });
    expect(held.scope.writableLists).toEqual([`session:${beta}`, DEFAULT_TASK, PROJECT]);
    const sessions = { alpha: await fx.snapshot(`session:${alpha}`), beta: await fx.snapshot(`session:${beta}`) };
    const general = await fx.snapshot('project:general');
    expect(general.elements.map((e) => e.title)).toEqual(['Tidy the unfiled sessions']);
    const stream = await follow([PROJECT]);
    await until(() => stream.frames.length >= 1);

    const res = await fx.delete('/api/projects/panel-work?force=1');
    expect(res.status).toBe(200);
    // The project's own, the Default task's and the recreated task's.
    expect(res.body).toMatchObject({ todosDeleted: 3, movedTo: { projectId: 'general', taskId: 'general:default' }, attempts: 2 });
    expect(res.body.todosKept).toBeUndefined();
    expect((await fx.get('/api/projects/deletions')).body.pending).toEqual([]);
    // The loaded sessions were re-filed with the stored ones.
    for (const session of [alpha, beta]) expect(fx.manager.getSession(session)!.getHead().metadata).toMatchObject({ projectId: 'general', taskId: 'general:default' });
    expect(getWorkspaceRegistry().getProject('panel-work')).toBeUndefined();
    for (const list of [PROJECT, TASK, DEFAULT_TASK]) expect(await fx.snapshot(list), list).toMatchObject({ rev: 0, elements: [] });
    await until(() => stream.ended());

    // Nothing else went: the sessions' own lists, and another project's.
    expect(await fx.snapshot(`session:${alpha}`)).toEqual(sessions.alpha);
    expect(await fx.snapshot(`session:${beta}`)).toEqual(sessions.beta);
    expect(await fx.snapshot('project:general')).toEqual(general);
    // The sessions are filed under General now, and are told so.
    for (const session of [alpha, beta]) {
      expect((await fx.get(`/api/todos/scopes?sessionId=${session}`)).body.scopes.map((s: { list: string }) => s.list))
        .toEqual([`session:${session}`, 'task:general:default', 'project:general']);
    }
    // A session that was filed there cannot write the list back under the old
    // address: a project created under the name later starts with none.
    fx.model.say(ALPHA,
      [{ name: 'todo_add', args: { list: PROJECT, receipt: 'after-delete', items: [{ title: 'Write to the deleted project' }] } }],
      [{ name: 'todo_list', args: { list: 'project:general' } }],
      'The project is gone.');
    await fx.send(alpha, 'Add to the project plan.');
    const [stale, moved] = resultsOf(ALPHA, 'Add to the project plan.');
    expect(errorsOf(stale)).toMatch(/outside the writable scope/);
    expect(moved.outline).toContain('Tidy the unfiled sessions');
    const turn = fx.model.of(ALPHA).find((r) => r.lastUser.startsWith('Add to the project plan.'))!;
    expect(turn.system).toContain("task:general:default (this task's) and project:general (this project's)");
    expect(turn.system).not.toContain(PROJECT);
    expect(await fx.snapshot(PROJECT)).toMatchObject({ rev: 0, elements: [] });
    // The run minted before the deletion lost both lists, to write and to read: its grant does not outlive them.
    expect(held.scope.writableLists).toEqual([`session:${beta}`]);
    expect(held.scope.readableLists).toEqual([`session:${beta}`]);
    for (const list of [PROJECT, DEFAULT_TASK]) {
      expect(errorsOf(JSON.parse(String(await runWithTodoRun(held, () => hosted.todo_add.executor({ list, receipt: `held-${list}`, items: [{ title: 'Written through a stale grant' }] }))))), list)
        .toMatch(/outside the writable scope/);
      expect(await fx.snapshot(list), list).toMatchObject({ rev: 0, elements: [] });
    }

    // General cannot be deleted, and its list is not touched by the attempt.
    expect((await fx.delete('/api/projects/general?force=1')).status).toBe(409);
    expect(await fx.snapshot('project:general')).toEqual(general);
  }, 60_000);
});

describe('deleting a session', () => {
  test('its own list goes with it; a finished persona run bound into it does not keep it; wider lists stay', async () => {
    const DELTA = 'FIXTURE-CHAT-DELTA';
    const delta = await fx.chat(DELTA);
    fx.model.say(DELTA,
      [{ name: 'todo_add', args: { receipt: 'd-own', items: [{ title: 'Measure the panel' }] } }],
      [{ name: 'run_subagent', args: { persona: 'builder', instruction: 'Measure the panel and report.', todo: 'Measure the panel' } }],
      [{ name: 'todo_add', args: { list: 'project:general', receipt: 'd-general', items: [{ title: 'Keep the measurements' }] } }],
      // General's list is shared like any project's: what gamma added there is not delta's to drop.
      [{ name: 'todo_update', args: { list: 'project:general', receipt: 'd-drop', changes: [{ ref: 'Tidy the unfiled sessions', status: 'rejected', note: 'Not delta\'s concern.' }] } }],
      'Measured.');
    fx.model.say('builder', [{ name: 'finalize', args: { report: 'Measured: 320 px.' } }]);
    await fx.send(delta, 'Measure it.');
    expect((await fx.snapshot(`session:${delta}`)).elements.map((e) => e.title)).toEqual(['Measure the panel']);
    const [, , kept, dropped] = resultsOf(DELTA, 'Measure it.');
    expect(kept).toMatchObject({ ok: true, list: 'project:general' });
    expect(errorsOf(dropped)).toMatch(notYours('Tidy the unfiled sessions', 'status'));
    const general = await fx.snapshot('project:general');
    expect(general.elements.map((e) => [e.title, e.status, e.createdBy.id])).toEqual([['Tidy the unfiled sessions', 'new', gamma], ['Keep the measurements', 'new', delta]]);

    expect(await fx.manager.deleteSession(delta)).toBe(true);
    expect(await fx.snapshot(`session:${delta}`)).toMatchObject({ rev: 0, elements: [] });
    expect(fx.todos.detachedLists()).toEqual([]);
    // What it added to its project's list belongs to the project, and stays.
    expect(await fx.snapshot('project:general')).toEqual(general);
  }, 60_000);

  test('a list a delegate\'s session is still bound into is detached, not destroyed', async () => {
    const EPSILON = 'FIXTURE-CHAT-EPSILON';
    const epsilon = await fx.chat(EPSILON);
    fx.claude = async (_run, _lease, client) => {
      await client.call('todo_update', { receipt: 'e-start', changes: [{ ref: 'Port the selector', status: 'in_progress' }] });
      return 'Started the port.';
    };
    fx.model.say(EPSILON,
      [{ name: 'todo_add', args: { receipt: 'e-own', items: [{ title: 'Port the selector' }, { title: 'Review the port' }] } }],
      [{ name: 'run_coding_agent', args: { provider: 'claude-code', instruction: 'Port the selector and report.', access: 'read-only', todo: 'Port the selector' } }],
      'Ported.');
    await fx.send(epsilon, 'Port it.');
    const delegate = fx.claudeRuns.at(-1)!.run.sessionId!;
    const before = await fx.snapshot(`session:${epsilon}`);
    const port = before.elements.find((e) => e.title === 'Port the selector')!;
    const stream = await follow([`session:${epsilon}`]);
    await until(() => stream.frames.length >= 1);

    try {
      expect(await fx.manager.deleteSession(epsilon)).toBe(true);
      expect(fx.manager.getSession(epsilon)).toBeFalsy();
      // Whole: every element, every note, the revision and the binding.
      expect(await fx.snapshot(`session:${epsilon}`)).toEqual(before);
      expect(await fx.todos.bindingOf(delegate)).toMatchObject({ list: `session:${epsilon}`, elementId: port.id });
      expect(fx.todos.detachedLists()).toMatchObject([{ list: `session:${epsilon}`, neededBy: [delegate] }]);
      expect(stream.ended()).toBe(false);
      // The delegate's session still opens on it, at its element.
      expect((await fx.get(`/api/todos?sessionId=${delegate}`)).body).toMatchObject({ list: `session:${epsilon}`, focus: port.id, rev: before.rev });

      // Deleting the delegate's session removes nothing of its caller's list.
      expect(await fx.manager.deleteSession(delegate)).toBe(true);
      expect(await fx.snapshot(`session:${epsilon}`)).toEqual(before);
      expect(stream.ended()).toBe(false);
      // Nothing needs it now: the explicit purge passes the reference check, and the stream that followed it ends.
      expect(await fx.todos.retireDetached()).toEqual([`session:${epsilon}`]);
      expect(await fx.snapshot(`session:${epsilon}`)).toMatchObject({ rev: 0, elements: [] });
      expect(fx.todos.detachedLists()).toEqual([]);
      await until(() => stream.ended());
    } finally { stream.close(); }
  }, 60_000);
});
