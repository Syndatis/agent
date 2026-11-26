import { describe, expect, it } from 'vitest';

import type BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
import { ConnectionService } from '../../src/services/ConnectionService.js';
import type { ConnectionConfig } from '../../src/types/connection.js';

/**
 * ConnectionService.createExecutor (the chat-session path) used to call
 * `setParams({ max_completion_tokens: 4096 })` unconditionally — silently
 * capping EVERY provider's output and overriding each executor's own,
 * higher default. It now only sets it when the connection declares
 * `maxCompletionTokens`, otherwise the executor's provider default
 * governs. These pin both behaviours.
 */
function conn(over: Partial<ConnectionConfig>): ConnectionConfig {
  return { id: 'c', name: 'c', provider: 'anthropic', apiKey: 'test-key', ...over } as ConnectionConfig;
}

describe('ConnectionService — max_completion_tokens plumbing', () => {
  it('does NOT force a 4096 output cap when the connection omits maxCompletionTokens', async () => {
    const exec = await ConnectionService.createExecutor(conn({}));
    expect(exec.getParams()?.max_completion_tokens).toBeUndefined();
  });

  it('applies the connection maxCompletionTokens when set', async () => {
    const exec = await ConnectionService.createExecutor(conn({ maxCompletionTokens: 16000 }));
    expect(exec.getParams()?.max_completion_tokens).toBe(16000);
  });
});

describe('ConnectionService — stream stall timeout', () => {
  it('bounds the gap between streamed chunks on every provider, not only OpenAI-family ones', async () => {
    for (const provider of ['anthropic', 'gemini', 'mistral', 'openai'] as const) {
      const exec = await ConnectionService.createExecutor(conn({ provider, model: 'm', timeout: 300_000 }));
      expect((exec as unknown as BaseLLMExecutor).getStreamStallWindows().stallMs, provider).toBe(300_000);
    }
  });
});
