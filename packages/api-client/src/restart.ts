import type { ServerHealth } from './types.js';

/** Whether `health` comes from a boot other than `previousBootId`, and is up. */
export function isNewBoot(previousBootId: string, health: ServerHealth | undefined): health is ServerHealth & { bootId: string } {
  return health?.status === 'ok' && !!health.bootId && health.bootId !== previousBootId;
}

export interface NewBootWait {
  /** How long to wait in all. */
  timeoutMs?: number;
  /** The pause before each probe. */
  intervalMs?: number;
  /** The longest one probe may take; never past the deadline. */
  requestTimeoutMs?: number;
  /** Stops the wait; it then rejects with the signal's reason. */
  signal?: AbortSignal;
}

/**
 * After `POST /api/system/restart`: poll health until a boot other than
 * `oldBoot` answers, and return its health. Each probe is bounded, so one
 * that hangs cannot carry the wait past its deadline. Rejects when no new
 * boot answered in time.
 */
export async function waitForNewBoot(
  getHealth: (signal: AbortSignal) => Promise<ServerHealth>,
  oldBoot: string,
  options: NewBootWait = {},
): Promise<ServerHealth & { bootId: string }> {
  const { timeoutMs = 90_000, intervalMs = 1_000, requestTimeoutMs = 3_000, signal } = options;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
    signal?.throwIfAborted();
    const left = Math.max(1, Math.min(requestTimeoutMs, deadline - Date.now()));
    const probe = signal ? AbortSignal.any([signal, AbortSignal.timeout(left)]) : AbortSignal.timeout(left);
    const health = await getHealth(probe).catch(() => undefined);
    if (isNewBoot(oldBoot, health)) return health;
  }
  throw new Error(`the server did not come back within ${Math.round(timeoutMs / 1000)} s.`);
}
