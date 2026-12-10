import type { Response, Tool, ToolCall } from '../../src/classes/LLMExecutor';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor';
import { getToolAbortSignal } from '../../src/lib/tool-abort';
import { mapToolCalls } from '../../src/lib/tool-batch';
import { getToolCallerChain } from '../../src/lib/tool-caller';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

async function batch(executor: OpenAILLMExecutor, names: string[]) {
  const calls = names.map((name, i): ToolCall => ({ id: `c${i}`, name, arguments: {} }));
  executor.getMessages().push({ role: 'assistant', tool_calls: calls });
  return (executor as unknown as {
    handleToolCalls(response: Response, handler: null): Promise<Response>;
  }).handleToolCalls({ content: '', tool_calls: calls }, null);
}

function executorWith(tools: Tool[]) {
  const executor = new OpenAILLMExecutor('unused');
  for (const tool of tools) executor.addTool(tool);
  executor.addTool({ name: 'done', parameters: [], endsTurn: true, executor: async () => 'done' });
  return executor;
}

describe('OpenAI native read batches', () => {
  it('checkpoints completed results before a later command finishes', async () => {
    const gate = deferred(); let commandStarted = false;
    const executor = executorWith([
      { name: 'read', readOnly: true, parameters: [], executor: async () => 'read result' },
      { name: 'command', parameters: [], executor: async () => { commandStarted = true; await gate.promise; return 'command result'; } },
    ]);
    const pending = batch(executor, ['read', 'command', 'done']);
    try {
      await vi.waitFor(() => expect(commandStarted).toBe(true));
      expect(executor.getMessages().filter((message) => message.role === 'tool')).toMatchObject([
        { tool_call_id: 'c0', content: 'read result' },
      ]);
    } finally {
      gate.resolve(); await pending;
    }
  });

  it('overlaps independent reads, preserves result order, and waits before an edit', async () => {
    const a = deferred(); const b = deferred(); const started: string[] = [];
    const executor = executorWith([
      { name: 'a', readOnly: true, parameters: [], executor: async () => { started.push('a'); await a.promise; return 'A'; } },
      { name: 'b', readOnly: true, parameters: [], executor: async () => { started.push('b'); await b.promise; return 'B'; } },
      { name: 'edit', parameters: [], executor: async () => { started.push('edit'); return 'edited'; } },
    ]);
    const pending = batch(executor, ['a', 'b', 'edit', 'done']);
    await vi.waitFor(() => expect(started).toEqual(['a', 'b']));
    b.resolve(); await Promise.resolve();
    expect(started).not.toContain('edit');
    a.resolve();
    expect((await pending).turnEndedBy).toBe('done');
    expect(started).toEqual(['a', 'b', 'edit']);
    expect(executor.getMessages().filter((m) => m.role === 'tool')).toMatchObject([
      { tool_call_id: 'c0', content: 'A' }, { tool_call_id: 'c1', content: 'B' },
      { tool_call_id: 'c2', content: 'edited' }, { tool_call_id: 'c3', content: 'done' },
    ]);
  });

  it('keeps tool filters and answers failed calls without dropping their siblings', async () => {
    const forbidden = vi.fn(async () => 'must not run');
    const executor = executorWith([
      { name: 'blocked', readOnly: true, parameters: [], executor: forbidden },
      { name: 'bad', readOnly: true, parameters: [], executor: async () => { throw new Error('read failed'); } },
      { name: 'good', readOnly: true, parameters: [], executor: async () => 'ok' },
    ]);
    executor.setToolUseFilter((call) => call.name === 'blocked' ? { allowUse: false, response: 'denied' } : { allowUse: true });
    await batch(executor, ['blocked', 'bad', 'good', 'done']);
    expect(forbidden).not.toHaveBeenCalled();
    expect(executor.getMessages().filter((m) => m.role === 'tool')).toMatchObject([
      { tool_call_id: 'c0', content: '[FILTERED] denied' },
      { tool_call_id: 'c1', content: expect.stringContaining('read failed') },
      { tool_call_id: 'c2', content: 'ok' }, { tool_call_id: 'c3', content: 'done' },
    ]);
  });

  it('interrupts every active read and does not start the following mutation', async () => {
    const signals: AbortSignal[] = []; const edit = vi.fn(async () => 'edited');
    const read = async () => new Promise<string>((resolve) => {
      const signal = getToolAbortSignal()!; signals.push(signal);
      signal.addEventListener('abort', () => resolve('stopped'), { once: true });
    });
    const executor = executorWith([
      { name: 'a', readOnly: true, parameters: [], executor: read },
      { name: 'b', readOnly: true, parameters: [], executor: read },
      { name: 'edit', parameters: [], executor: edit },
    ]);
    const pending = batch(executor, ['a', 'b', 'edit']);
    await vi.waitFor(() => expect(signals).toHaveLength(2));
    executor.interrupt('stop batch');
    await pending;
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(edit).not.toHaveBeenCalled();
    expect(executor.getMessages().filter((m) => m.role === 'tool')).toHaveLength(3);
  });
});

