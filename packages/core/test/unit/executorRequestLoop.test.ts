import { describe, expect, it, vi } from 'vitest';

import AnthropicLLMExecutor from '../../src/classes/AnthropicLLMExecutor.js';
import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import GeminiLLMExecutor, { geminiSchema } from '../../src/classes/GeminiLLMExecutor.js';
import type { StreamingChunk, Tool } from '../../src/classes/LLMExecutor.js';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';
import { parametersFromJsonSchema, toolParametersSchema } from '../../src/lib/tool-schema.js';

/** Provider requests, retries, Stop and tool schemas, against stubbed SDK clients. */

const noRetry = { maxRetries: 0, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1, useJitter: false };

/** A calibration store that records samples instead of writing a file. */
function fakeCalibration(executor: object) {
  const samples: Array<{ estimate: number; real: number }> = [];
  (executor as { calibrationStore: unknown }).calibrationStore = {
    recordSample: (_model: string, estimate: number, real: number) => { samples.push({ estimate, real }); return real / estimate; },
    getRatio: () => 1,
    load: async () => {},
  };
  return samples;
}

const anthropicText = (text: string, inputTokens = 10) => (async function* () {
  yield { type: 'message_start', message: { usage: { input_tokens: inputTokens } } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } };
  yield { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } };
})();

const anthropicToolUse = (name: string, json: string, inputTokens = 10) => (async function* () {
  yield { type: 'message_start', message: { usage: { input_tokens: inputTokens } } };
  yield { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: `tu_${Math.random().toString(36).slice(2, 8)}`, name, input: {} } };
  yield { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: json } };
  yield { type: 'content_block_stop', index: 0 };
  yield { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } };
})();

const openAIText = (content: string) => (async function* () {
  yield { choices: [{ delta: { content }, finish_reason: 'stop' }] };
})();

describe('Anthropic requests', () => {
  it('sends the system prompt, with retries left to the executor and a signal on every request', async () => {
    const executor = new AnthropicLLMExecutor('k');
    const create = vi.fn(async () => anthropicText('ok'));
    (executor as any).anthropicClient = { messages: { create } };
    executor.setSystemPrompt('YOU ARE THE PERSONA');
    await executor.execute('hello');
    const [request, options] = create.mock.calls[0] as unknown as [Record<string, unknown>, { signal?: AbortSignal }];
    expect(request.system).toBe('YOU ARE THE PERSONA');
    expect(JSON.stringify(request.messages)).not.toContain('YOU ARE THE PERSONA');
    expect(options.signal).toBeInstanceOf(AbortSignal);
    expect(new AnthropicLLMExecutor('k')['anthropicClient'].maxRetries).toBe(0);
  });

  it('retries the failed request alone: the tool round before it does not run again', async () => {
    const executor = new AnthropicLLMExecutor('k');
    executor.setRetryPolicy({ ...noRetry, maxRetries: 3 });
    executor.setAutoPerformTool(true);
    const write = vi.fn(async () => 'ok');
    executor.addTool({ name: 'write_file', parameters: [{ name: 'path', type: 'string', required: true }], executor: write });
    const create = vi.fn()
      .mockResolvedValueOnce(anthropicToolUse('write_file', '{"path":"a.txt"}'))
      .mockRejectedValueOnce(Object.assign(new Error('529 overloaded'), { status: 529 }))
      .mockResolvedValueOnce(anthropicText('done'));
    (executor as any).anthropicClient = { messages: { create } };

    const response = await executor.execute('write a.txt');
    expect(response.content).toBe('done');
    expect(write).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(3);
  });

  it('does not retry an interrupt, whatever its reason says', async () => {
    const executor = new AnthropicLLMExecutor('k');
    executor.setRetryPolicy({ ...noRetry, maxRetries: 3, initialDelay: 50, maxDelay: 50 });
    const create = vi.fn(async () => (async function* () {
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 10));
        yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '.' } };
      }
    })());
    (executor as any).anthropicClient = { messages: { create } };
    setTimeout(() => executor.interrupt("Moving this chat to the connection 'Other'."), 30);
    await expect(executor.execute('hi')).rejects.toThrow("Moving this chat to the connection 'Other'.");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('pairs each request\'s usage with its own estimate', async () => {
    const executor = new AnthropicLLMExecutor('k');
    executor.setModel('claude-probe');
    executor.setAutoPerformTool(true);
    executor.setMaxContextSize(200_000);
    executor.addTool({ name: 'read', parameters: [], executor: async () => 'R'.repeat(4000) });
    const samples = fakeCalibration(executor);
    const create = vi.fn()
      .mockResolvedValueOnce(anthropicToolUse('read', '{}', 100))
      .mockResolvedValueOnce(anthropicText('done', 900));
    (executor as any).anthropicClient = { messages: { create } };
    await executor.executeStreaming('hello', () => {});
    expect(samples).toHaveLength(2);
    // The second request carries the 4,000-character result: its estimate is the larger one.
    expect(samples[1].estimate).toBeGreaterThan(samples[0].estimate + 500);
    expect(samples.map((s) => s.real)).toEqual([100, 900]);
  });

  it('sends each tool parameter\'s whole schema', () => {
    const executor = new AnthropicLLMExecutor('k');
    const tool: Tool = {
      name: 'todo_add',
      parameters: [{ name: 'items', type: 'array', items: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] }, required: true }],
      executor: async () => '',
    };
    expect(executor.toAnthropicTool(tool).input_schema).toEqual({
      type: 'object',
      properties: { items: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } } },
      required: ['items'],
    });
  });
});

