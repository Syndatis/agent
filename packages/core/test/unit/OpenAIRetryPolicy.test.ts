import { APIError } from 'openai';
import { describe, expect, test, vi } from 'vitest';

import BaseLLMExecutor from '../../src/classes/BaseLLMExecutor.js';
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

  // What the OpenCode gateway sent mid-stream on 2026-11-05, raised the way the
  // SDK raises an SSE error event: no status, the payload's message.
  const GATEWAY_MESSAGE =
    'Streaming response failed: [server_error] tool call stream state is inconsistent: tool output parsing failed';
  const inStream = (error: Record<string, unknown>) => new APIError(undefined, error, undefined, undefined);

  test('a server error reported inside the stream is transient; a request error is not', () => {
    const executor = new OpenAILLMExecutor('https://example.invalid/v1', 'test');
    const retryable = (error: unknown) => (executor as any).isRetryableError(error);
    const transient = (error: unknown) => (BaseLLMExecutor as any).isTransientProviderError(error);

    for (const check of [retryable, transient]) {
      expect(check(inStream({ message: GATEWAY_MESSAGE }))).toBe(true);
      expect(check(inStream({ message: 'The model is overloaded.', type: 'server_error' }))).toBe(true);
      expect(check(inStream({ message: 'Something broke.', code: 'server_error' }))).toBe(true);
      expect(check(inStream({ message: '[invalid_request_error] tools[0].name is too long' }))).toBe(false);
      expect(check(inStream({ message: 'internal_server_errors_are_not_this', type: 'invalid_request_error' }))).toBe(false);
      expect(check({ status: 400, message: '[server_error] is not a valid tool name' })).toBe(false);
      expect(check(inStream({ message: 'server_error is not a valid tool name', type: 'invalid_request_error' }))).toBe(false);
    }
  });

  test('a stream that fails with an in-band server error is retried from scratch', async () => {
    const executor = new OpenAILLMExecutor('https://example.invalid/v1', 'test');
    executor.setRetryPolicy({ maxRetries: 1, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1, useJitter: false });
    const failing = {
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'half an ans' }, finish_reason: null }] };
        throw inStream({ message: GATEWAY_MESSAGE });
      },
    };
    const completing = {
      async *[Symbol.asyncIterator]() {
        yield { choices: [{ delta: { content: 'the whole answer' }, finish_reason: 'stop' }] };
      },
    };
    const create = vi.fn().mockResolvedValueOnce(failing).mockResolvedValueOnce(completing);
    (executor as any).openai = { chat: { completions: { create } } };
    const events: Array<{ type: string; data: unknown }> = [];
    executor.setInstrumentation({ emit: (event) => events.push(event) });

    const response = await (executor as any).doExecPromptStreaming([{ role: 'user', content: 'go' }], () => {});

    // The failed attempt's partial text is not carried into the retry.
    expect(response.content).toBe('the whole answer');
    expect(create).toHaveBeenCalledTimes(2);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'prompt_execution_error', data: expect.stringContaining('[server_error]') }),
    ]));
  });

  test('persistent in-stream errors exhaust the retry policy but leave the executor reusable', async () => {
    const executor = new OpenAILLMExecutor('https://example.invalid/v1', 'test');
    executor.setRetryPolicy({ maxRetries: 1, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1, useJitter: false });
    const error = inStream({ message: GATEWAY_MESSAGE });
    const failing = { async *[Symbol.asyncIterator]() { throw error; } };
    const completing = { async *[Symbol.asyncIterator]() {
      yield { choices: [{ delta: { content: 'recovered' }, finish_reason: 'stop' }] };
    } };
    const create = vi.fn().mockResolvedValueOnce(failing).mockResolvedValueOnce(failing).mockResolvedValueOnce(completing);
    (executor as any).openai = { chat: { completions: { create } } };
    const events: Array<{ type: string }> = [];
    executor.setInstrumentation({ emit: (event) => events.push(event) });
    await expect((executor as any).doExecPromptStreaming([], () => {})).rejects.toBe(error);
    expect(create).toHaveBeenCalledTimes(2);
    expect(events.filter((e) => e.type === 'prompt_execution_error')).toHaveLength(1);
    expect((await (executor as any).doExecPromptStreaming([], () => {})).content).toBe('recovered');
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
