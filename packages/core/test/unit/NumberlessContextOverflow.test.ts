import { describe, it, expect, beforeEach, vi } from 'vitest';

import OpenAILLMExecutor from '../../src/classes/OpenAILLMExecutor.js';
import { InstrumentationEventType } from '../../src/lib/instrumentation.js';
import {
    isContextOverflowMessage,
    isTransientProviderError,
    parseContextOverflowSizes,
} from '../../src/lib/provider-errors.js';

/**
 * The native-chat failure that the first overflow fix missed: llama.cpp
 * server answers a too-large request with HTTP 500 and the bare text
 * "Context size has been exceeded." No ceiling, no request size, and the
 * status makes it look transient, so the request was retried three times
 * unchanged and the turn ended with the bare error.
 */

const LLAMA_SERVER_MSG = 'Context size has been exceeded.';
// A small window makes the target smaller than the test history, so the
// compaction path really runs rather than declaring the history already fit.
const LLAMA_PY_MSG = 'Requested tokens (153692) exceed context window of 4096';

// Word text, not 'a'.repeat(n): js-tiktoken is quadratic on a run of one
// character (~45 ms per 1,000 chars), which took these tests past 5 s on CI.
function words(chars: number): string {
    let text = '';
    for (let i = 0; text.length < chars; i++) text += `word${i} `;
    return text.slice(0, chars);
}
const STEP_BODY = words(1500);
const BIG = words(40_000);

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

function largeHistory(): any[] {
    return [
        { role: 'user', content: 'Read program.c includes header section' },
        ...Array.from({ length: 40 }, (_, i) => ({
            role: 'assistant',
            content: `step ${i}: ` + STEP_BODY,
        })),
        { role: 'assistant', content: 'Now I have everything I need.' },
        { role: 'user', content: 'continue' },
    ];
}

function http500(message: string): Error {
    return httpError(500, message);
}

function httpError(status: number, message: string): Error {
    return Object.assign(new Error(message), { status });
}

/**
 * Only streamed calls are counted: the compaction summariser calls the same
 * mocked client with stream:false, and those calls are not provider retries.
 */
function mockProvider(executor: OpenAILLMExecutor, firstError: Error) {
    const state = { calls: 0, payloads: [] as string[] };
    (executor as any).openai = {
        chat: {
            completions: {
                create: (params: any) => {
                    if (params.stream !== true) {
                        return Promise.resolve({
                            choices: [{ message: { content: '[compacted summary]' }, finish_reason: 'stop' }],
                        });
                    }
                    state.calls++;
                    state.payloads.push(JSON.stringify(params.messages));
                    if (state.calls === 1) return Promise.reject(firstError);
                    return Promise.resolve(makeCompletingStream(['recovered']));
                },
            },
        },
    };
    return state;
}

