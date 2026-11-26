import type { Message } from '../../src/classes/LLMExecutor';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor';
import { repairToolExchanges } from '../../src/lib/history-repair';
import { TokenCalibrationStore, __setSharedTokenCalibrationStore } from '../../src/lib/token-counting/TokenCalibrationStore';

type Delta = Record<string, unknown>;

function stream(deltas: Delta[], finish: string) {
  return {
    async *[Symbol.asyncIterator]() {
      for (let i = 0; i < deltas.length; i++) {
        yield { choices: [{ delta: deltas[i], finish_reason: i === deltas.length - 1 ? finish : null }] };
      }
    },
  };
}

const toolCall = (id: string, name: string, args: Record<string, unknown>) =>
  stream([{ tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }], 'tool_calls');
const text = (content: string) => stream([{ content }], 'stop');
const reasoningOnly = () => stream([{ reasoning_content: 'thinking about it '.repeat(40) }], 'length');

/** An executor whose provider answers with `replies` in order, recording each request's messages. */
function scripted(replies: unknown[], resultWords = 20) {
  const executor = new OpenAILLMExecutor('http://127.0.0.1:1/v1', 'test-key');
  executor.setRetryPolicy({ maxRetries: 0, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1, useJitter: false });
  (executor as any).streamStallTimeoutMs = 60_000;
  (executor as any).streamFirstChunkTimeoutMs = 60_000;
  executor.setAutoPerformTool(true);
  executor.addTool({
    name: 'fs_edit',
    parameters: [{ name: 'path', type: 'string', required: true }],
    executor: async (args) => JSON.stringify({ ok: true, path: args.path, note: 'changed line '.repeat(resultWords) }),
  });
  const requests: Message[][] = [];
  (executor as any).openai = {
    chat: {
      completions: {
        create: (params: { messages: Message[] }) => {
          requests.push(JSON.parse(JSON.stringify(params.messages)));
          return Promise.resolve(replies[requests.length - 1]);
        },
      },
    },
  };
  return { executor, requests };
}

/** The conversation part of a request: the executor sends its own system prompt first. */
const history = (messages: Message[]) => messages.filter((m) => m.role !== 'system');
const roles = (messages: Message[]) => history(messages).map((m) => m.role);

describe('OpenAI tool loop: context before a follow-up request', () => {
  beforeAll(() => {
    __setSharedTokenCalibrationStore(new TokenCalibrationStore({ storagePath: `${process.env.SYNDATIS_HISTORY_DIR}/../follow-up-calibration.json` }));
  });
  afterAll(() => __setSharedTokenCalibrationStore(null));

  it.each(['content', 'thinking', 'tool arguments'] as const)('recounts a same-length edit to %s', async (field) => {
    const executor = new OpenAILLMExecutor('http://127.0.0.1:1/v1', 'test-key');
    const before = 'a'.repeat(1000);
    const after = '1 '.repeat(500);
    const message: Message = field === 'tool arguments'
      ? { role: 'assistant', tool_calls: [{ id: 'c1', name: 'fs_edit', arguments: { text: before } }] }
      : { role: 'assistant', content: '', [field]: before };
    const original = await executor.estimateTokensForMessages([message]);
    if (field === 'tool arguments' && 'tool_calls' in message) {
      message.tool_calls![0].arguments = { text: after };
    } else {
      Object.assign(message, { [field]: after });
    }
    const updated = await executor.estimateTokensForMessages([message]);
    const fresh = await executor.estimateTokensForMessages([JSON.parse(JSON.stringify(message))]);
    expect(updated).toBe(fresh);
    expect(updated).not.toBe(original);
  });

  it('counts the system prompt and tool definitions in the context estimate', async () => {
    const executor = new OpenAILLMExecutor('http://127.0.0.1:1/v1', 'test-key');
    executor.setMaxContextSize(100_000);
    const bare = (await executor.checkContextLimit('hello')).estimatedTokens;
    executor.addTool({
      name: 'search',
      description: 'Search the files. '.repeat(200),
      parameters: [{ name: 'mode', type: 'string', required: false, enum: Array.from({ length: 50 }, (_, i) => `mode-${i}`) }],
      executor: async () => '',
    });
    const withTools = (await executor.checkContextLimit('hello')).estimatedTokens;
    executor.setSystemPrompt('Follow the project rules. '.repeat(100));
    const withSystem = (await executor.checkContextLimit('hello')).estimatedTokens;
    expect(withTools - bare).toBeGreaterThan(800);
    expect(withSystem - withTools).toBeGreaterThan(300);
  });

  it('compacts before the follow-up once the request would pass three quarters of the window', async () => {
    const { executor, requests } = scripted([toolCall('c1', 'fs_edit', { path: 'src/a.ts' }), text('done')], 300);
    executor.setMaxContextSize(12_000);
    const summarise = vi.fn(async () => 'Summary: the user asked two earlier questions.');
    executor.requestOneShot = summarise;
    executor.getMessages().push(
      { role: 'user', content: 'An earlier question.' },
      { role: 'assistant', content: 'older answer words '.repeat(1200) },
      { role: 'user', content: 'older follow-up words '.repeat(1200) },
      { role: 'assistant', content: 'older reply words '.repeat(1200) },
    );

    await expect(executor.executeStreaming('Fix the bug.', () => {})).resolves.toMatchObject({ content: 'done' });

    expect(summarise).toHaveBeenCalled();
    expect(JSON.stringify(requests[0])).toContain('older reply words');
    const followUp = history(requests[1]);
    expect(followUp[0].content).toBe('An earlier question.');
    expect(String(followUp[1].content)).toMatch(/^\[Compacted conversation history/);
    expect(JSON.stringify(followUp)).not.toContain('older reply words');
    expect(roles(followUp).slice(-3)).toEqual(['user', 'assistant', 'tool']);
    expect(followUp.at(-3)?.content).toBe('Fix the bug.');
    expect(repairToolExchanges(executor.getMessages())).toMatchObject({ filled: 0, dropped: 0 });
  });

  it('sends the follow-up unchanged while the request stays under the trigger', async () => {
    const { executor, requests } = scripted([toolCall('c1', 'fs_edit', { path: 'src/a.ts' }), text('done')]);
    executor.setMaxContextSize(1_000_000);
    const summarise = vi.fn(async () => 'unused');
    executor.requestOneShot = summarise;

    await executor.executeStreaming('Fix the bug.', () => {});

    expect(summarise).not.toHaveBeenCalled();
    expect(roles(requests[1])).toEqual(['user', 'assistant', 'tool']);
  });

  it('continues a streamed turn after a reasoning-only reply instead of sending the prompt again', async () => {
    const { executor, requests } = scripted([
      toolCall('c1', 'fs_edit', { path: 'src/a.ts' }),
      reasoningOnly(),
      text('done'),
    ]);

    await expect(executor.executeStreaming('Fix the bug.', () => {})).resolves.toMatchObject({ content: 'done' });

    expect(requests).toHaveLength(3);
    const retry = history(requests[2]);
    expect(roles(retry)).toEqual(['user', 'assistant', 'tool', 'user']);
    expect(retry.filter((m) => m.content === 'Fix the bug.')).toHaveLength(1);
    expect(String(retry[3].content)).toMatch(/^\[recovery\]/);
    expect(String(retry[3].content)).toContain('src/a.ts');
    expect((retry[2] as { tool_call_id?: string }).tool_call_id).toBe('c1');
    expect(JSON.stringify(retry)).not.toContain('thinking about it');
  });
});
