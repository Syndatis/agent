import { afterEach, describe, expect, it } from 'vitest';

import { wrapToolForDescriptive } from '../../src/agents/descriptive-tool.js';
import type { Tool } from '../../src/classes/LLMExecutor.js';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';

/**
 * One API request's worth of model behaviour: a string is a plain-text
 * answer (ends the turn the normal way), an array is a batch of tool calls.
 */
type Step = string | Array<{ name: string; args?: Record<string, unknown> }>;

type SeenRequest = { lastRole: string; toolMessages: string[] };

/**
 * Stand in for the chat-completions endpoint. The executor is built INSIDE
 * the stub window because the SDK binds fetch at client construction.
 */
function scriptedExecutor(script: Step[]): { executor: OpenAILLMExecutor; requests: SeenRequest[] } {
  const requests: SeenRequest[] = [];
  let n = 0;
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; content?: string }> };
    requests.push({
      lastRole: body.messages[body.messages.length - 1].role,
      toolMessages: body.messages.filter((m) => m.role === 'tool').map((m) => m.content ?? ''),
    });
    const step = script[n++] ?? 'nothing more to do.';
    const message = typeof step === 'string'
      ? { role: 'assistant', content: step }
      : {
          role: 'assistant',
          content: '',
          tool_calls: step.map((c, i) => ({
            id: `call_${n}_${i}`,
            type: 'function',
            function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
          })),
        };
    const payload = {
      id: 'x', object: 'chat.completion', model: 'fake',
      choices: [{ index: 0, message, finish_reason: typeof step === 'string' ? 'stop' : 'tool_calls' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof globalThis.fetch;
  const executor = new OpenAILLMExecutor('http://fake.local/v1', 'k');
  executor.setAutoPerformTool(true);
  return { executor, requests };
}

function tool(name: string, result: string | { content: string; endsTurn?: boolean }, extra: Partial<Tool> = {}): Tool {
  return { name, description: name, parameters: [], executor: async () => result, ...extra };
}

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

describe('a tool that ends the turn', () => {
  it('stops the executor from asking for a follow-up completion', async () => {
    // The exact shape of a workflow transition: the batch is [memory_set,
    // next]; once `next` has run, the next prompt belongs to the new state.
    const { executor, requests } = scriptedExecutor([
      [{ name: 'memory_set' }, { name: 'next' }],
      'this follow-up must never be requested',
    ]);
    executor.addTool(tool('memory_set', 'stored'));
    executor.addTool(tool('next', { content: 'Transitioned to critique', endsTurn: true }));

    const response = await executor.execute('go');

    expect(requests).toHaveLength(1);
    expect(response.turnEndedBy).toBe('next');
    // The whole batch was still executed and answered, so the history is
    // valid for whatever prompt comes next.
    expect(response.tool_calls?.map((c) => c.name)).toEqual(['memory_set', 'next']);
    const history = (executor as unknown as { messages: Array<{ role: string; content: string }> }).messages;
    expect(history.slice(-2).map((m) => [m.role, m.content])).toEqual([
      ['tool', 'stored'],
      ['tool', 'Transitioned to critique'],
    ]);
  });

  it('honours a static Tool.endsTurn as well', async () => {
    const { executor, requests } = scriptedExecutor([[{ name: 'finish' }], 'never']);
    executor.addTool(tool('finish', 'finished', { endsTurn: true }));

    const response = await executor.execute('go');

    expect(requests).toHaveLength(1);
    expect(response.turnEndedBy).toBe('finish');
  });

  it('lets a refused call keep the turn going', async () => {
    // A transition that was refused (missing memory) returns a plain result:
    // the model must get a follow-up so it can fix things and retry.
    const { executor, requests } = scriptedExecutor([[{ name: 'next' }], 'retrying later']);
    executor.addTool(tool('next', { content: '[TRANSITION_REFUSED] not yet', endsTurn: false }, { endsTurn: true }));

    const response = await executor.execute('go');

    expect(requests).toHaveLength(2);
    expect(requests[1].lastRole).toBe('tool');
    expect(response.turnEndedBy).toBeUndefined();
    expect(response.content).toBe('retrying later');
  });

  it('does not leak the request into the next turn', async () => {
    const { executor, requests } = scriptedExecutor([[{ name: 'next' }], 'hello']);
    executor.addTool(tool('next', 'moved', { endsTurn: true }));

    await executor.execute('go');
    const second = await executor.execute('and now?');

    expect(requests).toHaveLength(2);
    expect(second.content).toBe('hello');
    expect(second.turnEndedBy).toBeUndefined();
  });
});

describe('wrapToolForDescriptive', () => {
  it('keeps endsTurn on the wrapped tool', () => {
    // The wrapper used to copy fields by name and silently dropped this one,
    // which would have made every transition tool lose its turn-ending.
    const wrapped = wrapToolForDescriptive(tool('next', 'moved', { endsTurn: true }));
    expect(wrapped.endsTurn).toBe(true);
  });
});