describe('Stop', () => {
  it('during a tool call sends no follow-up request', async () => {
    const executor = new OpenAILLMExecutor('https://example.invalid/v1', 'k');
    executor.setAutoPerformTool(true);
    executor.addTool({ name: 'build', parameters: [], executor: async () => { executor.interrupt('user pressed stop'); return 'built'; } });
    const create = vi.fn()
      .mockResolvedValueOnce((async function* () {
        yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'build', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] };
      })())
      .mockResolvedValueOnce(openAIText('follow-up answer after Stop'));
    (executor as any).openai = { chat: { completions: { create } } };
    const response = await executor.executeStreaming('build it', () => {});
    expect(create).toHaveBeenCalledTimes(1);
    expect(response.content).toBe('user pressed stop');
    expect(executor.getMessages().filter((m) => m.role === 'tool')).toMatchObject([{ tool_call_id: 'c1', content: 'built' }]);
  });

  it('during a retry wait ends the turn without another request', async () => {
    const executor = new OpenAILLMExecutor('https://example.invalid/v1', 'k');
    executor.setRetryPolicy({ ...noRetry, maxRetries: 3, initialDelay: 300, maxDelay: 300 });
    const create = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('429 rate limited'), { status: 429 }))
      .mockResolvedValue(openAIText('answer generated after Stop'));
    (executor as any).openai = { chat: { completions: { create } } };
    setTimeout(() => executor.interrupt('user pressed stop'), 50);
    const started = Date.now();
    await expect(executor.executeStreaming('hi', () => {})).rejects.toThrow('user pressed stop');
    expect(Date.now() - started).toBeLessThan(250);
    expect(create).toHaveBeenCalledTimes(1);
  });

  class Compacting extends BaseLLMExecutor {
    onSummary: (signal?: AbortSignal) => Promise<string> = async () => 'summary';
    seed(n: number) {
      for (let i = 0; i < n; i++) {
        this.messages.push({ role: 'user', content: `question ${i} ${'words '.repeat(200)}` });
        this.messages.push({ role: 'assistant', content: `answer ${i} ${'words '.repeat(200)}` });
      }
    }
    history() { return this.messages; }
    async requestOneShot(_s: string, _u: string, _m?: number, signal?: AbortSignal) { return this.onSummary(signal); }
  }

  it('during a compaction ends it and leaves the history as it was', async () => {
    const executor = new Compacting();
    executor.seed(20);
    const before = [...executor.history()];
    executor.onSummary = async (signal) => {
      executor.interrupt('user pressed stop');
      if (signal?.aborted) throw new Error('aborted');
      return 'summary';
    };
    await expect(executor.condenseContextIfNeeded('', { targetTokenLimit: 2000 })).rejects.toThrow('user pressed stop');
    expect(executor.history()).toEqual(before);
  });

  it('left over from a stopped turn does not stop a later compaction', async () => {
    const executor = new Compacting();
    executor.seed(20);
    executor.interrupt('an earlier stop');
    const result = await executor.condenseContextIfNeeded('', { targetTokenLimit: 2000 });
    expect(result.condensingApplied).toBe(true);
  });

  it('reaches a compaction summary request', async () => {
    const executor = new OpenAILLMExecutor('https://example.invalid/v1', 'k');
    const signals: Array<AbortSignal | undefined> = [];
    executor.requestOneShot = async (_s, _u, _m, signal) => { signals.push(signal); return 'summary'; };
    await (executor as any).requestCompactionSummary('transcript');
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });
});

