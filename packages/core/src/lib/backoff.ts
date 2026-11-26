import type { RetryPolicy } from '../types/connection.js';

/**
 * The wait before retry number `retry` (0 for the first retry): exponential
 * from `initialDelay`, capped at `maxDelay`, scaled by a random factor within
 * `jitter` unless the policy turns jitter off.
 */
export function backoffDelay(
    policy: RetryPolicy,
    retry: number,
    jitter: readonly [number, number] = [0.5, 1.5],
): number {
    const base = Math.min(
        policy.initialDelay * Math.pow(policy.backoffMultiplier, Math.max(0, retry)),
        policy.maxDelay,
    );
    if (policy.useJitter === false) return base;
    const [low, high] = jitter;
    return base * (low + Math.random() * (high - low));
}

/** The error a wait cut short by `signal` rejects with. */
function abortReason(signal: AbortSignal): Error {
    if (signal.reason instanceof Error) return signal.reason;
    const error = new Error(typeof signal.reason === 'string' ? signal.reason : 'The wait was aborted.');
    error.name = 'AbortError';
    return error;
}

/** Wait `ms`; rejects as soon as `signal` aborts (at once if it already has). */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
            clearTimeout(timer);
            reject(abortReason(signal!));
        };
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, Math.max(0, ms));
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
