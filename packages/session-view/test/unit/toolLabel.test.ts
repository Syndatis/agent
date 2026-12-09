/**
 * What a transcript calls a tool call. A Claude Code or Codex delegate's calls
 * carry no wfDescription, and its transcript read as a column of `Bash`,
 * `Read`, `command_execution`. The argument shapes below are the ones those
 * CLIs' calls arrive in.
 */
import { describe, expect, it } from 'vitest';

import { applyEvent, describeToolCall, seedFromSnapshot, todoToolName, type SessionEventLike } from '../../src/index.js';

/** The answers the TODO tools give, as each door wraps them. */
const ID_A = 'td_3f0c2a4e-9b1d-4c7e-8a55-0d9e6b7c1a23';
const ID_B = 'td_7a1b9c3d-2e4f-4a6b-9c8d-1e2f3a4b5c6d';
const added = { ok: true, list: 'session:s1', rev: 4, replayed: false, added: [{ id: ID_A, title: 'Rewrite the parser' }, { id: ID_B, title: 'Cover the parser with tests' }], changed: [], warnings: [] };
const changed = { ok: true, list: 'session:s1', rev: 5, replayed: false, added: [], changed: [ID_A], warnings: [] };
const refusal = { ok: false, errors: [{ item: 0, title: 'Rewrite the parser', error: `"Rewrite the parser" waits for ${ID_B}` }] };

