import { describe, expect, test } from 'vitest';

import type { ToolExecutionResult } from '../../src/classes/LLMExecutor.js';
import { runWithSessionContext } from '../../src/lib/session-context.js';
import { createHardwareQueuePlugin, createHardwareQueueTool } from '../../src/plugins/builtin/hardware-queue/index.js';
import {
  DEFAULT_ACQUIRE_TIMEOUT_MS,
  HardwareQueueTimeoutError,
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

  test('a timed-out wait rejects with HardwareQueueTimeoutError carrying the position', async () => {
    const q = new RoundRobinHardwareQueue();
    await q.acquire('A', 'gpu');
    const b1 = q.acquire('B', 'gpu', { timeoutMs: 20 });
    const b2 = q.acquire('B', 'gpu', { timeoutMs: 20 });
    await expect(b1).rejects.toBeInstanceOf(HardwareQueueTimeoutError);
    await expect(b1).rejects.toMatchObject({ position: 1, resource: 'gpu' });
    // The second waiter is still queued at position 1 after the first left.
    expect(q.status('gpu')[0].waiters.map((w) => w.position)).toEqual([1]);
    q.releaseSession('A');
    await b2;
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
      expect(out).toMatchObject({ ok: false, stillQueued: true, position: 0 });
      expect(q.status('gpu')[0]).toMatchObject({ inUse: 1, waiters: [] });
    } finally {
      setHardwareQueueProvider(undefined);
    }
  });

  test('tells the agent to take the GPU before a benchmark', () => {
    expect(createHardwareQueueTool().description).toMatch(/BEFORE running anything that uses the GPU/);
    // The NPU has its own queue: an NPU run waited behind a six-trial GPU campaign.
    expect(createHardwareQueueTool().description).toContain('acquire "npu" for it, not "gpu"');
    // A session queued six minutes behind a GPU benchmark for jsdom tests,
    // reading "a test suite" as every test suite.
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
