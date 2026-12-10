import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { describe, expect, test, vi } from 'vitest';

import type { ToolExecutionResult } from '../../src/classes/LLMExecutor.js';
import { runWithSessionContext } from '../../src/lib/session-context.js';
import { runWithToolAbortSignal } from '../../src/lib/tool-abort.js';
import { runAsToolCaller } from '../../src/lib/tool-caller.js';
import { createHardwareQueuePlugin, createHardwareQueueTool } from '../../src/plugins/builtin/hardware-queue/index.js';
import {
  DEFAULT_ACQUIRE_TIMEOUT_MS,
  HardwareQueueTimeoutError,
  type HardwareReleaseGuardFactory,
  releaseSessionHardware,
  RoundRobinHardwareQueue,
  setHardwareQueueProvider,
} from '../../src/services/hardware-queue.js';

/**
 * The scheduler's contract is fairness ACROSS sessions: session A's tasks
 * 1,2,3 and session B's tasks 4,5 must be granted 1,4,2,5,3 — the first
 * registered task runs first, but no session hogs the resource.
 */
describe('RoundRobinHardwareQueue', () => {
  test('grants interleaved across sessions: A(1,2,3) + B(4,5) → 1,4,2,5,3', async () => {
    const q = new RoundRobinHardwareQueue();
    const order: string[] = [];

    const a1 = q.acquire('A', 'gpu', { label: '1' }).then((g) => order.push(g.label!));
    const a2 = q.acquire('A', 'gpu', { label: '2' }).then((g) => order.push(g.label!));
    const a3 = q.acquire('A', 'gpu', { label: '3' }).then((g) => order.push(g.label!));
    const b4 = q.acquire('B', 'gpu', { label: '4' }).then((g) => order.push(g.label!));
    const b5 = q.acquire('B', 'gpu', { label: '5' }).then((g) => order.push(g.label!));

    // Task 1 is granted immediately (capacity 1, nobody waiting) — and that
    // consumes A's turn, so the queue order from here is 4,2,5,3.
    await a1;
    expect(order).toEqual(['1']);
    expect(q.status('gpu')[0].waiters.map((w) => w.label)).toEqual(['4', '2', '5', '3']);

    const releaseOne = () => {
      const holder = q.status('gpu')[0].holders[0];
      expect(holder).toBeDefined();
      q.release(holder.id);
    };

    releaseOne();
    await b4;
    expect(order).toEqual(['1', '4']);
    releaseOne();
    await a2;
    expect(order).toEqual(['1', '4', '2']);
    releaseOne();
    await b5;
    expect(order).toEqual(['1', '4', '2', '5']);
    releaseOne();
    await a3;
    expect(order).toEqual(['1', '4', '2', '5', '3']);
    expect(q.status('gpu')[0].waiters).toEqual([]);
    expect(q.status('gpu')[0].inUse).toBe(1);
  });

  test('a new request queues behind existing waiters instead of jumping the queue', async () => {
    const q = new RoundRobinHardwareQueue();
    const order: string[] = [];
    await q.acquire('A', 'gpu', { label: 'a1' }).then((g) => order.push(g.label!));
    const a2 = q.acquire('A', 'gpu', { label: 'a2' }).then((g) => order.push(g.label!));
    const b1 = q.acquire('B', 'gpu', { label: 'b1' }).then((g) => order.push(g.label!));
    // C arrives while A2 and B1 wait — it must NOT barge past them, and the
    // rotation still applies: a1 was A's turn, so B goes next.
    const c1 = q.acquire('C', 'gpu', { label: 'c1' }).then((g) => order.push(g.label!));

    const releaseOne = () => q.release(q.status('gpu')[0].holders[0].id);
    releaseOne();
    await b1;
    releaseOne();
    await a2;
    releaseOne();
    await c1;
    expect(order).toEqual(['a1', 'b1', 'a2', 'c1']);
  });

  test('capacity > 1 grants several holders and drains waiters on release', async () => {
    const q = new RoundRobinHardwareQueue();
    q.setCapacity('gpu', 2);
    const order: string[] = [];
    const a1 = q.acquire('A', 'gpu', { label: 'a1' }).then((g) => order.push(g.label!));
    const a2 = q.acquire('A', 'gpu', { label: 'a2' }).then((g) => order.push(g.label!));
    const b1 = q.acquire('B', 'gpu', { label: 'b1' }).then((g) => order.push(g.label!));
    await Promise.all([a1, a2]);
    expect(order).toEqual(['a1', 'a2']);
    const st = q.status('gpu')[0];
    expect(st.capacity).toBe(2);
    expect(st.inUse).toBe(2);
    expect(st.waiters.map((w) => w.label)).toEqual(['b1']);
    // Release one slot → b1 fits.
    q.release(st.holders[0].id);
    await b1;
    expect(order).toEqual(['a1', 'a2', 'b1']);
  });

  test('a multi-slot waiter is skipped until enough slots free, without starving', async () => {
    const q = new RoundRobinHardwareQueue();
    q.setCapacity('gpu', 2);
    const order: string[] = [];
    const a1 = q.acquire('A', 'gpu', { label: 'a1' }).then((g) => order.push(g.label!));
    const a2 = q.acquire('A', 'gpu', { label: 'a2' }).then((g) => order.push(g.label!));
    await Promise.all([a1, a2]);
    const big = q.acquire('B', 'gpu', { slots: 2, label: 'big' }).then((g) => order.push(g.label!));
    const small = q.acquire('C', 'gpu', { label: 'small' }).then((g) => order.push(g.label!));
    // Free ONE slot: `big` (2 slots) does not fit, `small` (1) does — `big`
    // queued first and keeps its place; `small` takes the free slot.
    q.release(q.status('gpu')[0].holders[0].id);
    await small;
    expect(order).toEqual(['a1', 'a2', 'small']);
    // Free the remaining slots → `big` is grantable.
    for (const h of q.status('gpu')[0].holders) q.release(h.id);
    await big;
    expect(order).toEqual(['a1', 'a2', 'small', 'big']);
  });

  test('acquire rejects immediately when slots exceed capacity', async () => {
    const q = new RoundRobinHardwareQueue();
    await expect(q.acquire('A', 'gpu', { slots: 3 })).rejects.toThrow(/capacity is 1/);
  });

  test('a timed-out wait rejects with HardwareQueueTimeoutError carrying the position, and keeps its place', async () => {
    const q = new RoundRobinHardwareQueue();
    await q.acquire('A', 'gpu');
    const b1 = q.acquire('B', 'gpu', { timeoutMs: 20 });
    await expect(b1).rejects.toBeInstanceOf(HardwareQueueTimeoutError);
    await expect(b1).rejects.toMatchObject({ position: 1, resource: 'gpu' });
    expect(q.status('gpu')[0].waiters).toMatchObject([{ sessionId: 'B', position: 1, parked: true }]);
    q.releaseSession('A');
    q.releaseSession('B');
  });

  test('the next acquire after a timeout resumes the old place instead of joining the back', async () => {
    const q = new RoundRobinHardwareQueue();
    const held = await q.acquire('H', 'gpu');
    const first = q.acquire('C', 'gpu', { timeoutMs: 20 });
    await expect(first).rejects.toBeInstanceOf(HardwareQueueTimeoutError);
    // N arrives while C is between calls; C must still go first.
    const order: string[] = [];
    const n = q.acquire('N', 'gpu').then((g) => order.push(g.sessionId));
    const c = q.acquire('C', 'gpu').then((g) => order.push(g.sessionId));
    expect(q.status('gpu')[0].waiters.map((w) => [w.sessionId, w.position, w.parked ?? false]))
      .toEqual([['C', 1, false], ['N', 2, false]]);
    q.release(held.id);
    await c;
    q.release(q.status('gpu')[0].holders[0].id);
    await n;
    expect(order).toEqual(['C', 'N']);
  });

  test('a slot that frees while a waiter is parked is kept for it, then passed on if it does not come back', async () => {
    vi.useFakeTimers();
    try {
      const q = new RoundRobinHardwareQueue({ parkedGraceMs: 1000 });
      const held = await q.acquire('H', 'gpu');
      const parked = q.acquire('C', 'gpu', { timeoutMs: 10 });
      const timedOut = expect(parked).rejects.toBeInstanceOf(HardwareQueueTimeoutError);
      await vi.advanceTimersByTimeAsync(10);
      await timedOut;
      const next = q.acquire('N', 'gpu');

      q.release(held.id);
      // Held for C, not handed to N.
      expect(q.status('gpu')[0]).toMatchObject({ inUse: 1, holders: [{ sessionId: 'C' }] });
      const back = await q.acquire('C', 'gpu');
      expect(back.sessionId).toBe('C');
      q.release(back.id);
      expect((await next).sessionId).toBe('N');

      // This time C never comes back: after the grace the slot goes to M.
      const again = q.acquire('C', 'gpu', { timeoutMs: 10 });
      const timedOutAgain = expect(again).rejects.toBeInstanceOf(HardwareQueueTimeoutError);
      await vi.advanceTimersByTimeAsync(10);
      await timedOutAgain;
      const m = q.acquire('M', 'gpu');
      q.release(q.status('gpu')[0].holders[0].id);
      expect(q.status('gpu')[0].holders.map((h) => h.sessionId)).toEqual(['C']);
      await vi.advanceTimersByTimeAsync(1000);
      expect((await m).sessionId).toBe('M');
      expect(q.status('gpu')[0].waiters).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('a parked waiter that never comes back leaves the queue after the grace', async () => {
    vi.useFakeTimers();
    try {
      const q = new RoundRobinHardwareQueue({ parkedGraceMs: 1000 });
      await q.acquire('H', 'gpu');
      const parked = q.acquire('C', 'gpu', { timeoutMs: 10 });
      const timedOut = expect(parked).rejects.toBeInstanceOf(HardwareQueueTimeoutError);
      await vi.advanceTimersByTimeAsync(10);
      await timedOut;
      expect(q.status('gpu')[0].waiters).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(q.status('gpu')[0].waiters).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  test('an aborted wait leaves the queue at once', async () => {
    const q = new RoundRobinHardwareQueue();
    await q.acquire('H', 'gpu');
    const controller = new AbortController();
    const waiting = q.acquire('C', 'gpu', { signal: controller.signal });
    expect(q.status('gpu')[0].waiters).toHaveLength(1);
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' });
    expect(q.status('gpu')[0].waiters).toEqual([]);
    await expect(q.acquire('C', 'gpu', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(q.status('gpu')[0].waiters).toEqual([]);
  });

  test('releaseSession does not hand the slot it frees to the same session', async () => {
    const q = new RoundRobinHardwareQueue();
    await q.acquire('S', 'gpu', { label: 'subagent A' });
    const b = q.acquire('S', 'gpu', { label: 'subagent B' });
    expect(q.releaseSession('S')).toBe(1);
    await expect(b).rejects.toThrow(/Session 'S' ended/);
    expect(q.status('gpu')[0]).toMatchObject({ inUse: 0, holders: [], waiters: [] });
  });

  test('status of a resource nobody uses answers empty and does not create it', () => {
    const q = new RoundRobinHardwareQueue();
    expect(q.status('GPU')).toEqual([{ resource: 'GPU', capacity: 1, inUse: 0, holders: [], waiters: [] }]);
    expect(q.status()).toEqual([]);
  });

  test('releaseSession frees a dead session’s grants and rejects its waiters', async () => {
    const q = new RoundRobinHardwareQueue();
    const a1 = await q.acquire('A', 'gpu');
    const a2 = q.acquire('A', 'gpu');
    const b1 = q.acquire('B', 'gpu', { label: 'b1' });
    expect(q.releaseSession('A')).toBe(1);
    await expect(a2).rejects.toThrow(/Session 'A' ended/);
    // B now gets the freed slot.
    await b1;
    expect(q.status('gpu')[0].inUse).toBe(1);
    expect(q.getGrant(a1.id)).toBeUndefined();
  });

  test('status reports every known resource when none is named', async () => {
    const q = new RoundRobinHardwareQueue();
    await q.acquire('A', 'gpu');
    await q.acquire('B', 'cpu');
    const all = q.status();
    expect(all.map((s) => s.resource).sort()).toEqual(['cpu', 'gpu']);
    expect(q.status('gpu')[0].holders[0].sessionId).toBe('A');
  });

  test('the default timeout is 15 minutes', () => {
    expect(DEFAULT_ACQUIRE_TIMEOUT_MS).toBe(15 * 60 * 1000);
  });

  test('drain rejects every waiter and frees every grant (server shutdown)', async () => {
    const q = new RoundRobinHardwareQueue();
    const held = await q.acquire('A', 'gpu');
    const waiting = q.acquire('B', 'gpu', { timeoutMs: 60_000 });
    q.drain();
    await expect(waiting).rejects.toThrow(/shutting down/);
    expect(q.getGrant(held.id)).toBeUndefined();
    expect(q.status('gpu')[0]).toMatchObject({ inUse: 0, holders: [], waiters: [] });
    // The queue is still usable afterwards.
    const after = await q.acquire('C', 'gpu');
    expect(after.sessionId).toBe('C');
  });
});

function toolText(result: string | ToolExecutionResult): string {
  return typeof result === 'string' ? result : result.content;
}

describe('protected hardware workloads', () => {
  function workload(identity = 'owned.scope') {
    let running = true;
    const stop = vi.fn();
    const dispose = vi.fn();
    const check = vi.fn(() => !running);
    const factory: HardwareReleaseGuardFactory = { identity, create: () => ({ identity, canRelease: check, requestStop: stop, dispose }) };
    return { factory, stop, dispose, check, finish: () => { running = false; } };
  }

  test.each(['release', 'session', 'drain'] as const)('%s keeps slots until termination is proved', async (mode) => {
    vi.useFakeTimers();
    const q = new RoundRobinHardwareQueue();
    const work = workload();
    try {
      const held = await q.acquire('A', 'gpu', { releaseGuard: work.factory });
      if (mode === 'release') expect(q.release(held.id)).toBe(false);
      if (mode === 'session') expect(q.releaseSession('A')).toBe(0);
      if (mode === 'drain') q.drain();
      const next = q.acquire('B', 'gpu');
      await vi.advanceTimersByTimeAsync(500);
      expect(q.status('gpu')[0]).toMatchObject({ inUse: 1, holders: [{ sessionId: 'A', workload: 'owned.scope', releasePending: true }], waiters: [{ sessionId: 'B' }] });
      expect(work.stop).toHaveBeenCalledTimes(1);
      work.finish();
      await vi.advanceTimersByTimeAsync(100);
      expect((await next).sessionId).toBe('B');
      expect(work.dispose).toHaveBeenCalledTimes(1);
    } finally { q.drain(); vi.useRealTimers(); }
  });

  test('failed termination reads and stop requests retain the grant', async () => {
    vi.useFakeTimers();
    const q = new RoundRobinHardwareQueue();
    const work = workload();
    try {
      work.check.mockImplementation(() => { throw new Error('unreadable'); });
      work.stop.mockImplementation(() => { throw new Error('stop failed'); });
      const held = await q.acquire('A', 'gpu', { releaseGuard: work.factory });
      expect(q.release(held.id)).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(q.getGrant(held.id)?.releasePending).toBe(true);
      work.check.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(q.getGrant(held.id)).toBeUndefined();
    } finally { q.drain(); vi.useRealTimers(); }
  });

  test('a replacement queue blocks new GPU and NPU grants until recovered workloads stop', async () => {
    vi.useFakeTimers();
    const work = workload('previous-server.scope');
    const q = new RoundRobinHardwareQueue({ recoveryGuards: [work.factory.create()] });
    try {
      expect(q.status().every(row => row.recoveryWorkloads?.[0] === 'previous-server.scope')).toBe(true);
      const gpu = q.acquire('B', 'gpu');
      const npu = q.acquire('B', 'npu');
      work.check.mockImplementation(() => { throw new Error('unreadable'); });
      await vi.advanceTimersByTimeAsync(300);
      expect(q.status().every(row => row.holders.length === 0 && row.waiters.length === 1)).toBe(true);
      work.check.mockReturnValue(true);
      await vi.advanceTimersByTimeAsync(100);
      expect((await gpu).sessionId).toBe('B');
      expect((await npu).sessionId).toBe('B');
      expect(q.status().every(row => !row.recoveryWorkloads)).toBe(true);
      expect(work.dispose).toHaveBeenCalledTimes(1);
    } finally { q.drain(); vi.useRealTimers(); }
  });

  test('a failed guard never exposes a grant or blocks the next waiter', async () => {
    const q = new RoundRobinHardwareQueue();
    const invalid = { identity: 'gone', create() { throw new Error('scope gone'); } };
    await expect(q.acquire('A', 'gpu', { releaseGuard: invalid })).rejects.toThrow('scope gone');
    const held = await q.acquire('A', 'gpu');
    const failed = q.acquire('B', 'gpu', { releaseGuard: invalid });
    const rejected = expect(failed).rejects.toThrow('scope gone');
    const next = q.acquire('C', 'gpu');
    q.release(held.id);
    await rejected;
    expect((await next).sessionId).toBe('C');
    q.drain();
  });

  test('a parked reservation keeps its scope and defers expiry until termination', async () => {
    vi.useFakeTimers();
    const q = new RoundRobinHardwareQueue({ parkedGraceMs: 200 });
    const work = workload();
    try {
      const held = await q.acquire('A', 'gpu');
      const waiting = q.acquire('B', 'gpu', { timeoutMs: 10, releaseGuard: work.factory });
      const timeout = expect(waiting).rejects.toBeInstanceOf(HardwareQueueTimeoutError);
      await vi.advanceTimersByTimeAsync(10);
      await timeout;
      q.release(held.id);
      const next = q.acquire('C', 'gpu');
      await vi.advanceTimersByTimeAsync(200);
      expect(q.status('gpu')[0].holders[0]).toMatchObject({ sessionId: 'B', workload: work.factory.identity, releasePending: true });
      work.finish();
      await vi.advanceTimersByTimeAsync(100);
      expect((await next).sessionId).toBe('C');
    } finally { q.drain(); vi.useRealTimers(); }
  });

  test('retries cannot collect a different workload reservation', async () => {
    vi.useFakeTimers();
    const q = new RoundRobinHardwareQueue({ parkedGraceMs: 200 });
    const work = workload();
    try {
      const held = await q.acquire('A', 'gpu');
      const first = q.acquire('B', 'gpu', { timeoutMs: 10, releaseGuard: work.factory });
      const timeout = expect(first).rejects.toBeInstanceOf(HardwareQueueTimeoutError);
      await vi.advanceTimersByTimeAsync(10);
      await timeout;
      q.release(held.id);
      const wrong = q.acquire('B', 'gpu');
      const rejected = expect(wrong).rejects.toThrow(/ended/);
      expect(q.status('gpu')[0].waiters).toHaveLength(1);
      const right = await q.acquire('B', 'gpu', { releaseGuard: work.factory });
      expect(right.workload).toBe(work.factory.identity);
      q.releaseSession('B');
      await rejected;
      work.finish();
      await vi.advanceTimersByTimeAsync(100);
    } finally { q.drain(); vi.useRealTimers(); }
  });

  test('turn cleanup cannot reassign GPU or NPU while a real CPU child survives', async () => {
    const q = new RoundRobinHardwareQueue();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const exited = once(child, 'exit');
    let stopped = false;
    child.once('exit', () => { stopped = true; });
    const factory = { identity: 'child', create: () => ({ identity: 'child', canRelease: () => stopped, requestStop() {}, dispose() {} }) };
    setHardwareQueueProvider(q);
    try {
      await q.acquire('A', 'gpu', { releaseGuard: factory });
      await q.acquire('A', 'npu', { releaseGuard: factory });
      const gpu = q.acquire('B', 'gpu');
      const npu = q.acquire('B', 'npu');
      expect(releaseSessionHardware('A')).toBe(0);
      process.kill(child.pid!, 0);
      expect(q.status().every((row) => row.holders[0].sessionId === 'A' && row.waiters[0].sessionId === 'B')).toBe(true);
      child.kill();
      await exited;
      expect((await gpu).sessionId).toBe('B');
      expect((await npu).sessionId).toBe('B');
    } finally {
      child.kill();
      await exited;
      q.drain();
      setHardwareQueueProvider(undefined);
    }
  });
});

describe('hardware_queue tool', () => {
  test('reports unavailability when no provider is registered', async () => {
    setHardwareQueueProvider(undefined);
    const tool = createHardwareQueuePlugin().tools[0];
    const out = JSON.parse(toolText(await tool.executor({ action: 'status' })));
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/No hardware queue is available/);
  });

  test('acquire/status/release round-trip through the registered provider', async () => {
    const q = new RoundRobinHardwareQueue();
    setHardwareQueueProvider(q);
    try {
      const tool = createHardwareQueuePlugin().tools[0];
      const acquired = JSON.parse(
        toolText(await tool.executor({ action: 'acquire', resource: 'gpu', label: 'probe' })),
      );
      expect(acquired.ok).toBe(true);
      expect(acquired.grant.resource).toBe('gpu');
      expect(acquired.grant.sessionId).toBe('anonymous'); // no session context in a unit test

      const status = JSON.parse(
        toolText(await tool.executor({ action: 'status', resource: 'gpu' })),
      );
      expect(status.ok).toBe(true);
      expect(status.queues[0].holders[0].label).toBe('probe');

      const released = JSON.parse(
        toolText(await tool.executor({ action: 'release', grant: acquired.grant.id })),
      );
      expect(released.ok).toBe(true);
      expect(q.status('gpu')[0].inUse).toBe(0);

      const bad = JSON.parse(toolText(await tool.executor({ action: 'frobnicate' })));
      expect(bad.ok).toBe(false);
    } finally {
      setHardwareQueueProvider(undefined);
    }
  });

  test('a session cannot release, or read the id of, another session\'s grant', async () => {
    const q = new RoundRobinHardwareQueue();
    setHardwareQueueProvider(q);
    try {
      const tool = createHardwareQueueTool();
      const as = (sessionId: string, args: Record<string, unknown>) =>
        runWithSessionContext({ sessionId, kind: 'chat' }, async () => JSON.parse(toolText(await tool.executor(args))));
      const mine = await as('A', { action: 'acquire', resource: 'gpu' });
      expect(mine.ok).toBe(true);
      const seen = await as('B', { action: 'status', resource: 'gpu' });
      expect(seen.queues[0].holders).toEqual([expect.objectContaining({ sessionId: 'A' })]);
      expect(seen.queues[0].holders[0].id).toBeUndefined();
      expect((await as('A', { action: 'status', resource: 'gpu' })).queues[0].holders[0].id).toBe(mine.grant.id);
      const stolen = await as('B', { action: 'release', grant: mine.grant.id });
      expect(stolen).toMatchObject({ ok: false, released: 0 });
      expect(stolen.error).toMatch(/belongs to another session/);
      expect(q.getGrant(mine.grant.id)).toBeDefined();
      expect((await as('B', { action: 'release', resource: 'gpu' })).released).toBe(0);
      expect(await as('A', { action: 'release', grant: mine.grant.id })).toMatchObject({ ok: true, released: 1 });
    } finally {
      setHardwareQueueProvider(undefined);
    }
  });

  test('stopping the turn ends a blocked acquire and leaves the queue', async () => {
    const q = new RoundRobinHardwareQueue();
    setHardwareQueueProvider(q);
    try {
      await q.acquire('holder', 'gpu');
      const tool = createHardwareQueueTool();
      const stop = new AbortController();
      const waiting = runWithToolAbortSignal(stop.signal, () => runWithSessionContext({ sessionId: 'chat', kind: 'chat' },
        () => tool.executor({ action: 'acquire', resource: 'gpu' })));
      await vi.waitFor(() => expect(q.status('gpu')[0].waiters).toHaveLength(1));
      stop.abort();
      expect(JSON.parse(toolText(await waiting))).toMatchObject({ ok: false, error: "The wait for 'gpu' was interrupted." });
      expect(q.status('gpu')[0]).toMatchObject({ inUse: 1, waiters: [] });
    } finally {
      setHardwareQueueProvider(undefined);
    }
  });

  test('a capped tool answers "still queued" within its cap, and takes nothing it was not handed', async () => {
    // Through the bridge Codex gives up on an MCP call after 60 s: a wait the
    // queue kept longer would be granted to nobody.
    const q = new RoundRobinHardwareQueue();
    setHardwareQueueProvider(q);
    try {
      await q.acquire('holder', 'gpu');
      const tool = createHardwareQueueTool({ maxWaitSeconds: 1 });
      expect(tool.parameters.find((p) => p.name === 'timeout_seconds')!.description).toMatch(/default 1, at most 1/);
      const started = Date.now();
      const out = JSON.parse(toolText(await runWithSessionContext({ sessionId: 'codex-run', kind: 'codex' },
        () => tool.executor({ action: 'acquire', resource: 'gpu', timeout_seconds: 900 }))));
      expect(Date.now() - started).toBeLessThan(2500);
      // Still queued, at its place, and granted nothing.
      expect(out).toMatchObject({ ok: false, stillQueued: true, position: 1 });
      expect(q.status('gpu')[0]).toMatchObject({ inUse: 1, waiters: [{ sessionId: 'codex-run', parked: true }] });
      q.releaseSession('codex-run');
    } finally {
      setHardwareQueueProvider(undefined);
    }
  });

  test('tells the agent to take the GPU before a benchmark', () => {
    expect(createHardwareQueueTool().description).toMatch(/BEFORE running anything that uses the GPU/);
    // The NPU has its own queue, so NPU work never waits behind GPU work.
    expect(createHardwareQueueTool().description).toContain('acquire "npu" for it, not "gpu"');
    // CPU-only test suites need no slot; "a test suite" alone reads as every test suite.
    expect(createHardwareQueueTool().description).toMatch(/CPU only \(unit tests, vitest\/jsdom suites.*needs no slot/);
  });

  test("releaseSessionHardware frees what a finished turn left held, and is safe with no queue", async () => {
    const q = new RoundRobinHardwareQueue();
    setHardwareQueueProvider(q);
    try {
      await q.acquire('chat-1', 'gpu');
      await q.acquire('chat-2', 'cpu');
      expect(releaseSessionHardware('chat-1')).toBe(1);
      expect(q.status('gpu')[0].inUse).toBe(0);
      expect(q.status('cpu')[0].inUse).toBe(1);
    } finally {
      setHardwareQueueProvider(undefined);
    }
    expect(releaseSessionHardware('chat-2')).toBe(0);
  });
});

/**
 * A session id does not tell agents apart: a chat's persona subagents and a
 * workflow's parallel branches share one. 25 stored "still queued" answers
 * were an agent waiting behind a grant it held itself, for up to 30 minutes.
 */
describe('agents asking for what they or their callers hold', () => {
  test('an agent asking again gets its own grant back at once', async () => {
    const q = new RoundRobinHardwareQueue();
    const first = await q.acquire('run', 'gpu', { holders: ['state'] });
    const again = await q.acquire('run', 'gpu', { holders: ['state'], timeoutMs: 50 });
    expect(again).toMatchObject({ id: first.id, reused: true });
    expect(q.status('gpu')[0]).toMatchObject({ inUse: 1, waiters: [] });
    expect(q.release(first.id)).toBe(true);
    expect(q.status('gpu')[0].inUse).toBe(0);
  });

  test('a subagent of the holder gets a grant inside its slot, released on its own', async () => {
    const q = new RoundRobinHardwareQueue();
    const outer = await q.acquire('chat', 'gpu', { holders: ['chat-agent'] });
    const inner = await q.acquire('chat', 'gpu', { holders: ['chat-agent', 'persona'], timeoutMs: 50 });
    expect(inner).toMatchObject({ nestedIn: outer.id, slots: 0, holder: 'persona' });
    expect(q.status('gpu')[0].inUse).toBe(1);
    expect(q.release(inner.id)).toBe(true);
    expect(q.getGrant(outer.id)).toBeDefined();
    // Released with the outer grant when the subagent forgets.
    const forgotten = await q.acquire('chat', 'gpu', { holders: ['chat-agent', 'persona'] });
    q.release(outer.id);
    expect(q.getGrant(forgotten.id)).toBeUndefined();
  });

  test('an agent takes over a grant its finished subagent left behind', async () => {
    const q = new RoundRobinHardwareQueue();
    const left = await q.acquire('chat', 'gpu', { holders: ['chat-agent', 'persona'] });
    const taken = await q.acquire('chat', 'gpu', { holders: ['chat-agent'], timeoutMs: 50 });
    expect(taken).toMatchObject({ id: left.id, reused: true, holder: 'chat-agent' });
    expect(q.status('gpu')[0].inUse).toBe(1);
  });

  test('parallel branches of one session still take turns', async () => {
    const q = new RoundRobinHardwareQueue();
    const a = await q.acquire('run', 'gpu', { holders: ['run-agent', 'branch-1'] });
    await expect(q.acquire('run', 'gpu', { holders: ['run-agent', 'branch-2'], timeoutMs: 20 }))
      .rejects.toBeInstanceOf(HardwareQueueTimeoutError);
    const b = q.acquire('run', 'gpu', { holders: ['run-agent', 'branch-2'] });
    q.release(a.id);
    expect((await b).holder).toBe('branch-2');
  });

  test('asking for more slots than the agent holds is refused, not queued behind itself', async () => {
    const q = new RoundRobinHardwareQueue();
    q.setCapacity('gpu', 2);
    await q.acquire('run', 'gpu', { holders: ['state'] });
    await expect(q.acquire('run', 'gpu', { holders: ['state'], slots: 2 })).rejects.toThrow(/already holds 1 slot/);
    expect(q.status('gpu')[0].waiters).toEqual([]);
  });

  test('through the tool, release by resource leaves a parallel branch its grant', async () => {
    const q = new RoundRobinHardwareQueue();
    setHardwareQueueProvider(q);
    try {
      const tool = createHardwareQueueTool();
      const as = (callers: string[], args: Record<string, unknown>) =>
        runWithSessionContext({ sessionId: 'run', kind: 'workflow' }, () => {
          const call = () => tool.executor(args);
          const nest = callers.reduceRight<() => Promise<string | ToolExecutionResult>>(
            (inner, id) => () => runAsToolCaller(id, inner), call);
          return nest().then((r) => JSON.parse(toolText(r)));
        });
      const held = await as(['run-agent', 'branch-1'], { action: 'acquire', resource: 'gpu' });
      const again = await as(['run-agent', 'branch-1'], { action: 'acquire', resource: 'gpu', timeout_seconds: 1 });
      expect(again).toMatchObject({ ok: true, grant: { id: held.grant.id } });
      expect(again.note).toMatch(/already held this grant/);
      expect(again.grant.reused).toBeUndefined();
      expect(await as(['run-agent', 'branch-2'], { action: 'release', resource: 'gpu' })).toMatchObject({ released: 0 });
      expect(q.getGrant(held.grant.id)).toBeDefined();
      expect(await as(['run-agent', 'branch-1'], { action: 'release', resource: 'gpu' })).toMatchObject({ released: 1 });
    } finally {
      setHardwareQueueProvider(undefined);
    }
  });
});