describe('describeToolCall: TODO calls', () => {
  const titleOf = (id: string) => ({ [ID_A]: 'Rewrite the parser', [ID_B]: 'Cover the parser with tests' })[id];

  it('names what an add wrote by the titles in its result, for each door', () => {
    const args = { receipt: 'r1', items: [{ title: 'Rewrite the parser' }, { title: 'Cover the parser with tests', parent: { item: 0 } }] };
    const want = 'Add to the TODO: Rewrite the parser; Cover the parser with tests';
    // Native: the executor returns a JSON string.
    expect(describeToolCall('todo_add', args, { result: JSON.stringify(added) })).toBe(want);
    // Claude Code: text blocks over the MCP bridge.
    expect(describeToolCall('mcp__syndatis_knowledge__todo_add', args, { result: [{ type: 'text', text: JSON.stringify(added) }] })).toBe(want);
    // Codex: the completed mcp_tool_call item.
    expect(describeToolCall(
      'mcp_tool_call',
      { server: 'syndatis_knowledge', tool: 'todo_add', arguments: args },
      { result: { type: 'mcp_tool_call', tool: 'todo_add', status: 'completed', result: { content: [{ type: 'text', text: JSON.stringify(added) }] } } },
    )).toBe(want);
  });

  it('labels a call from its arguments while it runs, and says when it was refused or repeated', () => {
    const args = { receipt: 'r1', items: [{ title: 'Rewrite the parser' }] };
    expect(describeToolCall('todo_add', args)).toBe('Add to the TODO: Rewrite the parser');
    expect(describeToolCall('todo_add', args, { result: JSON.stringify(refusal) })).toBe('Add to the TODO (refused): Rewrite the parser');
    expect(describeToolCall('todo_add', args, { result: { ...added, replayed: true, added: [added.added[0]] } }))
      .toBe('Add to the TODO (already recorded): Rewrite the parser');
    // A result the replay cut short does not parse: the arguments still name the work.
    expect(describeToolCall('todo_add', args, { result: '{"ok":true,"list":"session:s1","added":[{"id":"td_3f0c' })).toBe('Add to the TODO: Rewrite the parser');
    const many = { receipt: 'r2', items: ['Alpha work', 'Beta work', 'Gamma work', 'Delta work', 'Epsilon work'].map((title) => ({ title })) };
    expect(describeToolCall('todo_add', many)).toBe('Add to the TODO: Alpha work; Beta work; Gamma work; and 2 more');
  });

  it('names an updated element by title, resolving an id through the surface, and never prints the id', () => {
    expect(describeToolCall('todo_update', { receipt: 'r3', changes: [{ ref: 'Rewrite the parser', status: 'in_progress' }] }, { result: JSON.stringify(changed) }))
      .toBe('TODO: Rewrite the parser → in progress');
    expect(describeToolCall('todo_update', { receipt: 'r3', changes: [{ ref: ID_A, status: 'finished', outcome: 'Merged' }] }, { result: JSON.stringify(changed), titleOf }))
      .toBe('TODO: Rewrite the parser → finished');
    expect(describeToolCall('todo_update', { receipt: 'r3', changes: [{ ref: ID_A, note: 'Half done' }, { ref: ID_B, status: 'planned' }] }, { titleOf }))
      .toBe('TODO: note on Rewrite the parser; Cover the parser with tests → planned');
    // No resolver: the element is not named rather than shown as an id.
    const blind = describeToolCall('todo_update', { receipt: 'r3', changes: [{ ref: ID_A, status: 'finished' }] }, { result: JSON.stringify(changed) });
    expect(blind).toBe('Update a TODO element → finished');
    expect(describeToolCall('todo_update', { receipt: 'r3', changes: [{ ref: ID_A, note: 'x' }, { ref: ID_B, note: 'y' }] })).toBe('Update 2 TODO elements');
    expect(describeToolCall('todo_update', { receipt: 'r3', changes: [{ ref: 'Rewrite the parser', status: 'in_progress' }] }, { result: JSON.stringify(refusal) }))
      .toBe('TODO (refused): Rewrite the parser → in progress');
    for (const label of [blind, describeToolCall('todo_update', { receipt: 'r3', changes: [{ ref: ID_A, status: 'finished' }] }, { result: JSON.stringify(refusal) })]) {
      expect(label).not.toMatch(/td_/);
    }
  });

  it('names an element updated by id from the titles the result acknowledged, in either shape of `changed`', () => {
    // `changed` as the store writes it now: every changed element with its title after the batch.
    const titled = { ok: true, list: 'session:s1', rev: 6, replayed: false, added: [], changed: [{ id: ID_A, title: 'Rewrite the parser' }, { id: ID_B, title: 'Cover the parser with tests' }], warnings: [] };
    const byId = { receipt: 'r4', changes: [{ ref: ID_A, status: 'finished', outcome: 'Merged' }] };
    // No surface holds the list: the result alone names the element.
    expect(describeToolCall('todo_update', byId, { result: JSON.stringify(titled) })).toBe('TODO: Rewrite the parser → finished');
    expect(describeToolCall('mcp__syndatis_knowledge__todo_update', byId, { result: [{ type: 'text', text: JSON.stringify(titled) }] }))
      .toBe('TODO: Rewrite the parser → finished');
    expect(describeToolCall(
      'mcp_tool_call',
      { server: 'syndatis_knowledge', tool: 'todo_update', arguments: byId },
      { result: { type: 'mcp_tool_call', tool: 'todo_update', status: 'completed', result: { content: [{ type: 'text', text: JSON.stringify(titled) }] } } },
    )).toBe('TODO: Rewrite the parser → finished');
    expect(describeToolCall('todo_update', { receipt: 'r4', changes: [{ ref: ID_A, note: 'Half done' }, { ref: ID_B, status: 'planned' }] }, { result: titled }))
      .toBe('TODO: note on Rewrite the parser; Cover the parser with tests → planned');
    // The acknowledged title wins over what the list holds now: the element was renamed since.
    expect(describeToolCall('todo_update', byId, { result: titled, titleOf: () => 'Rewrite the lexer' })).toBe('TODO: Rewrite the parser → finished');
    // A rename by id reads as the title the batch left it with.
    expect(describeToolCall('todo_update', { receipt: 'r5', changes: [{ ref: ID_A, title: 'Rewrite the lexer' }] },
      { result: { ...titled, changed: [{ id: ID_A, title: 'Rewrite the lexer' }] } })).toBe('TODO: Rewrite the lexer');
    // An exact retry answers the first acknowledgement again, with its titles.
    expect(describeToolCall('todo_update', byId, { result: { ...titled, replayed: true, currentRev: 9 } }))
      .toBe('TODO (already recorded): Rewrite the parser → finished');
    // A result stored before `changed` carried titles lists bare ids: the surface's list names it, else nothing does.
    expect(describeToolCall('todo_update', byId, { result: JSON.stringify(changed), titleOf })).toBe('TODO: Rewrite the parser → finished');
    expect(describeToolCall('todo_update', byId, { result: JSON.stringify(changed) })).toBe('Update a TODO element → finished');
    // An element the result does not list (a refusal, a title that is itself an id) is never shown by id.
    const odd = [
      describeToolCall('todo_update', byId, { result: { ...titled, changed: [{ id: ID_B, title: 'Cover the parser with tests' }] } }),
      describeToolCall('todo_update', byId, { result: { ...titled, changed: [{ id: ID_A, title: ID_B }] } }),
      describeToolCall('todo_update', byId, { result: { ...titled, changed: [{ id: ID_A }, null, 7, ID_A] } }),
      describeToolCall('todo_update', byId, { result: { ok: false, errors: [], changed: [{ id: ID_A, title: 'Rewrite the parser' }] } }),
    ];
    expect(odd).toEqual(['Update a TODO element → finished', 'Update a TODO element → finished', 'Update a TODO element → finished', 'Update a TODO element → finished (refused)']);
    for (const label of odd) expect(label).not.toMatch(/td_/);
  });

  it('reads the list with its counts, and puts the built label ahead of a narration', () => {
    expect(describeToolCall('todo_list', {})).toBe('Read the TODO list');
    expect(describeToolCall('todo_list', {}, { result: JSON.stringify({ ok: true, list: 'session:s1', rev: 5, counts: { total: 7, open: 3, finished: 4, blocked: 1 }, outline: '', nextOffset: null }) }))
      .toBe('Read the TODO list (3 of 7 open)');
    expect(describeToolCall('todo_update', { wfDescription: `Close ${ID_A}`, receipt: 'r', changes: [{ ref: ID_A, status: 'finished' }] }, { titleOf }))
      .toBe('TODO: Rewrite the parser → finished');
  });

  it('recognises a TODO call through each door and nothing else', () => {
    expect(todoToolName('todo_add')).toBe('todo_add');
    expect(todoToolName('mcp__syndatis_knowledge__todo_update')).toBe('todo_update');
    expect(todoToolName('mcp_tool_call', { server: 'syndatis_knowledge', tool: 'todo_list', arguments: {} })).toBe('todo_list');
    expect(todoToolName('mcp_tool_call', { server: 'syndatis_knowledge', tool: 'kb_query' })).toBeUndefined();
    expect(todoToolName('task_add')).toBeUndefined();
    expect(todoToolName('TodoWrite')).toBeUndefined();
    expect(todoToolName(undefined)).toBeUndefined();
  });
});

