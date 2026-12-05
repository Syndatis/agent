/**
 * The TODO, end to end on the server: a native chat that plans and delegates
 * to a persona, to a Claude Code run and to a Codex run, each of which reads
 * the list, adds to it, notes on it, is refused over a prerequisite and
 * closes its work through the `todo_*` tools; then the retired `task_*`
 * names, compaction, a dashboard pause and resume across a restart, staleness
 * and the deletion of a session.
 *
 * See todoFixture.ts for what is real here and what stands in.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { TODO_DELEGATE_PROTOCOL, TODO_PROTOCOL } from '@syndatis-agent/core/services/todo/index';
import type { TodoElement } from '@syndatis-agent/core/services/todo/index';

import { CODEX_PLAN_OFF, CODEX_TODO_LINE } from '../../src/services/coding/todo.js';
import type { ChatSession } from '../../src/sessions/ChatSession.js';

import { TodoFixture, until, type ModelRequest } from './todoFixture.js';

const CHAT = 'FIXTURE-CHAT-MAIN';
let fx: TodoFixture;
let chat: string;
const list = () => `session:${chat}`;
const byTitle = async (title: string, of = list()): Promise<TodoElement> => {
  const element = (await fx.snapshot(of)).elements.find((e) => e.title === title);
  if (!element) throw new Error(`No element "${title}" in ${of}`);
  return element;
};
/** The result of the newest tool call a request shows. */
const lastResult = (request: ModelRequest): any => request.toolResults.at(-1);
/** What a Codex command line carries as developer instructions (a `-c developer_instructions=<TOML string>` pair). */
const developerInstructions = (args: string[]): string => {
  const value = args.find((a, i) => args[i - 1] === '-c' && a.startsWith('developer_instructions='));
  return value ? JSON.parse(value.slice('developer_instructions='.length)) as string : '';
};
const errorsOf = (result: any): string => (result?.errors ?? []).map((e: { error: string }) => e.error).join(' | ');

beforeAll(async () => {
  fx = await new TodoFixture('lifecycle').start();
  fx.persona({ id: 'builder', name: 'Builder', prompt: 'FIXTURE-PERSONA-BUILDER. You build what you are assigned.' });
  chat = await fx.chat(CHAT);
}, 60_000);
afterAll(async () => { await fx.stop(); }, 60_000);
afterEach(() => { expect(fx.model.unanswered).toEqual([]); });

