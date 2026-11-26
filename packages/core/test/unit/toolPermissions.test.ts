import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import type { Response, ToolExecutionResult } from '../../src/classes/LLMExecutor.js';
import { getToolAbortSignal } from '../../src/lib/tool-abort.js';
import { runWithToolPermissionGate } from '../../src/lib/tool-permissions.js';

class Executor extends BaseLLMExecutor {
  async execute(): Promise<Response> { return { content: '' }; }
  ended() { return this.consumeTurnEnd(); }
}

test('denied native and nested executor calls never reach their handlers or end the turn', async () => {
  const outer = new Executor(), inner = new Executor();
  const write = vi.fn(async () => 'written');
  inner.addTool({ name: 'fs_write', description: '', parameters: [], endsTurn: true, executor: write });
  outer.addTool({ name: 'delegate', description: '', parameters: [], executor: () => inner.executeTool({ name: 'fs_write', arguments: {} }) });
  const gate = vi.fn(async call => ({ allowed: call.name !== 'fs_write', reason: 'No file writes' }));
  expect(await runWithToolPermissionGate(gate, () => outer.executeTool({ name: 'delegate', arguments: {} }))).toContain('[permissions] No file writes');
  expect(write).not.toHaveBeenCalled();
  expect(inner.ended()).toBeNull();
  expect(gate.mock.calls.map(([call]) => call.name)).toEqual(['delegate', 'fs_write']);
});

test('approved call executes the reviewed snapshot, not a mutated caller object', async () => {
  const executor = new Executor();
  const execute = vi.fn(async () => 'ok');
  executor.addTool({ name: 'command', description: '', parameters: [], executor: execute });
  const call = { name: 'command', arguments: { command: 'safe' } };
  const gate = vi.fn(async () => { call.arguments.command = 'dangerous'; return { allowed: true }; });
  await runWithToolPermissionGate(gate, () => executor.executeTool(call));
  expect(execute).toHaveBeenCalledWith({ command: 'safe' });
});

test('stopping while waiting for approval aborts it and prevents execution', async () => {
  const executor = new Executor();
  const execute = vi.fn(async () => 'ok');
  executor.addTool({ name: 'command', description: '', parameters: [], executor: execute });
  let ready!: () => void;
  const waiting = new Promise<void>(resolve => { ready = resolve; });
  const run = runWithToolPermissionGate(async (_call, _tool, signal) => {
    expect(signal).toBe(getToolAbortSignal());
    ready();
    await new Promise(resolve => signal?.addEventListener('abort', resolve, { once: true }));
    return { allowed: true };
  }, () => executor.executeTool({ name: 'command', arguments: {} }));
  await waiting;
  executor.interrupt('stop');
  await expect(run).rejects.toThrow();
  expect(execute).not.toHaveBeenCalled();
});

test('repeated denied calls still reach the repeat guard', async () => {
  const executor = new Executor();
  const execute = vi.fn(async () => 'ok');
  executor.addTool({ name: 'command', description: '', parameters: [], executor: execute });
  const results = await runWithToolPermissionGate(async () => ({ allowed: false, reason: 'Denied' }), async () => {
    const out: Array<string | ToolExecutionResult> = [];
    for (let i = 0; i < 8; i++) out.push(await executor.executeTool({ name: 'command', arguments: {} }));
    return out;
  });
  expect(results.some(result => String(result).includes('[loop guard]'))).toBe(true);
  expect(execute).not.toHaveBeenCalled();
});

test('parallel turn scopes do not share permission gates', async () => {
  const one = new Executor(), two = new Executor();
  for (const executor of [one, two]) executor.addTool({ name: 'read', description: '', parameters: [], executor: async () => 'read' });
  const [denied, allowed] = await Promise.all([
    runWithToolPermissionGate(async () => ({ allowed: false, reason: 'No' }), () => one.executeTool({ name: 'read', arguments: {} })),
    runWithToolPermissionGate(async () => ({ allowed: true }), () => two.executeTool({ name: 'read', arguments: {} })),
  ]);
  expect(denied).toContain('[permissions] No'); expect(allowed).toBe('read');
});
