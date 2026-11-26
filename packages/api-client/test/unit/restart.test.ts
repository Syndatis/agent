import { describe, expect, it, vi } from 'vitest';

import { isNewBoot, waitForNewBoot } from '../../src/index.js';

describe('waitForNewBoot', () => {
  it('returns the first healthy boot that is not the old one', async () => {
    const answers = [undefined, { status: 'ok', bootId: 'old' }, { status: 'starting', bootId: 'new' }, { status: 'ok', bootId: 'new' }];
    const getHealth = vi.fn(async () => {
      const next = answers.shift();
      if (!next) throw new Error('down');
      return next;
    });
    await expect(waitForNewBoot(getHealth, 'old', { timeoutMs: 1_000, intervalMs: 1 })).resolves.toMatchObject({ bootId: 'new' });
    expect(getHealth).toHaveBeenCalledTimes(4);
  });

  it('gives up at the deadline, and stops when told to', async () => {
    await expect(waitForNewBoot(async () => ({ status: 'ok', bootId: 'old' }), 'old', { timeoutMs: 20, intervalMs: 5 })).rejects.toThrow('did not come back');
    const stop = new AbortController();
    stop.abort(new Error('closed'));
    await expect(waitForNewBoot(async () => ({ status: 'ok', bootId: 'new' }), 'old', { signal: stop.signal })).rejects.toThrow('closed');
  });

  it('bounds each probe so a hung one cannot outlast the wait', async () => {
    const hung = (signal: AbortSignal) => new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
    const started = Date.now();
    await expect(waitForNewBoot(hung, 'old', { timeoutMs: 50, intervalMs: 1, requestTimeoutMs: 10_000 })).rejects.toThrow('did not come back');
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('reads a boot as new only when it is up and has another id', () => {
    expect(isNewBoot('b1', undefined)).toBe(false);
    expect(isNewBoot('b1', { status: 'ok', bootId: 'b1' })).toBe(false);
    expect(isNewBoot('b1', { status: 'ok' })).toBe(false);
    expect(isNewBoot('b1', { status: 'ok', bootId: 'b2' })).toBe(true);
  });
});
