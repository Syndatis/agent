import { describe, it, expect, beforeEach } from 'vitest';

import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';

/**
 * Streaming stall watchdog (OpenAILLMExecutor.doExecPromptStreaming).
 *
 * Regression tests for silent workflow hangs (a remote stall, a proxy that
 * stops forwarding): an SSE stream that goes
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
    // A hosted URL: a local one's first-chunk window also grows with the
    // prompt (tested below), and these tests need exactly the window set here.
    executor = new OpenAILLMExecutor('https://gateway.invalid/v1', 'test-key');
    // Shrink the watchdog windows + disable retries by default so tests
    // run in milliseconds. Instance fields, so per-test overrides work.
    (executor as any).streamStallTimeoutMs = 150;
    (executor as any).streamFirstChunkTimeoutMs = 300;
    executor.setRetryPolicy({ maxRetries: 0, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1, useJitter: false });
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
    executor.setRetryPolicy({ maxRetries: 1, initialDelay: 1, maxDelay: 1, backoffMultiplier: 1, useJitter: false });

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

      // With the SDK ending the iterator, an interrupt must not read as a
      // completed (blank) turn.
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
    executor.setRetryPolicy({ maxRetries: 1, initialDelay: 1, maxDelay: 1, backoffMultiplier: 1, useJitter: false });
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
    for (const url of ['http://localhost:1234/v1', 'http://127.0.0.1:8080/v1', 'http://192.168.0.10:8080/v1', 'http://gpu-box:2345/v1']) {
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

  it('a connection stallTimeout overrides the timeout-derived window', () => {
    const hosted = new OpenAILLMExecutor('https://api.example.com/v1', 'k');
    hosted.setStreamStallTimeout(12_000, 300_000);
    expect(hosted.getStreamStallWindows()).toEqual({ stallMs: 300_000, firstChunkMs: 600_000 });

    const local = new OpenAILLMExecutor('http://127.0.0.1:8080/v1', 'k');
    local.setStreamStallTimeout(12_000, 300_000);
    expect(local.getStreamStallWindows()).toEqual({ stallMs: 300_000, firstChunkMs: 1_500_000 });
  });

  it('takes an explicit stallTimeout as given (no 60 s floor) and ignores an invalid one', () => {
    const executor = new OpenAILLMExecutor('https://api.example.com/v1', 'k');
    executor.setStreamStallTimeout(12_000, 20_000);
    expect(executor.getStreamStallWindows()).toEqual({ stallMs: 20_000, firstChunkMs: 120_000 });

    executor.setStreamStallTimeout(30_000, 0);
    expect(executor.getStreamStallWindows()).toEqual({ stallMs: 60_000, firstChunkMs: 120_000 });

    executor.setStreamStallTimeout(30_000, Number.NaN);
    expect(executor.getStreamStallWindows()).toEqual({ stallMs: 60_000, firstChunkMs: 120_000 });
  });

  it('an unset or unparseable base URL keeps the generous local allowance', () => {
    expect(new OpenAILLMExecutor(undefined, 'k').getStreamStallWindows().firstChunkMs).toBe(240_000); // api.openai.com default
    expect(new OpenAILLMExecutor('not a url', 'k').getStreamStallWindows().firstChunkMs).toBe(local);
  });
});

describe('OpenAILLMExecutor local first-chunk allowance grows with the prompt', () => {
  const floor = OpenAILLMExecutor.LOCAL_FIRST_CHUNK_FLOOR_MS;
  const coldStart = OpenAILLMExecutor.LOCAL_COLD_START_MS;
  const longText = 'word '.repeat(80_000);

  function localExecutor(url = 'http://127.0.0.1:8080/v1', ratio = 1): OpenAILLMExecutor {
    const executor = new OpenAILLMExecutor(url, 'k');
    executor.setRetryPolicy({ maxRetries: 1, initialDelay: 1, maxDelay: 1, backoffMultiplier: 1, useJitter: false });
    // The shared store reads the user's calibration file; a fixed ratio keeps the window exact.
    (executor as any).calibrationStore = { getRatio: () => ratio, recordSample: () => null, load: async () => {} };
    return executor;
  }

  /** Answers each request as told ('hang': no first chunk) and records the first-chunk window it was sent under. */
  function serve(executor: OpenAILLMExecutor, plan: Array<'complete' | 'hang'>): number[] {
    const windows: number[] = [];
    (executor as any).openai = {
      chat: {
        completions: {
          create: (_params: unknown, opts: { signal: AbortSignal }) => {
            windows.push((executor as any).pendingPrefill?.firstChunkMs ?? (executor as any).streamFirstChunkTimeoutMs);
            const step = plan[Math.min(windows.length - 1, plan.length - 1)];
            return Promise.resolve(step === 'hang' ? makeHangingStream([], opts.signal) : makeCompletingStream(['ok']));
          },
        },
      },
    };
    return windows;
  }

  async function send(executor: OpenAILLMExecutor, text: string): Promise<void> {
    executor.addMessage({ role: 'user', content: text });
    await (executor as any).doExecPromptStreaming([], () => {});
  }

  it('gives a long prompt after a break its reading time beyond the floor', async () => {
    const executor = localExecutor();
    const windows = serve(executor, ['complete']);
    executor.addMessage({ role: 'user', content: longText });
    const tokens = await (executor as any).requestOverheadTokens(executor.getModel() || 'gpt-3.5-turbo') +
      await executor.estimateTokensForMessages(executor.getMessages());
    await (executor as any).doExecPromptStreaming([], () => {});
    expect(tokens).toBeGreaterThan(48_000);
    expect(windows).toEqual([Math.ceil(coldStart + tokens * 10)]);
  });

  it('counts only the new messages while the cache is warm, and the whole prompt again after five idle minutes', async () => {
    const executor = localExecutor();
    const windows = serve(executor, ['complete']);
    await send(executor, longText);
    await send(executor, 'next step');
    expect(windows[0]).toBeGreaterThan(floor);
    expect(windows[1]).toBe(floor);

    (executor as any).prefillMark.at -= OpenAILLMExecutor.LOCAL_CACHE_IDLE_MS + 1;
    await send(executor, 'after a break');
    expect(windows[2]).toBeGreaterThan(windows[0]);
  });

  it('reads the whole prompt again when the system prompt changed or the history was rewritten', async () => {
    const executor = localExecutor();
    const windows = serve(executor, ['complete']);
    await send(executor, longText);
    executor.setSystemPrompt('A different system prompt.');
    await send(executor, 'next step');
    expect(windows[1]).toBeGreaterThan(floor);

    await send(executor, 'warm again');
    expect(windows[2]).toBe(floor);
    // A compaction replaces the history with new message objects.
    (executor as any).messages = executor.getMessages().map((m) => ({ ...m }));
    await send(executor, 'after a compaction');
    expect(windows[3]).toBeGreaterThan(floor);
  });

  it('a retry after a first-chunk stall counts on no cache', async () => {
    const executor = localExecutor();
    const windows = serve(executor, ['complete', 'hang', 'complete']);
    await send(executor, longText);
    // Shrink the warm window so the stall comes in milliseconds.
    (executor as any).streamFirstChunkTimeoutMs = 50;
    await send(executor, 'next step');
    expect(windows).toHaveLength(3);
    expect(windows[1]).toBeLessThan(5_000);
    expect(windows[2]).toBeGreaterThan(floor);
  });

  it('applies the calibration ratio and stops at the ceiling', async () => {
    const executor = localExecutor('http://127.0.0.1:8080/v1', 10);
    const windows = serve(executor, ['complete']);
    await send(executor, longText);
    expect(windows).toEqual([OpenAILLMExecutor.LOCAL_FIRST_CHUNK_CEILING_MS]);
  });

  it('leaves a hosted endpoint on its configured window', async () => {
    const executor = localExecutor('https://api.example.com/v1');
    const windows = serve(executor, ['complete']);
    await send(executor, longText);
    expect(windows).toEqual([executor.getStreamStallWindows().firstChunkMs]);
  });
});