describe('a native chat delegating to a persona', () => {
  test('the chat plans, is refused over a prerequisite, and the persona works inside the element it was given', async () => {
    const running: { chat?: ReadonlySet<string>; persona?: ReadonlySet<string> } = {};
    fx.model.say(CHAT,
      [{ name: 'todo_add', args: { receipt: 'plan', items: [{ title: 'Build the panel' }, { title: 'Review the panel', requires: ['Build the panel'] }] } }],
      [{ name: 'todo_update', args: { receipt: 'early', changes: [{ ref: 'Review the panel', status: 'in_progress' }] } }],
      () => { running.chat = fx.todos.runningRunIds(); return [{ name: 'run_subagent', args: { persona: 'builder', instruction: 'Build the panel in the desktop app and report.', todo: 'Build the panel' } }]; },
      [{ name: 'todo_update', args: { receipt: 'review', changes: [{ ref: 'Review the panel', status: 'in_progress' }] } }],
      'The panel is built and under review.');
    fx.model.say('builder',
      [{ name: 'todo_list', args: {} }],
      () => { running.persona = fx.todos.runningRunIds(); return [{ name: 'todo_update', args: { receipt: 'b-start', changes: [{ ref: 'Build the panel', status: 'in_progress' }] } }]; },
      [{ name: 'todo_add', args: { receipt: 'b-add', items: [{ title: 'Add the hide button' }, { title: 'Check the hide button', requires: ['Add the hide button'] }] } }],
      [{ name: 'todo_update', args: { receipt: 'b-early', changes: [{ ref: 'Check the hide button', status: 'in_progress' }] } }],
      [{ name: 'todo_update', args: { receipt: 'b-outside', changes: [{ ref: 'Review the panel', note: 'This one is not mine.' }] } }],
      [{ name: 'todo_update', args: { receipt: 'b-done', changes: [
        { ref: 'Add the hide button', status: 'finished', note: 'Button added to the header.' },
        { ref: 'Check the hide button', status: 'finished', note: 'Stays hidden after a reload.' },
        { ref: 'Build the panel', status: 'finished', outcome: 'Panel built; it hides and stays hidden.' },
      ] } }],
      [{ name: 'finalize', args: { report: 'Built the panel.' } }]);

    await fx.send(chat, 'Ship the panel.');
    expect(fx.model.pending(CHAT)).toBe(0);
    expect(fx.model.pending('builder')).toBe(0);

    // The chat: the fixed protocol in its system prompt, the tools in front of
    // it, and no digest while its list is empty.
    const chatRequests = fx.model.of(CHAT);
    expect(chatRequests[0].system).toContain(`## TODO\n${TODO_PROTOCOL}`);
    expect(chatRequests[0].system).not.toContain('<todo-digest>');
    expect(chatRequests[0].tools).toEqual(expect.arrayContaining(['todo_add', 'todo_list', 'todo_update', 'run_subagent']));
    expect(chatRequests[0].lastUser).toBe('Ship the panel.');
    expect(lastResult(chatRequests[1])).toMatchObject({ ok: true, list: list(), rev: 1 });
    // Its prerequisite refusal.
    expect(lastResult(chatRequests[2]).ok).toBe(false);
    expect(errorsOf(lastResult(chatRequests[2]))).toMatch(/"Review the panel" is blocked by Build the panel/);
    // The same start, once the prerequisite is finished.
    expect(lastResult(chatRequests[4])).toMatchObject({ ok: true });

    // The persona: the short protocol in its system prompt, its element and the
    // digest with its assignment, never in the system prompt.
    const persona = fx.model.of('builder');
    expect(persona[0].system).toContain(`## TODO\n${TODO_DELEGATE_PROTOCOL}`);
    // A real protocol first: `not.toContain(undefined)` would match the word "undefined" and pass.
    expect(TODO_PROTOCOL).toContain("This session's work plan is the TODO tree");
    expect(persona[0].system).not.toContain(TODO_PROTOCOL);
    expect(persona[0].system).not.toContain('Your element:');
    expect(persona[0].lastUser).toContain('Build the panel in the desktop app and report.');
    expect(persona[0].lastUser).toMatch(/<todo-digest>\nYour element: Build the panel \[td_[0-9a-f-]+\]/);
    expect(persona[0].tools).toEqual(expect.arrayContaining(['todo_add', 'todo_list', 'todo_update', 'finalize']));
    // It reads the whole list, not only its own part.
    expect(lastResult(persona[1]).outline).toContain('Review the panel');
    expect(lastResult(persona[1]).outline).toContain('blocked: waits for Build the panel');
    expect(lastResult(persona[3])).toMatchObject({ ok: true });
    expect(errorsOf(lastResult(persona[4]))).toMatch(/"Check the hide button" is blocked by Add the hide button/);
    // Outside its own element, and writable: the caller's plan is the work.
    expect(lastResult(persona[5])).toMatchObject({ ok: true });
    expect(lastResult(persona[6])).toMatchObject({ ok: true });

    // What is on file.
    const snapshot = await fx.snapshot(list());
    const status = Object.fromEntries(snapshot.elements.map((e) => [e.title, e.status]));
    expect(status).toEqual({ 'Build the panel': 'finished', 'Review the panel': 'in_progress', 'Add the hide button': 'finished', 'Check the hide button': 'finished' });
    const build = await byTitle('Build the panel');
    expect(build.outcome).toBe('Panel built; it hides and stays hidden.');
    expect((await byTitle('Add the hide button')).parent).toBe(build.id);
    expect((await byTitle('Check the hide button')).parent).toBe(build.id);
    // Who wrote what: the chat under its session id, the persona under its run.
    expect(build.createdBy).toMatchObject({ kind: 'agent', id: chat, label: 'Chat' });
    const personaActor = (await byTitle('Add the hide button')).createdBy;
    expect(personaActor).toMatchObject({ kind: 'agent', id: 'persona:builder', label: 'Builder' });
    expect(personaActor.runId).toBeTruthy();
    // The persona noted the sibling work it did not own — which it may now do.
    expect((await byTitle('Review the panel')).notes.some((n) => n.by.runId === personaActor.runId)).toBe(true);
    expect((await byTitle('Review the panel')).owner).toMatchObject({ id: chat, label: 'Chat' });
    // Its binding: one run, one assignment, written before it started.
    const binding = await (await fx.todos.store()).binding(personaActor.runId!);
    expect(binding).toMatchObject({ list: list(), elementId: build.id });
    expect(Date.parse(binding!.at)).toBeLessThanOrEqual(Date.parse(build.notes.find((n) => n.to === 'in_progress')!.at));

    // Live run state, as the server supplies it for the "stale" flag.
    expect(running.chat?.has(chat)).toBe(true);
    expect(running.persona?.has(personaActor.runId!)).toBe(true);
    expect(fx.todos.runningRunIds().has(personaActor.runId!)).toBe(false);
    expect(fx.todos.runningRunIds().has(chat)).toBe(false);

    // The session log has no TODO event: clients learn of changes from the list stream.
    expect(fx.events(chat).filter((e) => /todo/i.test(e.type))).toEqual([]);
  }, 60_000);
});

