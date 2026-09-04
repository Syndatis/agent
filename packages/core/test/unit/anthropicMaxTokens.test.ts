import { describe, expect, it } from 'vitest';

import AnthropicLLMExecutor from '../../src/classes/AnthropicLLMExecutor.js';

/**
 * The Anthropic executor used to default `max_tokens` to the SDK-era
 * 4096. That ceiling truncates any large streamed tool-call argument
 * (e.g. a big fs_write `content`) mid-string → unterminated JSON → the
 * call can never complete and the agent loops on it forever. The default
 * is now 64000 (parity with Mistral/OpenAI), overridable per-connection
 * via `max_completion_tokens`. These pin both the default and the
 * override on the request actually sent to the SDK.
 */
function executorCapturing(): { exec: AnthropicLLMExecutor; getLastConfig: () => Record<string, unknown> } {
  const exec = new AnthropicLLMExecutor('test-key');
  let lastConfig: Record<string, unknown> = {};
  const fakeClient = {
    messages: {
      create: async (config: Record<string, unknown>) => {
        lastConfig = config;
        if (config.stream) {
          async function* gen() {
            yield {
              type: 'content_block_delta',
              index: 0,
              delta: { type: 'text_delta', text: 'ok' },
            };
            yield { type: 'message_delta', delta: { stop_reason: 'end_turn' } };
          }
          return gen();
        }
        return { content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } };
      },
    },
  };
  (exec as unknown as { anthropicClient: unknown }).anthropicClient = fakeClient;
  return { exec, getLastConfig: () => lastConfig };
}

describe('AnthropicLLMExecutor — max_tokens default & override', () => {
  it('defaults max_tokens to 64000 on the streaming request', async () => {
    const { exec, getLastConfig } = executorCapturing();
    await exec.executeStreaming('hi', () => {});
    expect(getLastConfig().max_tokens).toBe(64000);
  });

  it('defaults max_tokens to 64000 on the non-streaming request', async () => {
    const { exec, getLastConfig } = executorCapturing();
    await exec.execute('hi');
    expect(getLastConfig().max_tokens).toBe(64000);
  });

  it('honours an explicit max_completion_tokens override', async () => {
    const { exec, getLastConfig } = executorCapturing();
    exec.setParams({ max_completion_tokens: 12345 });
    await exec.executeStreaming('hi', () => {});
    expect(getLastConfig().max_tokens).toBe(12345);
  });
});
