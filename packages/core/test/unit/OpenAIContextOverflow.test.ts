import { describe, it, expect, beforeEach, vi } from 'vitest';

import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';
import { parseContextOverflowSizes } from '../../src/lib/provider-errors.js';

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

// Verbatim llama.cpp-server wording from the native-chat failure: the
// ceiling is stated as "available context size", and the request size as
// "request (N tokens)" — neither of the old OpenAI-only regexes matched.
const LLAMA_CPP_OVERFLOW_MSG =
  '400 request (153692 tokens) exceeds the available context size (153600 tokens), try increasing it';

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

  it('streaming: learns the llama.cpp window from the error, compacts to half and retries', async () => {
    // The connection declared no contextWindow: the only way this request
    // can recover is by parsing the ceiling out of the provider's error.
    expect(executor.getMaxContextSize()).toBeNull();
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
            if (attempt === 1) return Promise.reject(new Error(LLAMA_CPP_OVERFLOW_MSG));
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
    // Half of the 153600-token window the provider stated.
    expect(condense).toHaveBeenCalledWith('', { targetTokenLimit: 76800 });
    expect((executor as any).overflowCompactionTarget(new Error(LLAMA_CPP_OVERFLOW_MSG))).toBe(76800);
    expect(executor.getMaxContextSize()).toBe(153600);
    // The retry was rebuilt from the compacted history, not resent verbatim.
    const retried = JSON.stringify(payloads[1]);
    expect(retried).toContain('[compacted summary]');
    expect(retried).not.toContain('x'.repeat(500));
  });

  it('does not learn a window from errors that merely contain a number', async () => {
    // The two numbers in llama.cpp's message must not be confused: the
    // ceiling is the smaller one, the refused request the larger one.
    expect(parseContextOverflowSizes(LLAMA_CPP_OVERFLOW_MSG)).toEqual({
      ceiling: 153600,
      requested: 153692,
    });

    for (const message of [
      '400 Bad Request: invalid parameter max_tokens at position 153692 (expected integer)',
      '429 rate limit exceeded: 153692 requests per minute, retry after 60 seconds',
      'prompt_execution_error: failed to parse tool arguments at character position 153692',
    ]) {
      const error = new Error(message);
      await expect((executor as any).looksLikeContextOverflow(error)).resolves.toBe(false);
      expect((executor as any).overflowCompactionTarget(error)).toBe(0);
    }
    expect(executor.getMaxContextSize()).toBeNull();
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
