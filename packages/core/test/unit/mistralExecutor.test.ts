import { describe, expect, it, vi } from 'vitest';

import type { Tool } from '../../src/classes/LLMExecutor.js';
import MistralLLMExecutor from '../../src/classes/MistralLLMExecutor.js';

/**
 * What the Mistral executor sends and how it reads the answer. Every request
 * a chat made carried our parameter LIST as `function.parameters`, which the
 * SDK refuses before sending ("expected record, received array"): the
 * connection failed on every turn (2026-11-05). The rest was found replaying
 * chats against the live API (.claude/mistral-probe).
 */

const readFile: Tool = {
  name: 'read_file',
  description: 'Read a file.',
  parameters: [
    { name: 'path', type: 'string', description: 'The path', required: true },
    { name: 'encoding', type: 'string', enum: ['utf8', 'base64'], required: false },
    { name: 'globs', type: 'array', items: { type: 'string' }, required: false, longForm: true },
  ],
  executor: async () => 'contents',
};

const answer = (content: unknown, toolCalls?: unknown[]) => ({ choices: [{ message: { content, ...(toolCalls ? { toolCalls } : {}) } }] });

/** A fake client; `retrieve` answers the models endpoint (a 262k window unless given). */
function client(overrides: { complete?: ReturnType<typeof vi.fn>; stream?: ReturnType<typeof vi.fn>; retrieve?: ReturnType<typeof vi.fn> } = {}) {
  return {
    chat: { complete: overrides.complete ?? vi.fn(async () => answer('ok')), stream: overrides.stream ?? vi.fn() },
    models: { retrieve: overrides.retrieve ?? vi.fn(async () => ({ maxContextLength: 262144 })) },
  };
}

function executor(fake: ReturnType<typeof client>, model = `test-model-${Math.random()}`) {
  const exec = new MistralLLMExecutor('test-key', fake as never);
  exec.setModel(model);
  return exec;
}

async function* chunks(...parts: Array<Record<string, unknown>>) {
  for (const data of parts) yield { data };
}

describe('Mistral executor requests', () => {
  it('sends each tool as a JSON-schema object, keeping enums and items', async () => {
    const fake = client();
    const exec = executor(fake);
    exec.addTool(readFile);
    await exec.execute('Read it');
    const [request, options] = fake.chat.complete.mock.calls[0];
    expect(request.tools).toEqual([{
      type: 'function',
      function: {
        name: 'read_file',
        description: 'Read a file.',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'The path' },
            encoding: { type: 'string', enum: ['utf8', 'base64'] },
            globs: { type: 'array', items: { type: 'string' } },
          },
          required: ['path'],
        },
      },
    }]);
    expect(options.signal).toBeInstanceOf(AbortSignal);
    // The API picks what the model can still produce unless the connection sets a cap.
    expect(request).not.toHaveProperty('maxTokens');
  });

  it('leaves out an assistant message with neither content nor tool calls, which the API refuses', async () => {
    const fake = client();
    const exec = executor(fake);
    exec.addMessage({ role: 'user', content: 'Hi' });
    exec.addMessage({ role: 'assistant', content: '', thinking: 'Only reasoned.' } as never);
    exec.addMessage({ role: 'assistant', content: '', tool_calls: [{ id: 'call_0_8f2c41d9', name: 'read_file', arguments: { path: 'a' } }] } as never);
    exec.addMessage({ role: 'tool', content: 'alpha', tool_call_id: 'call_0_8f2c41d9' });
    await exec.execute('Go on');
    const sent = fake.chat.complete.mock.calls[0][0].messages.filter((m: { role: string }) => m.role !== 'system');
    expect(sent.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(sent[1]).toMatchObject({ toolCalls: [{ id: 'call_0_8f2c41d9', function: { name: 'read_file', arguments: { path: 'a' } } }] });
  });

  it('learns the model context window from the API once, unless the connection set one', async () => {
    const fake = client();
    const exec = executor(fake, 'window-model');
    await exec.execute('One');
    await exec.execute('Two');
    expect((exec as unknown as { maxContextSize: number }).maxContextSize).toBe(262144);
    expect(fake.models.retrieve).toHaveBeenCalledTimes(1);

    const declared = executor(client(), 'declared-model');
    declared.setMaxContextSize(32000);
    await declared.execute('One');
    expect((declared as unknown as { maxContextSize: number }).maxContextSize).toBe(32000);
  });

  it('carries on without a window when the models endpoint fails', async () => {
    const fake = client({ retrieve: vi.fn(async () => { throw new Error('offline'); }) });
    const exec = executor(fake);
    await expect(exec.execute('One')).resolves.toMatchObject({ content: 'ok' });
    expect((exec as unknown as { maxContextSize?: number }).maxContextSize).toBeFalsy();
  });

  it('reads content sent as chunks, reasoning included', async () => {
    const fake = client({ complete: vi.fn(async () => answer([
      { type: 'thinking', thinking: [{ type: 'text', text: '17*23 = 391' }] },
      { type: 'text', text: '391' },
    ])) });
    const response = await executor(fake).execute('17*23?');
    expect(response).toMatchObject({ content: '391', thinking: '17*23 = 391' });
  });
});