describe('describeToolCall', () => {
  it("prefers the model's own wfDescription, for any tool", () => {
    expect(describeToolCall('fs_read', { path: 'a.ts', wfDescription: 'Read the transport layer' })).toBe('Read the transport layer');
    expect(describeToolCall('Bash', { command: 'ls', description: 'List files', wfDescription: 'Narrated' })).toBe('Narrated');
  });

  it('names the folder fs_cwd moves to, or that it only reports', () => {
    expect(describeToolCall('fs_cwd', { path: '/srv/data' })).toBe('Move to /srv/data');
    expect(describeToolCall('fs_cwd', {})).toBe('Show the working directory');
  });

  it("uses a Claude Code tool's own description", () => {
    expect(describeToolCall('Bash', { command: 'cat /sys/class/hwmon/hwmon*/temp*_label', description: 'Read the GPU temperatures' }))
      .toBe('Read the GPU temperatures');
    expect(describeToolCall('Agent', { description: 'Map shipped weight-delivery in builder', subagent_type: 'Explore', prompt: '…' }))
      .toBe('Map shipped weight-delivery in builder');
  });

  it("uses the one-line summary an Antigravity tool carries, after the model's own narration", () => {
    expect(describeToolCall('run_command', { CommandLine: 'ls', toolSummary: 'List directory contents' })).toBe('List directory contents');
    expect(describeToolCall('write_file', { Path: '/p/a.txt', Content: 'x', toolSummary: '  Create a.txt  ' })).toBe('Create a.txt');
    expect(describeToolCall('run_command', { CommandLine: 'ls', toolSummary: 'List directory contents', wfDescription: 'Check the folder' })).toBe('Check the folder');
    // Nothing usable in it: the call is left to the rules below, and to its name.
    expect(describeToolCall('run_command', { CommandLine: 'ls', toolSummary: '   ' })).toBeUndefined();
    expect(describeToolCall('run_command', { CommandLine: 'ls', toolSummary: 42 })).toBeUndefined();
    expect(describeToolCall('run_command', { toolSummary: 'x'.repeat(300) })!.length).toBeLessThanOrEqual(140);
  });

  it('says what a Claude Code call touches when it carries no description', () => {
    expect(describeToolCall('Read', { file_path: '/work/repo/.claude/notes/findings-v3.md' })).toBe('Read …/notes/findings-v3.md');
    expect(describeToolCall('Edit', { file_path: '/work/repo/src/backend/kernels/build_layer.py', old_string: 'a', new_string: 'b' }))
      .toBe('Edit …/kernels/build_layer.py');
    expect(describeToolCall('Bash', { command: 'pnpm   build\n  --filter core' })).toBe('$ pnpm build --filter core');
    expect(describeToolCall('Grep', { pattern: 'backend_sched', path: '/work/engine/lib/src' })).toBe('Search for "backend_sched" in …/lib/src');
    expect(describeToolCall('TaskCreate', { subject: 'Understand v1+v2 coarse code', description: 'long…' })).toBe('New task: Understand v1+v2 coarse code');
    expect(describeToolCall('TaskUpdate', { taskId: '1', status: 'in_progress' })).toBe('Task 1: in_progress');
    expect(describeToolCall('ToolSearch', { query: 'select:kb_query,kb_get', max_results: 10 })).toBe('Look up tools: kb_query,kb_get');
  });

  it("names the knowledge bridge's calls by what they ask or record", () => {
    expect(describeToolCall('mcp__syndatis_knowledge__kb_query', { question: 'NPU bandwidth streaming ceiling', limit: 12 }))
      .toBe('Ask the knowledge base: NPU bandwidth streaming ceiling');
    expect(describeToolCall('mcp__syndatis_knowledge__activity_log', { summary: 'Kernel v3 built and audited', outcome: 'done' }))
      .toBe('Log: Kernel v3 built and audited');
    expect(describeToolCall('mcp__playwright__browser_click', { ref: 'e1' })).toBe('browser_click');
  });

  it("reads Codex's command lines, MCP calls and file changes", () => {
    expect(describeToolCall('command_execution', `/bin/bash -lc "rg -n 'gpu-box|build-host' /home/u/.codex/memories/MEMORY.md"`))
      .toBe(`$ rg -n 'gpu-box|build-host' /home/u/.codex/memories/MEMORY.md`);
    expect(describeToolCall('command_execution', `/bin/bash -lc "echo \\"quoted\\""`)).toBe('$ echo "quoted"');
    expect(describeToolCall('mcp_tool_call', { server: 'syndatis_knowledge', tool: 'kb_query', arguments: { question: 'build-host conventions' } }))
      .toBe('Ask the knowledge base: build-host conventions');
    expect(describeToolCall('file_change', { changes: [{ path: '/r/src/a.cpp', kind: 'update' }, { path: '/r/src/b.h', kind: 'add' }] }))
      .toBe('Edit …/src/a.cpp, …/src/b.h');
  });

  it('clips a long line, and leaves an unknown call to its name', () => {
    expect(describeToolCall('Bash', { command: `echo ${'x'.repeat(300)}` })!.length).toBe(102);
    expect(describeToolCall('run_review_flow', { file: 'a.c' })).toBeUndefined();
    expect(describeToolCall('Read', {})).toBeUndefined();
    expect(describeToolCall('anything', 'a string')).toBeUndefined();
    expect(describeToolCall(undefined, undefined)).toBeUndefined();
  });
});