describe('OpenAI-compatible replies', () => {
  it('reads a reply that mentions a <tool_call> tag as text', async () => {
    const executor = new OpenAILLMExecutor('https://example.invalid/v1', 'k');
    executor.setRetryPolicy(noRetry);
    (executor as any).openai = { chat: { completions: { create: async () => ({ choices: [{ message: { content: 'Qwen wraps calls in a <tool_call> tag, like this.' } }] }) } } };
    const response = await executor.execute('how does qwen format tool calls?');
    expect(response.content).toBe('Qwen wraps calls in a <tool_call> tag, like this.');
    expect(response.tool_calls).toBeUndefined();
  });

  it('asks a stream for its usage and calibrates from it', async () => {
    const executor = new OpenAILLMExecutor('http://127.0.0.1:9/v1', 'k');
    executor.setParams({ model: 'probe-model' });
    executor.setMaxContextSize(100_000);
    const samples = fakeCalibration(executor);
    let params: Record<string, unknown> | undefined;
    (executor as any).openai = { chat: { completions: { create: async (p: Record<string, unknown>) => {
      params = p;
      return (async function* () {
        yield { choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] };
        yield { choices: [], usage: { prompt_tokens: 777, completion_tokens: 1, total_tokens: 778 } };
      })();
    } } } };
    await executor.executeStreaming('hi', () => {});
    expect(params?.stream_options).toEqual({ include_usage: true });
    expect(samples).toEqual([expect.objectContaining({ real: 777 })]);
  });

  it('tells the consumer to drop what a failed stream sent before it is retried', async () => {
    const executor = new OpenAILLMExecutor('http://127.0.0.1:9/v1', 'k');
    executor.setRetryPolicy({ ...noRetry, maxRetries: 2 });
    let attempt = 0;
    (executor as any).openai = { chat: { completions: { create: async () => {
      const n = ++attempt;
      return (async function* () {
        if (n === 1) {
          yield { choices: [{ delta: { content: 'Hello ' }, finish_reason: null }] };
          throw Object.assign(new Error('upstream 500'), { status: 500 });
        }
        yield { choices: [{ delta: { content: 'World' }, finish_reason: 'stop' }] };
      })();
    } } } };
    const chunks: StreamingChunk[] = [];
    const response = await executor.executeStreaming('hi', (c) => chunks.push(c));
    expect(response.content).toBe('World');
    const deltas = chunks.map((c) => (c.reset ? '<reset>' : c.delta)).join('');
    expect(deltas).toBe('Hello <reset>World');
  });

  it('does not run a call whose arguments are not JSON', async () => {
    const executor = new OpenAILLMExecutor('http://127.0.0.1:9/v1', 'k');
    executor.setAutoPerformTool(true);
    const write = vi.fn(async () => 'written');
    executor.addTool({ name: 'fs_write', parameters: [{ name: 'path', type: 'string', required: true }], executor: write });
    const create = vi.fn()
      .mockResolvedValueOnce((async function* () {
        yield { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'fs_write', arguments: '{"path": "a.t' } }] }, finish_reason: 'tool_calls' }] };
      })())
      .mockResolvedValueOnce(openAIText('retrying'));
    (executor as any).openai = { chat: { completions: { create } } };
    await executor.executeStreaming('write', () => {});
    expect(write).not.toHaveBeenCalled();
    expect(executor.getMessages().find((m) => m.role === 'tool')?.content).toContain('were not a valid JSON object');
  });
});