describe('Mistral streaming', () => {
  it('joins a tool call split across chunks by index, keeps parallel calls, and reports the usage the stream gives', async () => {
    const stream = vi.fn(async () => chunks(
      { choices: [{ delta: { content: 'Reading.' } }] },
      { choices: [{ delta: { toolCalls: [{ id: 'aaaaaaaa1', index: 0, function: { name: 'read_file', arguments: '{"path": ' } }] } }] },
      { choices: [{ delta: { toolCalls: [{ index: 0, function: { name: '', arguments: '"a.txt"}' } }, { id: 'bbbbbbbb2', index: 1, function: { name: 'read_file', arguments: '{"path": "b.txt"}' } }] }, finishReason: 'tool_calls' }],
        usage: { promptTokens: 120, completionTokens: 30, totalTokens: 150 } },
    ));
    const exec = executor(client({ stream }));
    exec.addTool(readFile);
    const streamed: string[] = [];
    const response = await exec.executeStreaming('Read both', (c) => streamed.push(c.delta ?? ''));
    expect(response.content).toBe('Reading.');
    expect(response.tool_calls).toEqual([
      { id: 'aaaaaaaa1', name: 'read_file', arguments: { path: 'a.txt' } },
      { id: 'bbbbbbbb2', name: 'read_file', arguments: { path: 'b.txt' } },
    ]);
    expect(streamed.join('')).toBe('Reading.');
    expect(exec.getCurrentTokenUsage()).toMatchObject({ inputTokens: 120, outputTokens: 30, totalTokens: 150 });
  });

  it('turns arguments that are not JSON into an empty call, so the tool says what is missing', async () => {
    const stream = vi.fn(async () => chunks(
      { choices: [{ delta: { toolCalls: [{ id: 'ccccccccc', index: 0, function: { name: 'read_file', arguments: '{"path": "a.t' } }] }, finishReason: 'tool_calls' }] },
    ));
    const response = await executor(client({ stream })).executeStreaming('Read', () => {});
    expect(response.tool_calls).toEqual([{ id: 'ccccccccc', name: 'read_file', arguments: {} }]);
  });

  it('stops a stream in flight when interrupted, with the reason', async () => {
    let exec!: MistralLLMExecutor;
    const stream = vi.fn(async () => (async function* () {
      yield { data: { choices: [{ delta: { content: 'One' } }] } };
      exec.interrupt('Stopped by the user.');
      yield { data: { choices: [{ delta: { content: 'Two' } }] } };
    })());
    exec = executor(client({ stream }));
    await expect(exec.executeStreaming('Write', () => {})).rejects.toThrow('Stopped by the user.');
  });
});

describe('Mistral context overflow', () => {
  it('reads the window from Mistral\'s wording, for the compaction target', () => {
    const exec = new MistralLLMExecutor('test-key', client() as never);
    const error = new Error('API error occurred: Status 400 Body: {"message":"Prompt 154008 > 131072 maximum context length","type":"invalid_request_prompt_too_long"}');
    expect((exec as unknown as { isContextOverflowError(e: unknown): boolean }).isContextOverflowError(error)).toBe(true);
    expect((exec as unknown as { overflowCompactionTarget(e: unknown): number }).overflowCompactionTarget(error)).toBe(65536);
  });

  it('compacts and retries once the API says the prompt is too long', async () => {
    const overflow = Object.assign(new Error('Status 400 Body: {"message":"Prompt 154008 > 131072 maximum context length"}'), { statusCode: 400 });
    const complete = vi.fn().mockRejectedValueOnce(overflow).mockResolvedValue(answer('fits now'));
    const exec = executor(client({ complete }));
    const compact = vi.spyOn(exec as unknown as { compactAfterOverflow(e: unknown): Promise<boolean> }, 'compactAfterOverflow').mockResolvedValue(true);
    await expect(exec.execute('Long chat')).resolves.toMatchObject({ content: 'fits now' });
    expect(compact).toHaveBeenCalledWith(overflow);
    expect(complete).toHaveBeenCalledTimes(2);
  });
});
