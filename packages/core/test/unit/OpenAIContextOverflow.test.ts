import { describe, it, expect, beforeEach, vi } from 'vitest';

import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';

/**
 * Reactive context-overflow compaction (OpenAILLMExecutor).
 *
 * A provider that rejects the payload with "maximum context length is N
 * tokens" (OpenAI wording; llama.cpp and proxies send the same shape) must
 * trigger an automatic history compaction and a resubmission with the
 * rebuilt, smaller payload — not surface the 400 to the user. Regression
 * for the resumed-chat case: restoring full tool history on resume made
 * long sessions overflow on their first post-resume message.
 */

const OVERFLOW_MSG =
  "400 This model's maximum context length is 262144 tokens. However, you requested " +
  '338826 tokens (338826 in the messages, 0 in the completion). ' +
  'Please reduce the length of the messages or completion.';

function makeCompletingStream(chunks: string[]) {
  let i = 0;
  return {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<unknown>> {
          if (i < chunks.length) {
            const delta = chunks[i++];
            return Promise.resolve({
              done: false,
              value: { choices: [{ delta: { content: delta }, finish_reason: i === chunks.length ? 'stop' : null }] },
            });
          }
          return Promise.resolve({ done: true, value: undefined });
        },
      };
    },
  };
}

describe('OpenAILLMExecutor context-overflow auto-compaction', () => {
  let executor: OpenAILLMExecutor;

  beforeEach(() => {
    executor = new OpenAILLMExecutor('http://127.0.0.1:1/v1', 'test-key');
    executor.setRetryPolicy({ maxRetries: 0, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1, useJitter: false });
    (executor as any).streamStallTimeoutMs = 60_000;
    (executor as any).streamFirstChunkTimeoutMs = 60_000;
    (executor as any).messages = [
      { role: 'user', content: 'x'.repeat(500) },
      { role: 'assistant', content: 'y'.repeat(500) },
      { role: 'user', content: 'the question' },
    ];
  });

  it('streaming: compacts on overflow (target = half the stated limit) and retries', async () => {
    const condense = vi.fn(async () => {
      (executor as any).messages = [
        { role: 'user', content: '[compacted summary]' },
        { role: 'user', content: 'the question' },
      ];
      return { condensingApplied: true };
    });
    (executor as any).condenseContextIfNeeded = condense;

    let attempt = 0;
    const payloads: any[] = [];
    (executor as any).openai = {
      chat: {
        completions: {
          create: (params: any) => {
            attempt++;
            payloads.push(params.messages);
            if (attempt === 1) return Promise.reject(new Error(OVERFLOW_MSG));
            return Promise.resolve(makeCompletingStream(['recovered']));
          },
        },
      },
    };

    const response = await (executor as any).doExecPromptStreaming(
      [{ role: 'user', content: 'oversized payload' }],
      () => {},
    );

    expect(response.content).toBe('recovered');
    expect(attempt).toBe(2);
    // Target = half the limit the provider stated (262144 / 2).
    expect(condense).toHaveBeenCalledWith('', { targetTokenLimit: 131072 });
    // The retry was rebuilt from the compacted history, not resent verbatim.
    const retried = JSON.stringify(payloads[1]);
    expect(retried).toContain('[compacted summary]');
    expect(retried).not.toContain('x'.repeat(500));
  });

  it('streaming: surfaces the original error when compaction cannot shrink anything', async () => {
    (executor as any).condenseContextIfNeeded = vi.fn(async () => ({ condensingApplied: false }));
    (executor as any).openai = {
      chat: {
        completions: {
          create: () => Promise.reject(new Error(OVERFLOW_MSG)),
        },
      },
    };

    await expect(
      (executor as any).doExecPromptStreaming([], () => {}),
    ).rejects.toThrow(/maximum context length/);
  });

  it('streaming: gives up after two compaction passes that still overflow', async () => {
    const condense = vi.fn(async () => ({ condensingApplied: true }));
    (executor as any).condenseContextIfNeeded = condense;
    let attempt = 0;
    (executor as any).openai = {
      chat: {
        completions: {
          create: () => {
            attempt++;
            return Promise.reject(new Error(OVERFLOW_MSG));
          },
        },
      },
    };

    await expect(
      (executor as any).doExecPromptStreaming([], () => {}),
    ).rejects.toThrow(/maximum context length/);
    expect(condense).toHaveBeenCalledTimes(2);
    expect(attempt).toBe(3); // original + 2 compacted retries
  });

  it('non-streaming: compacts on overflow and retries', async () => {
    const condense = vi.fn(async () => {
      (executor as any).messages = [{ role: 'user', content: '[compacted summary]' }];
      return { condensingApplied: true };
    });
    (executor as any).condenseContextIfNeeded = condense;

    let attempt = 0;
    (executor as any).openai = {
      chat: {
        completions: {
          create: () => {
            attempt++;
            if (attempt === 1) return Promise.reject(new Error(OVERFLOW_MSG));
            return Promise.resolve({
              choices: [{ message: { content: 'recovered' }, finish_reason: 'stop' }],
            });
          },
        },
      },
    };

    const response = await (executor as any).doExecPrompt([{ role: 'user', content: 'big' }]);
    expect(response.content).toBe('recovered');
    expect(condense).toHaveBeenCalledTimes(1);
  });

  it('a non-overflow 400 is not treated as compactable', async () => {
    const condense = vi.fn();
    (executor as any).condenseContextIfNeeded = condense;
    (executor as any).openai = {
      chat: {
        completions: {
          create: () => Promise.reject(new Error('400 invalid request: unknown field "foo"')),
        },
      },
    };

    await expect((executor as any).doExecPromptStreaming([], () => {})).rejects.toThrow(/unknown field/);
    expect(condense).not.toHaveBeenCalled();
  });
});