describe("a subagent's box", () => {
  const replay = (events: SessionEventLike[]) =>
    events.reduce(applyEvent, seedFromSnapshot({ id: 's', type: 'chat', status: 'idle' }));

  it('is titled by what the delegation is for, then who runs it', () => {
    const state = replay([
      { type: 'subagent_started', data: { runId: 'sess_a', personaId: 'codex', personaName: 'Codex · high', description: 'Grep .github for runner labels', instruction: 'go' } },
      { type: 'subagent_started', data: { runId: 'r2', personaId: 'researcher', personaName: 'Researcher', instruction: 'go' } },
      { type: 'subagent_started', data: { runId: 'agent-1', personaId: 'Explore', personaName: 'Map the builder', description: 'Map the builder', instruction: 'go' } },
    ]);
    expect(state.groupLabels.codex).toBe('Grep .github for runner labels — Codex · high');
    expect(state.groupLabels.researcher).toBe('Researcher');
    expect(state.groupLabels.Explore).toBe('Map the builder');
  });

  it('keeps its title when later events carry neither', () => {
    const state = replay([
      { type: 'subagent_started', data: { runId: 'r', personaId: 'codex', personaName: 'Codex · high', description: 'Fix the header', instruction: 'go' } },
      { type: 'subagent_tool_call', data: { runId: 'r', personaId: 'codex', id: 't', name: 'command_execution', arguments: 'ls' } },
    ]);
    expect(state.groupLabels.codex).toBe('Fix the header — Codex · high');
  });
});
