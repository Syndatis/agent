export interface TimeoutOptions {
  /** Message of the error raised when the time is up. */
  message?: string;
  /** Runs when the time is up, to stop the work that is no longer awaited (an executor's `interrupt`). */
  onTimeout?: () => void;
}

/**
 * `promise`, or a rejection after `ms`. The timer is cleared either way, so
 * a settled call keeps no timer (and no process) alive.
 */
export function withTimeout<T>(promise: Promise<T>, ms: number, options: TimeoutOptions = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        options.onTimeout?.();
      } catch {
        // The timeout is reported either way.
      }
      reject(new Error(options.message ?? `Operation timed out after ${ms}ms`));
    }, ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * `promise`'s value if it settles within `ms` and before `signal` aborts,
 * else undefined. Never rejects for the time limit or the abort; a rejection
 * of `promise` itself within the time passes through. The timer and the abort
 * listener are removed either way.
 */
export async function settleWithin<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> {
  if (signal?.aborted) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const cut = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
    onAbort = () => resolve(undefined);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, cut]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}
