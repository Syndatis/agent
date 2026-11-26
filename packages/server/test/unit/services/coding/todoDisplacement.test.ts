import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { delegateTodoRun, TODO_DELEGATE_PROTOCOL, TODO_PROTOCOL, topLevelTodoRun } from '@syndatis-agent/core/services/todo/index';

import { codexArgs, createCodingRunner, runCodingAgent, type CodingRun } from '../../../../src/services/coding/runner.js';
import { CLAUDE_PLANNER_TOOLS, claudePlannerGuard, CODEX_PLAN_OFF, CODEX_TODO_LINE, CodexPlanWatch, withClaudeTodo } from '../../../../src/services/coding/todo.js';

const SCRATCH = join(dirname(fileURLToPath(import.meta.url)), '../../../../../../.synagent/scratch/fixes-bc');
let dir: string;
let run: CodingRun;
beforeEach(() => {
  mkdirSync(SCRATCH, { recursive: true });
  dir = mkdtempSync(join(SCRATCH, 'todo-displacement-'));
  // A checkout of its own: the guidance a run is given stops here, not at the repository holding the scratch folder.
  mkdirSync(join(dir, '.git'));
  run = { provider: 'codex', projectDirectory: dir, access: 'read-only', prompt: 'Do the work.' };
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

const hook = (name: string) => claudePlannerGuard({ tool_name: name } as never, undefined, { signal: new AbortController().signal });

describe('Claude Code', () => {
  test('a run without the TODO keeps its options exactly', () => {
    const options: Options = { cwd: dir, hooks: { Stop: [{ hooks: [] }] } };
    expect(withClaudeTodo(options, false)).toBe(options);
  });

  test('a run with the TODO loses its own list and plan tools, and keeps TaskStop and its subagents', () => {
    const stop = { hooks: [] };
    const ask = { hooks: [async () => ({ continue: true })] };
    const options = withClaudeTodo({ cwd: dir, disallowedTools: ['WebSearch'], hooks: { Stop: [stop], PreToolUse: [ask] } }, true);
    expect(options.disallowedTools).toEqual(['WebSearch', 'TodoWrite', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskUpdate', 'EnterPlanMode', 'ExitPlanMode']);
    for (const kept of ['TaskStop', 'Task', 'Agent']) expect(options.disallowedTools).not.toContain(kept);
    expect(options.hooks?.Stop).toEqual([stop]);
    // The hook that was there stays first; the guard joins it.
    expect(options.hooks?.PreToolUse).toEqual([ask, { hooks: [claudePlannerGuard] }]);
    expect(options.cwd).toBe(dir);
  });

  test('the guard denies each of those names, for any caller, and passes every other tool', async () => {
    for (const name of CLAUDE_PLANNER_TOOLS) {
      expect(await hook(name)).toEqual({ hookSpecificOutput: {
        hookEventName: 'PreToolUse', permissionDecision: 'deny',
        permissionDecisionReason: expect.stringMatching(/todo_list, todo_add and todo_update tools of the syndatis_knowledge server/),
      } });
    }
    for (const name of ['Bash', 'TaskStop', 'Task', 'mcp__syndatis_knowledge__todo_add', 'AskUserQuestion']) expect(await hook(name)).toEqual({ continue: true });
  });
});

describe('Codex', () => {
  test('the plan tool is switched off only for a run that has the TODO', () => {
    expect(codexArgs(run)).not.toContain(CODEX_PLAN_OFF);
    const args = codexArgs({ ...run, todo: topLevelTodoRun('s1', 'Codex') });
    expect(CODEX_PLAN_OFF).toBe('tools.update_plan.enabled=false');
    expect(args[args.indexOf(CODEX_PLAN_OFF) - 1]).toBe('-c');
    // Nothing else about the command changes.
    expect(args.filter((a, i) => a !== CODEX_PLAN_OFF && args[i + 1] !== CODEX_PLAN_OFF)).toEqual(codexArgs(run));
  });

  test('developer instructions are one more config override, and only when the lease carries them', () => {
    const lease = { url: 'http://127.0.0.1:1/mcp', token: 't', instructions: 'i', close: async () => {} };
    const text = 'Line one.\nSay "hello".';
    const args = codexArgs(run, { ...lease, developerInstructions: text });
    const value = args.find((a) => a.startsWith('developer_instructions='))!;
    expect(args[args.indexOf(value) - 1]).toBe('-c');
    // A TOML basic string: the JSON encoding of the text.
    expect(value).toBe(`developer_instructions=${JSON.stringify(text)}`);
    expect(args.filter((a, i) => a !== value && args[i + 1] !== value)).toEqual(codexArgs(run, lease));
    expect(codexArgs(run, lease).some((a) => a.startsWith('developer_instructions='))).toBe(false);
  });

  test('its stream reports a plan as a todo_list item; the last state is quoted once', () => {
    const watch = new CodexPlanWatch();
    expect(watch.observe({ id: 'item_1', type: 'command_execution', command: 'ls' })).toBe(false);
    expect(watch.observe({ id: 'item_2', type: 'agent_message', text: 'todo_list' })).toBe(false);
    expect(watch.notice()).toBeUndefined();
    // As captured from codex-cli 0.169 with the plan tool on.
    expect(watch.observe({ id: 'item_3', type: 'todo_list', items: [{ text: 'Read the probe', completed: false }, { text: 'Record the probe', completed: false }] })).toBe(true);
    expect(watch.observe({ id: 'item_3', type: 'todo_list', items: [{ text: 'Read the probe', completed: true }, { text: 'Record\nthe probe', completed: false }] })).toBe(true);
    expect(watch.notice()).toBe([
      'Codex kept a plan of its own (update_plan) in this run, so the TODO did not supersede it. Its last state, which is not in the TODO:',
      '[x] Read the probe', '[ ] Record the probe',
    ].join('\n'));
  });

  test('a long plan is quoted in part, and a malformed one does not break the run', () => {
    const watch = new CodexPlanWatch();
    watch.observe({ type: 'todo_list', items: Array.from({ length: 40 }, (_, i) => ({ text: `Do part ${i} ${'x'.repeat(300)}`, completed: i < 2 })) });
    const lines = watch.notice()!.split('\n');
    expect(lines).toHaveLength(32);
    expect(lines.at(-1)).toBe('… and 10 more');
    expect(lines[1].length).toBeLessThanOrEqual(204);
    expect(new CodexPlanWatch().observe(null)).toBe(false);
    const odd = new CodexPlanWatch();
    expect(odd.observe({ type: 'todo_list', items: 'nope' })).toBe(true);
    expect(odd.notice()).toMatch(/not in the TODO:$/);
  });

  function binary(script: string) {
    const file = join(dir, 'codex-test');
    writeFileSync(file, `#!/usr/bin/env node\n${script}`, { mode: 0o700 });
    vi.stubEnv('SYNDATIS_CODEX_BIN', file);
    // This fake speaks `codex exec --json`; the app-server runner has its own tests.
    vi.stubEnv('SYNDATIS_CODEX_TRANSPORT', 'exec');
  }
  const echo = `let prompt=''; process.stdin.on('data', b=>prompt+=b); process.stdin.on('end', ()=>{
    const out = (e) => process.stdout.write(JSON.stringify(e)+'\\n');
    out({type:'item.started',item:{id:'p',type:'todo_list',items:[{text:'Look',completed:false}]}});
    out({type:'item.started',item:{id:'c',type:'command_execution',command:'ls'}});
    out({type:'item.completed',item:{id:'c',type:'command_execution',command:'ls',exit_code:0,aggregated_output:'a'}});
    out({type:'item.completed',item:{id:'p',type:'todo_list',items:[{text:'Look',completed:true}]}});
    out({type:'item.completed',item:{type:'agent_message',text:prompt}});
    out({type:'item.completed',item:{type:'agent_message',text:JSON.stringify(process.argv.slice(2))}});
    out({type:'turn.completed'});
  });`;
  /** What the stand-in binary was started with, and what it read on stdin. */
  const started = (events: Array<{ type: string; data: Record<string, unknown> }>) => {
    const [input, args] = events.filter((e) => e.type === 'message_assistant').map((e) => String(e.data.content));
    const list = JSON.parse(args) as string[];
    const developer = list.find((a, i) => list[i - 1] === '-c' && a.startsWith('developer_instructions='));
    return { input, args: list, developer: developer ? JSON.parse(developer.slice('developer_instructions='.length)) as string : undefined };
  };

  test('the protocol goes to Codex as developer instructions, not as part of its input; a top-level run gets the full one', async () => {
    binary(echo);
    for (const [todo, protocol, other] of [
      [topLevelTodoRun('s1', 'Codex'), TODO_PROTOCOL, TODO_DELEGATE_PROTOCOL],
      [delegateTodoRun('session:parent', { id: 's2', label: 'Codex', runId: 's2' }, 'td_x'), TODO_DELEGATE_PROTOCOL, TODO_PROTOCOL],
    ] as const) {
      const events: Array<{ type: string; data: Record<string, unknown> }> = [];
      await runCodingAgent({ ...run, todo }, (e) => events.push(e as never), async () => false, new AbortController().signal);
      const { input, developer } = started(events);
      // The developer channel: the fixed protocol and the line about update_plan, nothing that changes between inputs.
      expect(developer).toContain(`## TODO\n${protocol}\n${CODEX_TODO_LINE}`);
      expect(developer).toContain('call skill_list');
      expect(input).not.toContain('call skill_list');
      expect(developer).not.toContain(other);
      expect(developer).not.toContain('<todo-digest>');
      // The input: the knowledge instructions and the assignment, and no word of the protocol.
      expect(input).toContain('Use the syndatis_knowledge MCP server');
      expect(input).not.toContain('## TODO');
      expect(input).not.toContain(protocol);
      expect(input).not.toContain(CODEX_TODO_LINE);
      expect(input.endsWith(`User assignment:\n${run.prompt}`)).toBe(true);
      // The plan is a notice, after the steps; the command beside it is still a step.
      expect(events.filter((e) => e.type === 'tool_call').map((e) => e.data.name)).toEqual(['command_execution']);
      expect(events.filter((e) => e.type === 'tool_result').map((e) => e.data.name)).toEqual(['command_execution']);
      const notices = events.filter((e) => e.type === 'notice');
      expect(notices).toHaveLength(1);
      expect(notices[0].data).toMatchObject({ level: 'warning', message: expect.stringContaining('[x] Look') });
    }
  });

  test('a run without the TODO is told nothing about it, keeps its own plan as a step, and gets no warning', async () => {
    binary(echo);
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    await runCodingAgent(run, (e) => events.push(e as never), async () => false, new AbortController().signal);
    const { input, args, developer } = started(events);
    expect(input).not.toContain('## TODO');
    expect(input).not.toContain(CODEX_TODO_LINE);
    expect(developer).toBeUndefined();
    expect(args).not.toContain(CODEX_PLAN_OFF);
    // Its plan is its own: relayed as the item it is, as before the TODO existed.
    expect(events.filter((e) => e.type === 'tool_call').map((e) => e.data.name)).toEqual(['todo_list', 'command_execution']);
    expect(events.filter((e) => e.type === 'tool_result').map((e) => e.data.name)).toEqual(['command_execution', 'todo_list']);
    expect(events.find((e) => e.type === 'tool_result' && e.data.name === 'todo_list')!.data.result).toMatchObject({ items: [{ text: 'Look', completed: true }] });
    expect(events.filter((e) => e.type === 'notice')).toEqual([]);
  });
});

test('a replaced provider is handed the lease and the run; the lease ends with the run', async () => {
  let seen: { token: string; instructions: string; todo: unknown } | undefined;
  const runner = createCodingRunner({ 'claude-code': async (r, _emit, _permission, _signal, lease) => {
    seen = { token: lease.token, instructions: lease.instructions, todo: r.todo };
  } });
  const todo = topLevelTodoRun('s3', 'Claude Code');
  await runner({ ...run, provider: 'claude-code', todo }, () => {}, async () => false, new AbortController().signal);
  expect(seen?.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(seen?.instructions).toContain(`## TODO\n${TODO_PROTOCOL}`);
  expect(seen?.todo).toBe(todo);
});