describe('tool caller chain', () => {
  // The hardware queue tells agents of one session apart by it: a subagent's
  // calls run inside its parent's call, so its chain ends parent, child.
  it('names the calling agent, under the agent whose call started it', async () => {
    const seen: Array<readonly string[]> = [];
    const child = executorWith([{ name: 'probe', parameters: [], executor: async () => { seen.push(getToolCallerChain()); return 'ok'; } }]);
    const parent = executorWith([
      { name: 'probe', parameters: [], executor: async () => { seen.push(getToolCallerChain()); return 'ok'; } },
      { name: 'delegate', parameters: [], executor: async () => { await batch(child, ['probe', 'done']); return 'delegated'; } },
    ]);
    await batch(parent, ['probe', 'delegate', 'done']);
    expect(seen).toHaveLength(2);
    expect(seen[0]).toHaveLength(1);
    expect(seen[1]).toEqual([seen[0][0], expect.stringMatching(/^agent_/)]);
    expect(seen[1][1]).not.toBe(seen[0][0]);
    expect(getToolCallerChain()).toEqual([]);
  });
});

describe('bounded read dispatcher', () => {
  it('limits concurrency to four and serializes duplicate requests', async () => {
    const gate = deferred(); let active = 0; let peak = 0; const starts: number[] = [];
    const calls = Array.from({ length: 6 }, (_, i) => ({ name: 'read', arguments: { i } }));
    const pending = mapToolCalls(calls, () => true, async (call) => {
      const i = Number(call.arguments.i); starts.push(i); peak = Math.max(peak, ++active);
      await gate.promise; active--; return i;
    });
    await vi.waitFor(() => expect(starts).toHaveLength(4));
    gate.resolve(); expect(await pending).toEqual([0, 1, 2, 3, 4, 5]); expect(peak).toBe(4);
    const order: string[] = []; const call = { name: 'read', arguments: {} };
    await mapToolCalls([call, call], () => true, async () => { order.push('start'); await Promise.resolve(); order.push('end'); });
    expect(order).toEqual(['start', 'end', 'start', 'end']);
  });

  it('settles active siblings before rejecting and never crosses the next barrier', async () => {
    const gate = deferred(); const next = vi.fn(); let siblingDone = false;
    const calls = ['bad', 'slow', 'write'].map((name) => ({ name, arguments: {} }));
    const pending = mapToolCalls(calls, (call) => call.name !== 'write', async (call) => {
      if (call.name === 'bad') throw new Error('bad');
      if (call.name === 'write') return next();
      await gate.promise; siblingDone = true;
    });
    const rejected = expect(pending).rejects.toThrow('bad');
    expect(siblingDone).toBe(false); gate.resolve(); await rejected;
    expect(siblingDone).toBe(true); expect(next).not.toHaveBeenCalled();
  });
});


test('the parallel wire flag remains opt-in for compatible endpoints', () => {
  const executor = executorWith([{ name: 'read', readOnly: true, parameters: [], executor: async () => 'ok' }]);
  const params = () => (executor as unknown as { chatParams(input: unknown): Record<string, unknown> }).chatParams([]);
  expect(params()).not.toHaveProperty('parallel_tool_calls');
  executor.setParams({ parallel_tool_calls: true });
  expect(params().parallel_tool_calls).toBe(true);
});
