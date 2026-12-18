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

  it('honours a connection stallTimeout over the timeout-derived window', async () => {
    for (const provider of ['anthropic', 'gemini', 'mistral', 'openai'] as const) {
      const exec = await ConnectionService.createExecutor(
        conn({ provider, model: 'm', timeout: 12_000, stallTimeout: 300_000 }),
      );
      // Hosted endpoints: 2× the stall window for the first token (floored at 2 minutes).
      expect((exec as unknown as BaseLLMExecutor).getStreamStallWindows(), provider).toEqual({
        stallMs: 300_000,
        firstChunkMs: 600_000,
      });
    }
  });

  it('scales the first-token allowance ×5 from a local connection stallTimeout', async () => {
    const exec = await ConnectionService.createExecutor(
      conn({ provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234/v1', model: 'm', stallTimeout: 300_000 }),
    );
    expect((exec as unknown as BaseLLMExecutor).getStreamStallWindows()).toEqual({
      stallMs: 300_000,
      firstChunkMs: 1_500_000,
    });
  });

  it('rejects a non-positive stallTimeout', async () => {
    expect((await ConnectionService.validateConnection(conn({ stallTimeout: 600_000 }))).isValid).toBe(true);
    for (const bad of [0, -1, Number.NaN]) {
      const result = await ConnectionService.validateConnection(conn({ stallTimeout: bad }));
      expect(result.isValid, String(bad)).toBe(false);
      expect(result.errors, String(bad)).toContain('Stall timeout must be a positive number');
    }
  });
});
