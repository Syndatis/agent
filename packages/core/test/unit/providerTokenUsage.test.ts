import { describe, expect, it, vi } from 'vitest';

import AnthropicLLMExecutor from '../../src/classes/AnthropicLLMExecutor.js';
import MistralLLMExecutor from '../../src/classes/MistralLLMExecutor.js';
import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';

describe('provider token usage', () => {
  it('extracts OpenAI usage fields', () => {
    const executor = new OpenAILLMExecutor('https://example.invalid/v1', 'test-key');
    const usage = executor.extractTokenUsage({
      usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
    });

    expect(usage).toMatchObject({ inputTokens: 11, outputTokens: 7, totalTokens: 18 });
  });

  it.each([
    [{ promptTokens: 12, completionTokens: 8, totalTokens: 20 }],
    [{ prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 }],
  ])('extracts Mistral camel-case and snake-case usage fields', async (usage) => {
    const client = {
      chat: {
        complete: vi.fn().mockResolvedValue({
          choices: [{ message: { content: 'Hello from Mistral' } }],
          usage,
        }),
      },
    };
    const executor = new MistralLLMExecutor('test-key', client as any);
    executor.setTokenTrackingEnabled(true);

    const response = await executor.execute('hello');

    expect(response.content).toBe('Hello from Mistral');
    expect(executor.getCurrentTokenUsage()).toMatchObject({
      inputTokens: 12,
      outputTokens: 8,
      totalTokens: 20,
    });
    expect(client.chat.complete).toHaveBeenCalledOnce();
  });

  it('preserves Anthropic usage emitted by a streaming response', async () => {
    const stream = {
      async *[Symbol.asyncIterator]() {
        yield {
          type: 'message_start',
          message: { usage: { input_tokens: 13, output_tokens: 0 } },
        };
        yield {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'Hello from Anthropic' },
        };
        yield {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 4 },
        };
      },
    };
    const client = { messages: { create: vi.fn().mockResolvedValue(stream) } };
    const executor = new AnthropicLLMExecutor('test-key');
    (executor as any).anthropicClient = client;
    executor.setTokenTrackingEnabled(true);

    const response = await executor.execute('hello');

    expect(response.content).toBe('Hello from Anthropic');
    expect(executor.getCurrentTokenUsage()).toMatchObject({
      inputTokens: 13,
      outputTokens: 4,
      totalTokens: 17,
    });
    expect(client.messages.create).toHaveBeenCalledOnce();
  });
});
