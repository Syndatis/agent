import { describe, expect, test, vi } from 'vitest';

import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';
import { ConnectionService } from '../../src/services/ConnectionService.js';

describe('OpenAI-compatible retry policy', () => {
  test('recognises SDK timeout and status errors as transient', () => {
    const executor = new OpenAILLMExecutor('https://example.invalid/v1', 'test');
    const retryable = (error: unknown) => (executor as any).isRetryableError(error);

    expect(retryable({ name: 'APIConnectionTimeoutError', message: 'Request timed out.' })).toBe(true);
    expect(retryable({ message: 'Request timed out.' })).toBe(true);
    expect(retryable({ status: 503, message: 'Service unavailable' })).toBe(true);
    expect(retryable({ status: 400, message: 'Bad request' })).toBe(false);
  });

  test('uses the configured backoff, cap and retry count', () => {
    const executor = new OpenAILLMExecutor('https://example.invalid/v1', 'test');
    executor.setRetryPolicy({
      maxRetries: 4,
      initialDelay: 100,
      maxDelay: 250,
      backoffMultiplier: 3,
      useJitter: false,
    });

    expect((executor as any).MAX_RETRIES).toBe(4);
    expect((executor as any).retryDelay(1)).toBe(100);
    expect((executor as any).retryDelay(2)).toBe(250);
    expect((executor as any).retryDelay(3)).toBe(250);
  });

  test('retries the SDK Request timed out error and reports the retry', async () => {
    const executor = new OpenAILLMExecutor('https://example.invalid/v1', 'test');
    executor.setRetryPolicy({
      maxRetries: 1,
      initialDelay: 0,
      maxDelay: 0,
      backoffMultiplier: 1,
      useJitter: false,
    });
    const create = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('Request timed out.'), {
        name: 'APIConnectionTimeoutError',
      }))
      .mockResolvedValueOnce({
        choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }],
      });
    (executor as any).openai = { chat: { completions: { create } } };
    const events: Array<{ type: string; data: unknown }> = [];
    executor.setInstrumentation({ emit: (event) => events.push(event) });

    const response = await (executor as any).doExecPrompt([{ role: 'user', content: 'go' }]);

    expect(response.content).toBe('recovered');
    expect(create).toHaveBeenCalledTimes(2);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'prompt_execution_error',
        data: expect.stringContaining('retrying'),
      }),
    ]));
  });

  test('ConnectionService wires retryPolicy and disables opaque SDK retries', async () => {
    const executor = await ConnectionService.createExecutor({
      id: 'retry-test',
      name: 'Retry test',
      provider: 'openai-compatible',
      baseUrl: 'https://example.invalid/v1',
      apiKey: 'test',
      model: 'test-model',
      retryPolicy: {
        maxRetries: 2,
        initialDelay: 123,
        maxDelay: 456,
        backoffMultiplier: 2,
        useJitter: false,
      },
    }) as OpenAILLMExecutor;

    expect((executor as any).MAX_RETRIES).toBe(2);
    expect((executor as any).INITIAL_RETRY_DELAY).toBe(123);
    expect((executor as any).MAX_RETRY_DELAY).toBe(456);
    expect((executor as any).openai.maxRetries).toBe(0);
  });
});