describe('numberless context overflow in the shared streaming path', () => {
    let executor: OpenAILLMExecutor;

    beforeEach(() => {
        executor = new OpenAILLMExecutor('http://127.0.0.1:1/v1', 'test-key');
        executor.setRetryPolicy({ maxRetries: 3, initialDelay: 0, maxDelay: 0, backoffMultiplier: 1, useJitter: false });
        (executor as any).streamStallTimeoutMs = 60_000;
        (executor as any).streamFirstChunkTimeoutMs = 60_000;
        (executor as any).messages = largeHistory();
        expect(executor.getMaxContextSize()).toBeNull();
    });

    it('classifies the screenshot wording as overflow even though it is a transient 5xx', async () => {
        const error = http500(LLAMA_SERVER_MSG);
        expect(isTransientProviderError(error)).toBe(true);
        expect(isContextOverflowMessage(error.message)).toBe(true);
        expect((executor as any).isContextOverflowError(error)).toBe(true);
        await expect((executor as any).looksLikeContextOverflow(error)).resolves.toBe(true);

        for (const wording of [
            'context size exceeded',
            'the context size has been exceeded',
            'context length exceeded',
            'context window exceeded',
            LLAMA_PY_MSG,
        ]) {
            expect(isContextOverflowMessage(wording), wording).toBe(true);
        }
        // A bare 5xx must still be a transient failure, not an overflow.
        for (const wording of ['500 Internal Server Error', 'exceeded the rate limit', 'server_error: upstream unavailable']) {
            expect(isContextOverflowMessage(wording), wording).toBe(false);
        }
    });

    it('streaming: compacts from our own estimate and retries once, not three times unchanged', async () => {
        const provider = mockProvider(executor, http500(LLAMA_SERVER_MSG));
        const condense = vi.spyOn(executor as any, 'condenseContextIfNeeded');

        const response = await (executor as any).doExecPromptStreaming(largeHistory(), () => {});

        expect(response.content).toBe('recovered');
        expect(provider.calls).toBe(2);
        expect(condense).toHaveBeenCalledTimes(1);
        expect(condense).toHaveBeenCalledWith('', { targetTokenLimit: expect.any(Number) });
        const options = condense.mock.calls[0][1] as { targetTokenLimit?: number };
        expect(options.targetTokenLimit).toBeGreaterThan(0);
        // No ceiling was stated and none was declared, so none was invented.
        expect(executor.getMaxContextSize()).toBeNull();
        expect(provider.payloads[1].length).toBeLessThan(provider.payloads[0].length);
        expect(provider.payloads[1]).not.toContain(STEP_BODY);
    });

    it('streaming: falls back to the deterministic collapse when condensing cannot shrink', async () => {
        // One oversized message leaves the planner no middle to summarise;
        // the collapse path caps it at 20 K chars without needing a ceiling.
        (executor as any).messages = [{ role: 'user', content: BIG }];
        const provider = mockProvider(executor, http500(LLAMA_SERVER_MSG));

        const response = await (executor as any).doExecPromptStreaming(
            [{ role: 'user', content: BIG }],
            () => {},
        );

        expect(response.content).toBe('recovered');
        expect(provider.calls).toBe(2);
        expect(provider.payloads[1].length).toBeLessThan(provider.payloads[0].length);
        expect((executor as any).messages[0].content).toContain('Compacted on overflow recovery');
    });

    it('streaming: learns the ceiling from the llama-cpp-python wording and targets half', async () => {
        expect(parseContextOverflowSizes(LLAMA_PY_MSG)).toEqual({ ceiling: 4096, requested: 153692 });
        const provider = mockProvider(executor, http500(LLAMA_PY_MSG));
        const condense = vi.spyOn(executor as any, 'condenseContextIfNeeded');

        const response = await (executor as any).doExecPromptStreaming(largeHistory(), () => {});

        expect(response.content).toBe('recovered');
        expect(provider.calls).toBe(2);
        expect(condense).toHaveBeenCalledWith('', { targetTokenLimit: 2048 });
        expect(executor.getMaxContextSize()).toBe(4096);
        expect(provider.payloads[1].length).toBeLessThan(provider.payloads[0].length);
    });

    it('a genuine 5xx without context wording is still retried and not compacted', async () => {
        let calls = 0;
        (executor as any).openai = {
            chat: {
                completions: {
                    create: () => {
                        calls++;
                        return Promise.reject(http500('500 Internal Server Error'));
                    },
                },
            },
        };
        const condense = vi.fn();
        (executor as any).condenseContextIfNeeded = condense;

        await expect((executor as any).doExecPromptStreaming(largeHistory(), () => {})).rejects.toThrow(
            /Internal Server Error/,
        );
        expect(calls).toBe(4); // original + the three retries the connection allows
        expect(condense).not.toHaveBeenCalled();
    });

    it('a started stream is not retried even when the error is an overflow', async () => {
        const attempt = vi.fn(async () => {
            throw http500(LLAMA_SERVER_MSG);
        });
        await expect(
            (executor as any).sendWithRetry(attempt, { canRetry: () => false }),
        ).rejects.toThrow(LLAMA_SERVER_MSG);
        expect(attempt).toHaveBeenCalledTimes(1);
    });

    it('a 503 without context wording stays transient and never compacts', async () => {
        for (const wording of [
            '503 Service Unavailable',
            '429 rate limit exceeded: too many requests',
            'exceeded the rate limit',
            'server_error: upstream unavailable',
        ]) {
            expect(isContextOverflowMessage(wording), wording).toBe(false);
        }
        let calls = 0;
        (executor as any).openai = {
            chat: {
                completions: {
                    create: () => {
                        calls++;
                        return Promise.reject(httpError(503, '503 Service Unavailable'));
                    },
                },
            },
        };
        const condense = vi.fn();
        (executor as any).condenseContextIfNeeded = condense;

        await expect((executor as any).doExecPromptStreaming(largeHistory(), () => {})).rejects.toThrow(
            /Service Unavailable/,
        );
        expect(calls).toBe(4); // original + three retries
        expect(condense).not.toHaveBeenCalled();
        expect(JSON.stringify((executor as any).messages)).not.toContain('Compacted on overflow recovery');
    });

    it('a 400 invalid-parameter error that merely mentions context is not compacted', async () => {
        const message = '400 invalid parameter "context" at position 12: expected string';
        expect(isContextOverflowMessage(message)).toBe(false);
        const error = httpError(400, message);
        await expect((executor as any).looksLikeContextOverflow(error)).resolves.toBe(false);

        let calls = 0;
        (executor as any).openai = {
            chat: {
                completions: {
                    create: () => {
                        calls++;
                        return Promise.reject(error);
                    },
                },
            },
        };
        const condense = vi.fn();
        (executor as any).condenseContextIfNeeded = condense;
        const before = JSON.stringify((executor as any).messages);

        await expect((executor as any).doExecPromptStreaming(largeHistory(), () => {})).rejects.toThrow(
            /invalid parameter/,
        );
        expect(calls).toBe(1);
        expect(condense).not.toHaveBeenCalled();
        expect(JSON.stringify((executor as any).messages)).toBe(before);
    });

    it('reports the overflow and the collapse, and only claims progress when the payload shrank', async () => {
        const events: any[] = [];
        executor.setInstrumentation({ emit: (event) => events.push(event) });

        // A short history renders longer with the collapse header: the
        // deterministic path must not claim progress it did not make.
        (executor as any).messages = [{ role: 'user', content: 'short' }];
        expect(await (executor as any).collapseAfterOverflow()).toBe(false);
        const shortCollapse = events.filter((e) => e.type === InstrumentationEventType.ContextCondensed);
        expect(shortCollapse).toHaveLength(1);
        expect(shortCollapse[0].data.strategy).toBe('collapse-to-user');
        expect(shortCollapse[0].data.collapsedChars).toBeGreaterThan(shortCollapse[0].data.originalChars);

        // A 40K history is capped at 20K chars and the full text is persisted.
        (executor as any).messages = [{ role: 'user', content: BIG }];
        expect(await (executor as any).collapseAfterOverflow()).toBe(true);
        const capped = events.filter((e) => e.type === InstrumentationEventType.ContextCondensed).at(-1);
        expect(capped.data.collapsedChars).toBeLessThanOrEqual(20_000);
        expect(capped.data.persistedTo).toBeTruthy();

        // The streaming path announces both the overflow and the fallback.
        events.length = 0;
        (executor as any).messages = [{ role: 'user', content: BIG }];
        const provider = mockProvider(executor, http500(LLAMA_SERVER_MSG));
        await (executor as any).doExecPromptStreaming([{ role: 'user', content: BIG }], () => {});
        expect(provider.calls).toBe(2);
        expect(events.some((e) => e.type === InstrumentationEventType.PromptExecutionError &&
            String(e.data).includes('Context overflow at provider'))).toBe(true);
        expect(events.some((e) => e.type === InstrumentationEventType.ContextCondensed &&
            e.data.strategy === 'collapse-to-user')).toBe(true);
    });

    it('the numberless target uses the same calibration as checkContextLimit with no prompt', async () => {
        executor.setSystemPrompt('You are a test assistant.');
        (executor as any).messages = [];
        const ratio = vi.spyOn((executor as any).calibrationStore, 'getRatio').mockReturnValue(2);
        try {
            const estimate = await (executor as any).estimatedPromptTokens();
            const overhead = await (executor as any).requestOverheadTokens(executor.getModel() || 'gpt-3.5-turbo');
            expect(estimate).toBe(Math.ceil(overhead * 2));
            expect(estimate).toBeGreaterThan(0);

            executor.setMaxContextSize(1_000_000);
            const check = await executor.checkContextLimit();
            expect(check.estimatedTokens).toBe(estimate);
        } finally {
            ratio.mockRestore();
        }
    });
});