describe('Gemini', () => {
  function stub(executor: GeminiLLMExecutor, replies: unknown[], sent: unknown[][] = []) {
    (executor as any).geminiClient = {
      models: {
        generateContent: async (request: { contents: unknown[]; config: { abortSignal?: AbortSignal } }) => {
          sent.push(JSON.parse(JSON.stringify(request.contents)));
          expect(request.config.abortSignal).toBeInstanceOf(AbortSignal);
          const reply = replies.shift();
          if (!reply) throw new Error('no more replies');
          return reply;
        },
        generateContentStream: async (request: { contents: unknown[] }) => {
          sent.push(JSON.parse(JSON.stringify(request.contents)));
          const reply = replies.shift() as unknown[];
          return (async function* () { for (const chunk of reply) yield chunk; })();
        },
      },
    };
  }
  const call = (name: string) => ({ candidates: [{ content: { parts: [{ functionCall: { name, args: {} }, thoughtSignature: `sig-${name}` }] } }] });
  const text = (t: string) => ({ candidates: [{ content: { parts: [{ text: t }] } }], usageMetadata: { promptTokenCount: 42, candidatesTokenCount: 3, totalTokenCount: 45 } });

  it('reads thought parts as reasoning, not as the answer', async () => {
    const executor = new GeminiLLMExecutor('k');
    executor.setParams({ reasoning_effort: 'high' });
    stub(executor, [[{ candidates: [{ content: { parts: [{ text: 'SECRET-THOUGHT ', thought: true }, { text: 'answer' }] } }] }]]);
    const reasoning: string[] = [];
    const response = await executor.executeStreaming('hi', (c) => { if (c.reasoning_delta) reasoning.push(c.reasoning_delta); });
    expect(response.content).toBe('answer');
    expect(response.thinking).toBe('SECRET-THOUGHT ');
    expect(reasoning.join('')).toBe('SECRET-THOUGHT ');
  });

  it('gives each call its own id, answers it by its own name, and sends its signature back', async () => {
    const executor = new GeminiLLMExecutor('k');
    executor.setAutoPerformTool(true);
    executor.addTool({ name: 'alpha', parameters: [], executor: async () => 'alpha-result' });
    executor.addTool({ name: 'beta', parameters: [], executor: async () => 'beta-result' });
    const sent: unknown[][] = [];
    stub(executor, [call('alpha'), text('done1'), call('beta'), text('done2')], sent);
    await executor.execute('turn1');
    await executor.execute('turn2');
    const ids = executor.getMessages().flatMap((m) => ('tool_calls' in m ? m.tool_calls.map((t) => t.id) : []));
    expect(new Set(ids).size).toBe(2);
    const parts = (sent.at(-1) as Array<{ parts: Array<Record<string, any>> }>).flatMap((c) => c.parts);
    expect(parts.filter((p) => p.functionResponse).map((p) => `${p.functionResponse.name}<-${p.functionResponse.response.result}`))
      .toEqual(['alpha<-alpha-result', 'beta<-beta-result']);
    expect(parts.filter((p) => p.functionCall).map((p) => p.thoughtSignature)).toEqual(['sig-alpha', 'sig-beta']);
    expect(executor.getCurrentTokenUsage()?.inputTokens).toBe(42);
  });

  it('retries a reply with no candidates as an empty one', async () => {
    const executor = new GeminiLLMExecutor('k');
    stub(executor, [{ candidates: [] }, text('second time')]);
    const response = await executor.execute('hi');
    expect(response.content).toBe('second time');
    expect(executor.getMessages().some((m) => typeof m.content === 'string' && m.content.startsWith('Error'))).toBe(false);
  });

  it('keeps a turn ended by a tool ended through a nested turn in the same batch', async () => {
    const executor = new GeminiLLMExecutor('k');
    executor.setAutoPerformTool(true);
    executor.addTool({ name: 'ender', parameters: [], endsTurn: true, executor: async () => 'ended' });
    executor.addTool({ name: 'nested', parameters: [], executor: async () => `nested said ${(await executor.execute('nested prompt')).content}` });
    const both = { candidates: [{ content: { parts: [{ functionCall: { name: 'ender', args: {} } }, { functionCall: { name: 'nested', args: {} } }] } }] };
    const sent: unknown[][] = [];
    stub(executor, [both, text('nested-reply'), text('OUTER-FOLLOW-UP')], sent);
    const response = await executor.execute('outer');
    expect(response.turnEndedBy).toBe('ender');
    expect(sent).toHaveLength(2);
  });

  it('sends array parameters with their items, in the schema subset it takes', () => {
    expect(geminiSchema({
      type: 'object',
      additionalProperties: false,
      properties: {
        fields: { type: 'array', items: { type: 'object', properties: { name: { type: ['string', 'null'] } }, additionalProperties: false } },
        value: { oneOf: [{ type: 'string' }, { type: 'number' }] },
      },
      required: ['fields'],
    })).toEqual({
      type: 'object',
      properties: {
        fields: { type: 'array', items: { type: 'object', properties: { name: { type: 'string', nullable: true } } } },
        value: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      },
      required: ['fields'],
    });
  });
});

describe('tool schemas', () => {
  it('round-trip an MCP input schema without losing items, enums, nested objects or anyOf', () => {
    const inputSchema = {
      type: 'object',
      properties: {
        fields: { type: 'array', description: 'Fields', items: { type: 'object', properties: { ref: { type: 'string' } }, required: ['ref'] } },
        values: { type: 'array', items: { type: 'string' } },
        mode: { type: 'string', enum: ['a', 'b'], default: 'a' },
        target: { type: 'object', properties: { x: { type: 'number' } }, required: ['x'] },
        either: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      },
      required: ['fields'],
    };
    const parameters = parametersFromJsonSchema(inputSchema);
    expect(parameters.find((p) => p.name === 'fields')?.required).toBe(true);
    expect(toolParametersSchema({ parameters })).toEqual({ ...inputSchema, required: ['fields'] });
  });
});
