import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { HardwareQueueStatus } from '@syndatis-agent/core/services';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { parseLspci, parseNvidiaSmi, readHardware, UsageRecorder } from '../../../../src/services/mesh/hardware.js';

const HOUR = 3_600_000;
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'syndatis-usage-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function recorder() {
  const state = { now: 1_800_000_000_000, busy: 0, total: 0, inUse: 0 };
  const make = () => new UsageRecorder({
    file: join(dir, 'usage.json'), now: () => state.now, cpuTimes: () => ({ busy: state.busy, total: state.total }),
    queues: () => [{ resource: 'gpu', capacity: 2, inUse: state.inUse, holders: [], waiters: [] } as unknown as HardwareQueueStatus],
  });
  let usage = make();
  return {
    state, get usage() { return usage; }, reopen() { usage.start(); usage.stop(); usage = make(); },
    run(hours: number, cpu: number, inUse: number) {
      state.inUse = inUse;
      for (let i = 0; i < hours * 240; i += 1) { state.now += 15_000; state.total += 100; state.busy += cpu * 100; usage.sample(); }
    },
  };
}

describe('hardware usage', () => {
  it('averages CPU load and queue occupation over each window', () => {
    const r = recorder();
    r.run(18, 0, 0);
    r.run(6, 0.8, 1);
    const usage = r.usage.averages();
    expect(usage['6h'].cpu).toBeCloseTo(0.8, 1);
    expect(usage['6h'].queues.gpu).toBeCloseTo(0.5, 1);
    expect(usage['24h'].cpu).toBeCloseTo(0.2, 1);
    expect(usage['24h'].queues.gpu).toBeCloseTo(0.125, 1);
    expect(usage['7d']).toMatchObject({ hoursMeasured: 24 });
  });

  it('keeps its record across a restart and forgets what is over a week old', () => {
    const r = recorder();
    r.run(2, 1, 2);
    r.reopen();
    expect(r.usage.averages()['6h']).toMatchObject({ cpu: 1, queues: { gpu: 1 } });
    r.state.now += 8 * 24 * HOUR;
    r.run(1, 0, 0);
    expect(r.usage.averages()['7d'].cpu).toBe(0);
  });

  it('reads as idle before anything was measured', () => {
    expect(recorder().usage.averages()['24h']).toEqual({ cpu: 0, queues: { gpu: 0 }, hoursMeasured: 0 });
  });
});

describe('hardware inventory', () => {
  it('names PCI devices and NVIDIA cards', () => {
    const devices = parseLspci('0000:c5:00.0 "Display controller" "Advanced Micro Devices, Inc. [AMD/ATI]" "Strix Halo [Radeon 8060S]" -rc1 "x" "y"');
    expect(devices.get('0000:c5:00.0')).toEqual({ kind: 'Display controller', name: 'AMD/ATI Radeon 8060S' });
    expect(parseNvidiaSmi('NVIDIA GeForce RTX 4090, 24564, 1024\n\n')).toEqual([{ name: 'NVIDIA GeForce RTX 4090', vramBytes: 24564 * 2 ** 20, vramUsedBytes: 2 ** 30 }]);
  });

  it('describes this machine without naming a path or the host', async () => {
    const hardware = await readHardware(recorder().usage, []);
    expect(hardware.cpus[0].threads).toBeGreaterThan(0);
    expect(hardware.memory.totalBytes).toBeGreaterThan(0);
    expect(JSON.stringify(hardware)).not.toMatch(/\/(home|dev|sys|media|mnt)\b/);
  });
});
