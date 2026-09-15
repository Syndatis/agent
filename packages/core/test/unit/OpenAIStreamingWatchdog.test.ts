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

/**
 * A fake SDK stream: yields `chunks`, then hangs until the signal aborts.
 *
 * On abort it does what the real SDK does mid-body: `Stream`'s iterator
 * catches the AbortError ("if the user calls `stream.controller.abort()`, we
 * should exit without throwing") and simply reports `done`. An earlier
 * version of this fake rejected instead, which is exactly the wrong model
 * that let a stalled gateway be reported as an empty completion, three times
 * at ten minutes each. `onAbort: 'reject'` keeps the pre-headers case, where
 * the abort surfaces from `create` itself.
 */
function makeHangingStream(
  chunks: string[],
  signal: AbortSignal,
  onAbort: 'end' | 'reject' = 'end',
) {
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
          return new Promise((resolve, reject) => {
            const settle = () => {
              if (onAbort === 'reject') {
                const err = new Error('Request was aborted.');
                err.name = 'AbortError';
                reject(err);
              } else {
                resolve({ done: true, value: undefined });
              }
            };
            if (signal.aborted) settle();
            else signal.addEventListener('abort', settle, { once: true });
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

  it.each(['end', 'reject'] as const)(
    'a user interrupt mid-stream still propagates as an abort, not a stall (SDK: %s)',
    async (onAbort) => {
      // Generous windows: the abort must come from the interrupt, not the watchdog.
      (executor as any).streamStallTimeoutMs = 60_000;
      (executor as any).streamFirstChunkTimeoutMs = 60_000;

      (executor as any).openai = {
        chat: {
          completions: {
            create: (_params: unknown, opts: { signal: AbortSignal }) =>
              Promise.resolve(makeHangingStream(['before interrupt'], opts.signal, onAbort)),
          },
        },
      };

      const pending = (executor as any).doExecPromptStreaming([], () => {});
      // Trip the executor's own abort signal (what requestInterrupt does).
      setTimeout(() => (executor as any).abortController?.abort(), 50);

      // Observed live before the fix: with the SDK ending the iterator, an
      // interrupt fell out of the loop as a completed turn — a blank
      // assistant message and status idle instead of the stop the user asked for.
      await expect(pending).rejects.toThrow(/abort/i);
      await expect(pending).rejects.not.toThrow(/\[STREAM_STALL\]/);
    },
  );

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

  it('a gateway that only sends keep-alives is a stall, not an empty completion', async () => {
    // The live case: deepseek-flash behind the opencode gateway answered
    // "Say OK." with SSE keep-alive comments and never a data event. The SDK
    // yields nothing for comments, the first-chunk watchdog fires, the SDK
    // swallows the abort and ends the iterator — and the executor reported a
    // completed, empty turn. It must be the loud, retryable stall instead.
    (executor as any).MAX_RETRIES = 1;
    (executor as any).INITIAL_RETRY_DELAY = 1;
    const errors: string[] = [];
    executor.setInstrumentation({
      emit: (e: any) => { if (e.type === 'prompt_execution_error') errors.push(String(e.data)); },
    } as any);
    (executor as any).openai = {
      chat: {
        completions: {
          create: (_params: unknown, opts: { signal: AbortSignal }) =>
            Promise.resolve(makeHangingStream([], opts.signal, 'end')),
        },
      },
    };

    await expect(
      (executor as any).doExecPromptStreaming([], () => {}),
    ).rejects.toThrow(/\[STREAM_STALL\] No data received from provider for 0s/);
    // The retry was announced where the user can see it.
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/STREAM_STALL.*retrying/);
  });

  it('a stream that goes quiet after some chunks is a stall even when the SDK ends it quietly', async () => {
    const seen: string[] = [];
    (executor as any).openai = {
      chat: {
        completions: {
          create: (_params: unknown, opts: { signal: AbortSignal }) =>
            Promise.resolve(makeHangingStream(['half an ', 'answer'], opts.signal, 'end')),
        },
      },
    };

    await expect(
      (executor as any).doExecPromptStreaming([], (c: any) => { if (c.delta) seen.push(c.delta); }),
    ).rejects.toThrow(/\[STREAM_STALL\].*14 chars received before the stall/);
    expect(seen.join('')).toBe('half an answer');
  });
});

describe('OpenAILLMExecutor first-chunk allowance', () => {
  const local = OpenAILLMExecutor.LOCAL_FIRST_CHUNK_FLOOR_MS;
  const remote = OpenAILLMExecutor.REMOTE_FIRST_CHUNK_FLOOR_MS;

  it('gives a local model ten minutes of prefill before the first token', () => {
    for (const url of ['http://localhost:1234/v1', 'http://127.0.0.1:8080/v1', 'http://192.0.2.10:8080/v1', 'http://strixhalo:2345/v1']) {
      const executor = new OpenAILLMExecutor(url, 'k');
      expect(executor.getStreamStallWindows().firstChunkMs, url).toBe(local);
      executor.setStreamStallTimeout(12_000);
      expect(executor.getStreamStallWindows(), url).toEqual({ stallMs: 60_000, firstChunkMs: local });
    }
  });

  it('gives a hosted gateway two minutes: one that sent nothing for that long is down, not prefilling', () => {
    for (const url of ['https://opencode.ai/zen/go/v1', 'https://api.openai.com/v1', 'https://openrouter.ai/api/v1']) {
      const executor = new OpenAILLMExecutor(url, 'k');
      // Default stall window is 120s → 2× = 240s.
      expect(executor.getStreamStallWindows().firstChunkMs, url).toBe(240_000);
      executor.setStreamStallTimeout(12_000);
      expect(executor.getStreamStallWindows(), url).toEqual({ stallMs: 60_000, firstChunkMs: remote });
    }
  });

  it('still scales with a long configured timeout for a hosted endpoint', () => {
    const executor = new OpenAILLMExecutor('https://api.example.com/v1', 'k');
    executor.setStreamStallTimeout(300_000);
    expect(executor.getStreamStallWindows()).toEqual({ stallMs: 300_000, firstChunkMs: 600_000 });
  });

  it('an unset or unparseable base URL keeps the generous local allowance', () => {
    expect(new OpenAILLMExecutor(undefined, 'k').getStreamStallWindows().firstChunkMs).toBe(240_000); // api.openai.com default
    expect(new OpenAILLMExecutor('not a url', 'k').getStreamStallWindows().firstChunkMs).toBe(local);
  });
});