describe('a Claude Code run', () => {
  test('gets the tools always loaded, the short protocol and its element, and writes the whole list', async () => {
    const seen: Record<string, any> = {};
    fx.claude = async (_run, _lease, client) => {
      seen.list = await client.call('todo_list', {});
      seen.start = await client.call('todo_update', { receipt: 'cc-start', changes: [{ ref: 'Port the decoder', status: 'in_progress' }] });
      seen.add = await client.call('todo_add', { receipt: 'cc-add', items: [{ title: 'Map the old entry points' }, { title: 'Switch the callers over', requires: ['Map the old entry points'] }] });
      seen.early = await client.call('todo_update', { receipt: 'cc-early', changes: [{ ref: 'Switch the callers over', status: 'in_progress' }] });
      seen.note = await client.call('todo_update', { receipt: 'cc-note', changes: [{ ref: 'Map the old entry points', note: 'Three entry points; one is unused.' }] });
      // Another element of the caller's plan: a note is its to write, the status is Chat's while it holds it.
      seen.outside = await client.call('todo_update', { receipt: 'cc-outside', changes: [{ ref: 'Review the panel', note: 'The decoder is ported; the review can start.' }] });
      seen.owned = await client.call('todo_update', { receipt: 'cc-owned', changes: [{ ref: 'Review the panel', status: 'finished' }] });
      seen.root = await client.call('todo_add', { receipt: 'cc-root', items: [{ title: 'Slip in a root element', parent: null }] });
      seen.otherList = await client.call('todo_add', { list: 'session:someone-else', receipt: 'cc-list', items: [{ title: 'Write to another list' }] });
      seen.done = await client.call('todo_update', { receipt: 'cc-done', changes: [
        { ref: 'Map the old entry points', status: 'finished', note: 'Mapped.' },
        { ref: 'Switch the callers over', status: 'finished', note: 'All callers use the new API.' },
        { ref: 'Port the decoder', status: 'finished', outcome: 'Decoder ported; callers switched.' },
      ] });
      return 'Ported the decoder.';
    };
    fx.model.say(CHAT,
      [{ name: 'todo_add', args: { receipt: 'plan-2', items: [{ title: 'Port the decoder' }] } }],
      [{ name: 'run_coding_agent', args: { provider: 'claude-code', instruction: 'Port the decoder to the new API and report.', access: 'read-only', todo: 'Port the decoder' } }],
      'The decoder is ported.');

    await fx.send(chat, 'Now port the decoder.');
    expect(fx.model.pending(CHAT)).toBe(0);

    // The chat's own input now carries the digest: its list is no longer empty.
    const turn = fx.model.of(CHAT).find((r) => r.lastUser.startsWith('Now port the decoder.'))!;
    expect(turn.lastUser).toMatch(/^Now port the decoder\.\n\n<todo-digest>\nTODO now \(session:/);
    expect(turn.lastUser).toContain('Working on: Review the panel');
    expect(turn.system).not.toContain('<todo-digest>');
    // The transcript keeps the user's own words.
    const session = fx.manager.getSession(chat) as ChatSession;
    expect(session.recentMessages(50).filter((m) => m.role === 'user').at(-1)?.content).toBe('Now port the decoder.');

    const started = fx.claudeRuns.at(-1)!;
    // Always loaded, each tool on its own, as the skill tools are; the knowledge tools beside them are not.
    const todoTools = started.tools.filter((t) => t.name.startsWith('todo_'));
    expect(todoTools.map((t) => t.name).sort()).toEqual(['todo_add', 'todo_list', 'todo_update']);
    for (const tool of todoTools) expect(tool._meta).toEqual({ 'anthropic/alwaysLoad': true });
    const alwaysLoaded = started.tools.filter((t) => t._meta !== undefined).map((t) => t.name).sort();
    expect(alwaysLoaded).toEqual(['skill_list', 'skill_read', 'skill_use', 'todo_add', 'todo_list', 'todo_update']);
    expect(started.tools.some((t) => t.name === 'hardware_queue')).toBe(true);
    // The short protocol with the run's instructions; its element with its input.
    expect(started.instructions).toContain(`## TODO\n${TODO_DELEGATE_PROTOCOL}`);
    expect(started.instructions).not.toContain('Your element:');
    expect(started.run.prompt).toMatch(/<todo-digest>\nYour element: Port the decoder \[td_/);
    expect(started.run.access).toBe('read-only');
    expect(started.run.todo?.scope).toMatchObject({ defaultList: list(), writableLists: [list()], requireBinding: true });
    expect(started.run.todo?.actor).toMatchObject({ kind: 'agent', label: 'Claude Code', runId: started.run.sessionId });

    expect(seen.list.json.outline).toContain('Review the panel');
    for (const ok of ['start', 'add', 'note', 'done']) expect(seen[ok], ok).toMatchObject({ isError: false, json: { ok: true } });
    expect(seen.early.isError).toBe(true);
    expect(errorsOf(seen.early.json)).toMatch(/"Switch the callers over" is blocked by Map the old entry points/);
    // A parent element outside its own is writable; a root of its own is not.
    expect(seen.outside).toMatchObject({ isError: false, json: { ok: true } });
    // An element another agent holds keeps its authority: the status is refused.
    expect(errorsOf(seen.owned.json)).toMatch(/"Review the panel" is owned by Chat/);
    expect(errorsOf(seen.root.json)).toMatch(/cannot add a root/);
    expect(errorsOf(seen.otherList.json)).toMatch(/outside the writable scope/);

    const port = await byTitle('Port the decoder');
    expect(port).toMatchObject({ status: 'finished', outcome: 'Decoder ported; callers switched.' });
    expect((await byTitle('Switch the callers over')).parent).toBe(port.id);
    expect((await byTitle('Map the old entry points')).notes.map((n) => n.text)).toEqual(expect.arrayContaining(['Three entry points; one is unused.']));
    expect((await byTitle('Review the panel')).status).toBe('in_progress');
    expect((await fx.snapshot(list())).elements.some((e) => e.title === 'Slip in a root element')).toBe(false);
    // Bound before it started, by its session id, so a resume finds it.
    expect(await (await fx.todos.store()).binding(started.run.sessionId!)).toMatchObject({ list: list(), elementId: port.id });
    // REST answers a delegate's session with its caller's list and its element.
    const rest = await fx.get(`/api/todos?sessionId=${started.run.sessionId}`);
    expect(rest.body).toMatchObject({ list: list(), focus: port.id });
  }, 60_000);
});

describe('a Codex run', () => {
  test('has its own plan tool switched off, works through the TODO tools, and a plan it keeps anyway is shown, not copied', async () => {
    const record = fx.codex({ report: 'Measured the cold start.', steps: [
      { tool: 'todo_list', args: {} },
      { tool: 'todo_update', args: { receipt: 'cx-start', changes: [{ ref: 'Measure the cold start', status: 'in_progress' }] } },
      { tool: 'todo_add', args: { receipt: 'cx-add', items: [{ title: 'Record a baseline' }, { title: 'Compare against the baseline', requires: ['Record a baseline'] }] } },
      { tool: 'todo_update', args: { receipt: 'cx-early', changes: [{ ref: 'Compare against the baseline', status: 'finished', note: 'Skipping ahead.' }] } },
      { plan: [{ text: 'Record a baseline', completed: false }, { text: 'Compare against the baseline', completed: false }] },
      { tool: 'todo_update', args: { receipt: 'cx-note', changes: [{ ref: 'Record a baseline', note: 'Cold start is 412 ms over five runs.' }] } },
      { tool: 'todo_update', args: { receipt: 'cx-outside', changes: [{ ref: 'Port the decoder', note: 'Not mine.' }] } },
      { plan: [{ text: 'Record a baseline', completed: true }, { text: 'Compare against the baseline', completed: false }], event: 'item.updated' },
      { tool: 'todo_update', args: { receipt: 'cx-done', changes: [
        { ref: 'Record a baseline', status: 'finished', note: 'Baseline recorded.' },
        { ref: 'Compare against the baseline', status: 'finished', note: 'Within 3% of the baseline.' },
        { ref: 'Measure the cold start', status: 'finished', outcome: 'Cold start 412 ms, within 3% of the baseline.' },
      ] } },
    ] });
    fx.model.say(CHAT,
      [{ name: 'run_coding_agent', args: { provider: 'codex', instruction: 'Measure the cold start of the server and report.', access: 'read-only', title: 'Measure the cold start' } }],
      'Measured.');

    await fx.send(chat, 'Measure the cold start.');
    expect(fx.model.pending(CHAT)).toBe(0);
    const run = record();

    // The plan tool is switched off on the command line, beside the bridge entry.
    expect(run.args).toContain(CODEX_PLAN_OFF);
    expect(run.args[run.args.indexOf(CODEX_PLAN_OFF) - 1]).toBe('-c');
    expect(run.args.some((a) => a.startsWith('mcp_servers.syndatis_knowledge='))).toBe(true);
    // The protocol reaches Codex as developer instructions, fixed text with
    // no digest; its input carries none of it. The digest and its element
    // come with the assignment.
    const developer = developerInstructions(run.args);
    expect(developer).toContain(`## TODO\n${TODO_DELEGATE_PROTOCOL}`);
    expect(developer).toContain(CODEX_TODO_LINE);
    expect(developer).not.toContain('<todo-digest>');
    expect(run.stdin).not.toContain('## TODO');
    expect(run.stdin).not.toContain(CODEX_TODO_LINE);
    const [head, assignment] = run.stdin.split('User assignment:\n');
    expect(head).toContain('Use the syndatis_knowledge MCP server');
    expect(head).not.toContain('<todo-digest>');
    expect(assignment).toMatch(/^Measure the cold start of the server and report\.\n\n<todo-digest>\nYour element: Measure the cold start \[td_/);
    expect(run.tools.map((t) => t.name).sort()).toEqual(['todo_add', 'todo_list', 'todo_update']);

    const results = Object.fromEntries(run.results.map((r) => [(r.json?.errors ? 'refused:' : '') + JSON.stringify(r.json).length, r]));
    expect(Object.keys(results).length).toBeGreaterThan(0);
    const [read, start, add, early, note, outside, done] = run.results;
    expect(read.json.outline).toContain('Port the decoder');
    for (const ok of [start, add, note, done]) expect(ok).toMatchObject({ isError: false, json: { ok: true } });
    expect(early.isError).toBe(true);
    expect(errorsOf(early.json)).toMatch(/"Compare against the baseline" is blocked by Record a baseline/);
    // Outside its own element, and writable: the caller's plan is the work.
    expect(outside).toMatchObject({ isError: false, json: { ok: true } });

    // No element was named for it, so one was added, titled from the delegation, and it is its own.
    const measure = await byTitle('Measure the cold start');
    expect(measure).toMatchObject({ status: 'finished', parent: null, outcome: 'Cold start 412 ms, within 3% of the baseline.' });
    expect(measure.createdBy).toMatchObject({ kind: 'system', id: 'delegation' });
    expect((await byTitle('Record a baseline')).parent).toBe(measure.id);
    expect((await byTitle('Record a baseline')).createdBy).toMatchObject({ kind: 'agent', label: 'Codex' });

    // Its own plan: one notice quoting it as it stood last, in the run's own
    // transcript; never a step, never an element, never a note.
    const delegate = (await (await fx.todos.store()).read(list())).elements.find((e) => e.title === 'Record a baseline')!.createdBy.runId!;
    const notices = fx.events(delegate, 'notice').map((e) => String(e.data.message)).filter((m) => m.includes('plan of its own'));
    expect(notices).toEqual([[
      'Codex kept a plan of its own (update_plan) in this run, so the TODO did not supersede it. Its last state, which is not in the TODO:',
      '[x] Record a baseline', '[ ] Compare against the baseline',
    ].join('\n')]);
    expect(fx.events(delegate, 'tool_call').some((e) => e.data.name === 'todo_list')).toBe(false);
    expect(fx.events(delegate, 'tool_call').filter((e) => e.data.name === 'mcp_tool_call')).toHaveLength(run.results.length);
    const everything = JSON.stringify(await (await fx.todos.store()).read(list()));
    expect(everything).not.toContain('update_plan');
    expect((await fx.snapshot(list())).elements.filter((e) => e.title === 'Compare against the baseline')).toHaveLength(1);
  }, 60_000);
});

describe('the retired task list', () => {
  test('an installed prompt\'s first call, task_add, is answered with the replacement and writes nothing', async () => {
    const marker = 'FIXTURE-CHAT-LEGACY';
    // As an installed Orchestrator's chat is created: the old plugin in its list.
    const legacy = await fx.chat(marker, { nativePlugins: ['task-list', 'subagents'] });
    fx.model.say(marker,
      [{ name: 'task_add', args: { titles: ['Plan the release'], parent_id: '' } }],
      [{ name: 'todo_add', args: { receipt: 'plan', items: [{ title: 'Plan the release' }] } }],
      'Planned.');
    await fx.send(legacy, 'Plan the release.');

    const requests = fx.model.of(marker);
    // The canonical tools are there whatever the plugin list says.
    expect(requests[0].tools).toEqual(expect.arrayContaining(['task_add', 'task_set_status', 'todo_add', 'todo_list', 'todo_update']));
    const guidance = lastResult(requests[1]);
    expect(guidance).toMatchObject({ ok: false, retired: 'task_add', replacedBy: 'todo_add' });
    expect(guidance.error).toContain('did nothing');
    expect(guidance.example.items[0].title).toBeTypeOf('string');
    expect(lastResult(requests[2])).toMatchObject({ ok: true, list: `session:${legacy}`, rev: 1 });
    // One command path: the old tool wrote neither the TODO nor its old file.
    expect((await fx.snapshot(`session:${legacy}`)).elements.map((e) => e.title)).toEqual(['Plan the release']);
    expect(existsSync(join(fx.work, '.synagent', 'tasks.json'))).toBe(false);
  }, 60_000);
});

describe('compaction', () => {
  test('the plan is not in the context to lose: the protocol stays, and the next input brings the list as it is', async () => {
    const marker = 'FIXTURE-CHAT-COMPACT';
    const id = await fx.chat(marker);
    fx.model.say(marker,
      [{ name: 'todo_add', args: { receipt: 'plan', items: [{ title: 'Write the migration', doneWhen: 'The migration runs on a copy of the database.' }, { title: 'Run the migration', requires: ['Write the migration'] }] } }],
      [{ name: 'todo_update', args: { receipt: 'start', changes: [{ ref: 'Write the migration', status: 'in_progress' }] } }],
      'Working on the migration.');
    await fx.send(id, 'Migrate the schema.');
    // Enough further turns for a middle to summarise.
    for (let turn = 0; turn < 6; turn += 1) {
      fx.model.say(marker, `Noted, part ${turn}. ${'The schema has many tables to walk through. '.repeat(40)}`);
      await fx.send(id, `Background detail ${turn}: ${'more about the schema. '.repeat(40)}`);
    }
    const session = fx.manager.getSession(id) as ChatSession;
    const executor = (session as unknown as { executor: { getMessages(): Array<{ role: string; content?: unknown; tool_calls?: unknown[] }> } }).executor;
    const before = executor.getMessages();
    expect(JSON.stringify(before)).toContain('todo_add');

    const compacted = await session.compactNow();
    expect(compacted, compacted.message).toMatchObject({ ok: true });
    const after = executor.getMessages();
    expect(after.length).toBeLessThan(before.length);
    // The calls that built the plan were summarised away with the rest of the middle.
    expect(after.some((m) => Array.isArray(m.tool_calls) && JSON.stringify(m.tool_calls).includes('todo_add'))).toBe(false);

    fx.model.say(marker,
      [{ name: 'todo_update', args: { receipt: 'finish', changes: [{ ref: 'Write the migration', status: 'finished', outcome: 'Runs on a copy of the database.' }, { ref: 'Run the migration', status: 'in_progress' }] } }],
      'The migration is written; running it now.');
    await fx.send(id, 'Carry on.');
    const next = fx.model.of(marker).find((r) => r.lastUser.startsWith('Carry on.'))!;
    expect(next.system).toContain(`## TODO\n${TODO_PROTOCOL}`);
    expect(next.system).not.toContain('<todo-digest>');
    expect(next.lastUser).toMatch(/^Carry on\.\n\n<todo-digest>\nTODO now \(session:/);
    expect(next.lastUser).toContain('Working on: Write the migration');
    expect(next.lastUser).toContain('Blocked: Run the migration');
    expect(lastResult(fx.model.of(marker).at(-1)!)).toMatchObject({ ok: true });
    expect((await byTitle('Write the migration', `session:${id}`)).status).toBe('finished');
    expect((await byTitle('Run the migration', `session:${id}`))).toMatchObject({ status: 'in_progress', owner: { id } });
  }, 120_000);
});

describe('staleness and deletion', () => {
  test('an element in progress is stale only when its owner is not running and it has sat for two hours', async () => {
    const review = await byTitle('Review the panel');
    expect((await fx.snapshot(list())).derived[review.id]?.stale).toBeUndefined();
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + 3 * 60 * 60 * 1000 });
    try {
      // Three hours on, with the chat idle.
      expect((await fx.snapshot(list())).derived[review.id]).toMatchObject({ stale: true });
      expect((await fx.get(`/api/todos?sessionId=${chat}`)).body.derived[review.id]).toMatchObject({ stale: true });
      // The same element while its chat is in a turn: the server reports it running.
      fx.model.say(CHAT, (request) => {
        expect(fx.todos.runningRunIds().has(chat)).toBe(true);
        expect(request.lastUser).not.toContain('Stale');
        return [{ name: 'todo_list', args: {} }];
      }, 'Still reviewing.');
      await fx.send(chat, 'Where are we?');
      expect(lastResult(fx.model.of(CHAT).at(-1)!).outline).not.toMatch(/Review the panel.*stale/);
    } finally { vi.useRealTimers(); }
  }, 60_000);

  test('deleting a session detaches its list: the elements, and a delegate\'s binding into it, stay', async () => {
    const before = await fx.snapshot(list());
    const delegate = fx.claudeRuns.at(-1)!.run.sessionId!;
    expect(await fx.manager.deleteSession(chat)).toBe(true);
    expect(fx.manager.getSession(chat)).toBeFalsy();
    const after = await fx.snapshot(list());
    expect(after.rev).toBe(before.rev);
    expect(after.elements.map((e) => e.id)).toEqual(before.elements.map((e) => e.id));
    // The surviving delegate still resolves to that list and its element.
    expect(await fx.todos.listFor(delegate)).toEqual({ list: list(), focus: (await byTitle('Port the decoder')).id });
    expect((await fx.get(`/api/todos?sessionId=${delegate}`)).body.rev).toBe(before.rev);
  }, 60_000);
});

describe('pause and resume', () => {
  test('a paused task keeps its list across a restart; its delegate\'s binding is reused; the resume brings the list as it is', async () => {
    const marker = 'FIXTURE-CHAT-PAUSE';
    const id = await fx.chat(marker);
    const paused = `session:${id}`;
    const first = fx.codex({ steps: [
      { tool: 'todo_update', args: { receipt: 'bench-start', changes: [{ ref: 'Benchmark the scheduler', status: 'in_progress' }] } },
      { tool: 'todo_add', args: { receipt: 'bench-add', items: [{ title: 'Warm the caches' }] } },
      { wait: 120_000 },
    ] });
    fx.model.say(marker,
      [{ name: 'todo_add', args: { receipt: 'plan', items: [{ title: 'Tune the scheduler' }, { title: 'Benchmark the scheduler' }] } }],
      [{ name: 'todo_update', args: { receipt: 'start', changes: [{ ref: 'Tune the scheduler', status: 'in_progress' }] } }],
      // Pausing stops the call and ends the turn: the model is not asked again.
      [{ name: 'run_coding_agent', args: { provider: 'codex', instruction: 'Benchmark the scheduler and report.', access: 'read-only', todo: 'Benchmark the scheduler' } }]);
    const turn = fx.send(id, 'Tune the scheduler.').catch((error: unknown) => error);
    // The delegate is at work, holding its element.
    await until(async () => (await fx.snapshot(paused)).elements.some((e) => e.title === 'Warm the caches'), 30_000);
    const bench = await byTitle('Benchmark the scheduler', paused);
    expect(bench.status).toBe('in_progress');
    const delegate = bench.owner!.runId!;
    // The store shows the add before the fake has recorded its result.
    await until(() => first().results.length === 2, 15_000);
    expect(first().results).toHaveLength(2);

    await fx.manager.dashboard.pause(id);
    await turn;
    expect(await fx.manager.dashboard.isPaused(id)).toBe(true);
    // Stopped mid-work: what the delegate held goes back to planned, with a
    // note, so it does not sit owned by a run that is gone. The task's own
    // element is still its own, in progress.
    await until(async () => (await byTitle('Benchmark the scheduler', paused)).status === 'planned', 15_000);
    const released = await byTitle('Benchmark the scheduler', paused);
    expect(released.owner).toBeUndefined();
    expect(released.notes.at(-1)).toMatchObject({ kind: 'status', by: { kind: 'system' }, text: 'Codex ended with this still in progress.', from: 'in_progress', to: 'planned' });
    expect((await byTitle('Tune the scheduler', paused))).toMatchObject({ status: 'in_progress', owner: { id } });
    const revBefore = (await fx.snapshot(paused)).rev;

    // The server goes down and comes back while the task is paused. (A chat
    // created with a system prompt of its own comes back on the executor's
    // default one, so the scripted model is told to know it by that too.)
    await fx.restart();
    fx.model.agent(marker, 'You are an LLM agent that will be tasked');
    expect((await fx.snapshot(paused)).rev).toBe(revBefore);
    expect(await fx.manager.dashboard.isPaused(id)).toBe(true);

    // The delegate, resumed under its own id: the binding written before it
    // first started still confines it, to the same element.
    const second = fx.codex({ steps: [
      { tool: 'todo_update', args: { receipt: 'bench-resume', changes: [{ ref: 'Benchmark the scheduler', status: 'in_progress', note: 'Picking the benchmark up again.' }] } },
      { tool: 'todo_update', args: { receipt: 'bench-outside', changes: [{ ref: 'Tune the scheduler', note: 'Not mine.' }] } },
      { tool: 'todo_update', args: { receipt: 'bench-done', changes: [{ ref: 'Warm the caches', status: 'finished', note: 'Caches warm.' }, { ref: 'Benchmark the scheduler', status: 'finished', outcome: 'p50 3.1 ms, p99 9.4 ms.' }] } },
    ], report: 'Benchmarked.' });
    await fx.send(delegate, 'Carry on with the benchmark.');
    const resumed = second();
    expect(resumed.stdin).toMatch(/<todo-digest>\nYour element: Benchmark the scheduler \[/);
    expect(developerInstructions(resumed.args)).toContain(`## TODO\n${TODO_DELEGATE_PROTOCOL}`);
    expect(resumed.stdin).not.toContain('## TODO');
    expect(resumed.results[0]).toMatchObject({ isError: false, json: { ok: true } });
    expect(resumed.results[1]).toMatchObject({ isError: false, json: { ok: true } });
    expect(resumed.results[2]).toMatchObject({ isError: false, json: { ok: true } });
    expect(await (await fx.todos.store()).binding(delegate)).toMatchObject({ list: paused, elementId: bench.id });

    // The task, resumed from the dashboard: the message it is sent carries the list as it is now.
    fx.model.say(marker,
      [{ name: 'todo_update', args: { receipt: 'close', changes: [{ ref: 'Tune the scheduler', status: 'finished', outcome: 'Tuned; benchmark p99 9.4 ms.' }] } }],
      'Resumed and finished.');
    await fx.manager.dashboard.resume(id);
    await until(() => fx.model.pending(marker) === 0, 30_000);
    await until(() => fx.manager.getSession(id)?.status === 'idle', 30_000);
    const resume = fx.model.of(marker).filter((r) => r.lastUser.includes('<todo-digest>')).at(-1)!;
    expect(resume.lastUser).toContain('Working on: Tune the scheduler');
    expect(resume.lastUser).toContain('Closed work: 2.');
    expect(resume.system).toContain(`## TODO\n${TODO_PROTOCOL}`);
    expect(lastResult(fx.model.of(marker).at(-1)!)).toMatchObject({ ok: true });
    const end = await fx.snapshot(paused);
    expect(Object.fromEntries(end.elements.map((e) => [e.title, e.status]))).toEqual({
      'Tune the scheduler': 'finished', 'Benchmark the scheduler': 'finished', 'Warm the caches': 'finished',
    });
    expect(end.counts).toEqual({ total: 3, open: 0, finished: 3, blocked: 0 });
  }, 180_000);
});
