import { describe, it, expect, beforeEach } from 'vitest';

import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';

/**
 * Streaming stall watchdog (OpenAILLMExecutor.doExecPromptStreaming).
 *
 * Regression tests for the two observed silent workflow hangs (StepFun
 * remote stall; Lemonade StreamingProxy wedge): an SSE stream that goes
 * quiet mid-body blocked `for await` forever because nothing in the HTTP
 * stack times out an in-flight streamed response. The watchdog must abort
 * a quiet stream, surface a loud [STREAM_STALL] error (after retries),
 * retry cleanly, and still let a user interrupt through unchanged.
 */

/** A fake SDK stream: yields `chunks`, then hangs until the signal aborts. */
function makeHangingStream(chunks: string[], signal: AbortSignal) {
  let i = 0;
  return {
    [Symbol.asyncIterator]() {
      return {
        next(): Promise<IteratorResult<unknown>> {
          if (i < chunks.length) {
            const delta = chunks[i++];
            return Promise.resolve({
              done: false,
              value: { choices: [{ delta: { content: delta }, finish_reason: null }] },
            });
          }
          // Hang forever — but reject on abort, like the real SDK does.
          return new Promise((_resolve, reject) => {
            const onAbort = () => {
              const err = new Error('Request was aborted.');
              err.name = 'AbortError';
              reject(err);
            };
            if (signal.aborted) onAbort();
            else signal.addEventListener('abort', onAbort, { once: true });
          });
        },
      };
    },
  };
}

/** A fake SDK stream that completes normally after yielding `chunks`. */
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

describe('OpenAILLMExecutor streaming stall watchdog', () => {
  let executor: OpenAILLMExecutor;

  beforeEach(() => {
    executor = new OpenAILLMExecutor('http://127.0.0.1:1/v1', 'test-key');
    // Shrink the watchdog windows + disable retries by default so tests
    // run in milliseconds. Instance fields, so per-test overrides work.
    (executor as any).streamStallTimeoutMs = 150;
    (executor as any).streamFirstChunkTimeoutMs = 300;
    (executor as any).MAX_RETRIES = 0;
  });

  it('aborts a stream that goes quiet mid-body and raises [STREAM_STALL]', async () => {
    (executor as any).openai = {
      chat: {
        completions: {
          create: (_params: unknown, opts: { signal: AbortSignal }) =>
            Promise.resolve(makeHangingStream(['hello ', 'world'], opts.signal)),
        },
      },
    };

    await expect(
      (executor as any).doExecPromptStreaming([], () => {}),
    ).rejects.toThrow(/\[STREAM_STALL\]/);
  });

  it('aborts when the FIRST chunk never arrives (first-chunk window)', async () => {
    (executor as any).openai = {
      chat: {
        completions: {
          create: (_params: unknown, opts: { signal: AbortSignal }) =>
            Promise.resolve(makeHangingStream([], opts.signal)),
        },
      },
    };

    await expect(
      (executor as any).doExecPromptStreaming([], () => {}),
    ).rejects.toThrow(/\[STREAM_STALL\]/);
  });

  it('retries a stalled attempt and succeeds on the next one', async () => {
    (executor as any).MAX_RETRIES = 1;
    (executor as any).INITIAL_RETRY_DELAY = 1;

    let attempt = 0;
    (executor as any).openai = {
      chat: {
        completions: {
          create: (_params: unknown, opts: { signal: AbortSignal }) => {
            attempt++;
            return Promise.resolve(
              attempt === 1
                ? makeHangingStream(['partial'], opts.signal)
                : makeCompletingStream(['all ', 'good']),
            );
          },
        },
      },
    };

    const response = await (executor as any).doExecPromptStreaming([], () => {});
    expect(attempt).toBe(2);
    expect(response.content).toBe('all good');
  });

  it('a user interrupt mid-stream still propagates as an abort, not a stall', async () => {
    // Generous windows: the abort must come from the interrupt, not the watchdog.
    (executor as any).streamStallTimeoutMs = 60_000;
    (executor as any).streamFirstChunkTimeoutMs = 60_000;

    (executor as any).openai = {
      chat: {
        completions: {
          create: (_params: unknown, opts: { signal: AbortSignal }) =>
            Promise.resolve(makeHangingStream(['before interrupt'], opts.signal)),
        },
      },
    };

    const pending = (executor as any).doExecPromptStreaming([], () => {});
    // Trip the executor's own abort signal (what requestInterrupt does).
    setTimeout(() => (executor as any).abortController?.abort(), 50);

    await expect(pending).rejects.toThrow(/abort/i);
    await expect(pending).rejects.not.toThrow(/\[STREAM_STALL\]/);
  });

  it('a completed stream is unaffected by the watchdog', async () => {
    (executor as any).openai = {
      chat: {
        completions: {
          create: () => Promise.resolve(makeCompletingStream(['fast ', 'reply'])),
        },
      },
    };

    const response = await (executor as any).doExecPromptStreaming([], () => {});
    expect(response.content).toBe('fast reply');
  });
});
