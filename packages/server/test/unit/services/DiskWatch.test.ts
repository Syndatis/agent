import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConnectionService, DEFAULT_DISK_CONFIG, type DiskConfig, type DiskUsage } from '@syndatis-agent/core/services';
import express from 'express';
import request from 'supertest';

import { createDiskRouter } from '../../../src/routes/diskRoutes.js';
import { errorHandler } from '../../../src/server/errorHandler.js';
import { DiskWatch, sessionManagerDiskRuns, type DiskCleanupRuns } from '../../../src/services/DiskWatch.js';
import { sessionManagerRuns } from '../../../src/services/KnowledgeConsolidation.js';

vi.mock('../../../src/routes/auth.js', () => ({ requireAuth: (_req: unknown, _res: unknown, next: () => void) => next() }));

const GB = 1e9;

function disk(freeGB: number, device = '64769', mount = '/'): DiskUsage {
  return { device, mount, paths: [mount], totalBytes: 1000 * GB, freeBytes: freeGB * GB, freePercent: freeGB / 10 };
}

function harness(options: { config?: Partial<DiskConfig>; disks?: DiskUsage[]; connection?: { id: string } | { error: string } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'disk-watch-'));
  const state = { disks: options.disks ?? [disk(30)], statuses: new Map<string, string>(), now: Date.parse('2026-11-09T12:00:00Z') };
  let next = 0;
  const runs: DiskCleanupRuns & { start: ReturnType<typeof vi.fn> } = {
    start: vi.fn(async () => {
      const id = `wf_${++next}`;
      state.statuses.set(id, 'running');
      return id;
    }),
    status: (id) => state.statuses.get(id) ?? 'gone',
    resolveConnection: async () => options.connection ?? { id: 'conn' },
  };
  const make = () => new DiskWatch({
    runs,
    stateFile: join(dir, 'disk-watch.json'),
    loadConfig: async () => ({ ...DEFAULT_DISK_CONFIG, ...options.config }),
    roots: async () => ['/'],
    measure: async () => state.disks,
    now: () => state.now,
    scheduled: false,
  });
  return { watch: make(), make, runs, state, close: () => rmSync(dir, { recursive: true, force: true }) };
}

describe('DiskWatch', () => {
  test('a disk below the threshold raises the alert and starts one cleanup for it', async () => {
    const h = harness();
    try {
      const status = await h.watch.check();
      expect(status.disks[0]).toMatchObject({ mount: '/', low: true });
      expect(h.runs.start).toHaveBeenCalledTimes(1);
      const run = h.runs.start.mock.calls[0][0];
      expect(run.title).toBe('Disk cleanup · / (3% free)');
      expect(run.disk).toMatchObject({ device: '64769', freeGB: 30, freePercent: 3, thresholdPercent: 5, targetFreePercent: 10 });
      expect(status.cleanups[0]).toMatchObject({ trigger: 'auto', sessionId: 'wf_1', status: 'running' });

      // One at a time, and not again while the last is recent.
      await h.watch.check();
      h.state.statuses.set('wf_1', 'completed');
      h.state.now += 30 * 60_000;
      await h.watch.check();
      expect(h.runs.start).toHaveBeenCalledTimes(1);
      h.state.now += 31 * 60_000;
      await h.watch.check();
      expect(h.runs.start).toHaveBeenCalledTimes(2);
    } finally { h.close(); }
  });

  test('a disk above the threshold, or a watch switched off, starts nothing', async () => {
    const fine = harness({ disks: [disk(80)] });
    const off = harness({ config: { enabled: false } });
    try {
      expect((await fine.watch.check()).disks[0].low).toBe(false);
      expect((await off.watch.check()).disks[0].low).toBe(false);
      expect(fine.runs.start).not.toHaveBeenCalled();
      expect(off.runs.start).not.toHaveBeenCalled();
    } finally { fine.close(); off.close(); }
  });

  test('a cleanup asked for by hand runs on a disk that is not low, but not beside another', async () => {
    const h = harness({ disks: [disk(80)] });
    try {
      const run = await h.watch.cleanupNow();
      expect(run).toMatchObject({ trigger: 'manual', sessionId: 'wf_1' });
      expect(h.runs.start.mock.calls[0][0].disk.targetFreePercent).toBe(13);
      await expect(h.watch.cleanupNow()).rejects.toThrow('already running');
    } finally { h.close(); }
  });

  test('"Clean up now" on a low disk starts one cleanup, also when asked twice at once', async () => {
    const h = harness();
    try {
      const [first, second] = await Promise.allSettled([h.watch.cleanupNow(), h.watch.cleanupNow()]);
      expect(h.runs.start).toHaveBeenCalledTimes(1);
      expect(first).toMatchObject({ status: 'fulfilled', value: { trigger: 'manual', sessionId: 'wf_1' } });
      expect(second).toMatchObject({ status: 'rejected', reason: expect.objectContaining({ message: expect.stringMatching(/already running/) }) });
      // A scheduled check meanwhile starts nothing beside it.
      await h.watch.check();
      expect(h.runs.start).toHaveBeenCalledTimes(1);
    } finally { h.close(); }
  });

  test('a check and "Clean up now" at the same moment start one cleanup between them', async () => {
    const h = harness();
    try {
      await Promise.allSettled([h.watch.check(), h.watch.cleanupNow()]);
      expect(h.runs.start).toHaveBeenCalledTimes(1);
    } finally { h.close(); }
  });

  test('a cleanup that cannot start says why, and its record survives a restart', async () => {
    const h = harness({ connection: { error: 'The connection is deactivated.' } });
    try {
      await h.watch.check();
      expect(h.runs.start).not.toHaveBeenCalled();
      const reopened = await h.make().status();
      expect(reopened.cleanups[0]).toMatchObject({ error: 'The connection is deactivated.', status: 'not started' });
    } finally { h.close(); }
  });
});

describe('/api/disk', () => {
  test('shows the disks, saves settings it accepts, refuses the rest, and starts a cleanup by hand', async () => {
    const h = harness({ disks: [disk(80)] });
    const saved: unknown[] = [];
    const app = express();
    app.use(express.json());
    app.use('/api/disk', createDiskRouter(h.watch, async (patch) => {
      if ((patch as { thresholdPercent?: number }).thresholdPercent === 90) throw new Error("Disk setting 'thresholdPercent' must be a number from 0.1 to 50.");
      if ((patch as { thresholdPercent?: number }).thresholdPercent === 7) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
      saved.push(patch);
      return { ...DEFAULT_DISK_CONFIG };
    }));
    app.use(errorHandler);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect((await request(app).post('/api/disk/check')).body.disks[0]).toMatchObject({ low: false });
      expect((await request(app).put('/api/disk/config').send({ thresholdPercent: 90 })).body).toEqual({ error: "Disk setting 'thresholdPercent' must be a number from 0.1 to 50." });
      // A setting it could not write is the server's failure, not the request's.
      expect((await request(app).put('/api/disk/config').send({ thresholdPercent: 7 })).status).toBe(507);
      expect((await request(app).put('/api/disk/config').send({ thresholdPercent: 8 })).status).toBe(200);
      expect(saved).toEqual([{ thresholdPercent: 8 }]);
      expect((await request(app).post('/api/disk/cleanup').send({})).status).toBe(201);
      expect((await request(app).post('/api/disk/cleanup').send({})).body).toEqual({ error: 'A disk cleanup is already running.' });
      expect((await request(app).post('/api/disk/cleanup').send({ device: 7 })).status).toBe(400);
    } finally { h.close(); }
  });
});

test('the consolidation pass refuses a CLI connection too', async () => {
  const get = vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id) => (
    id === 'cli' ? { id, name: 'Codex', provider: 'codex' } : { id, name: 'Text', provider: 'openai' }) as never);
  const runs = sessionManagerRuns({ createWorkflowSession: vi.fn(), getSession: () => null });
  expect(await runs.resolveConnection('cli')).toEqual({ error: "The connection 'Codex' runs a CLI and cannot run the consolidation workflow: pick a text connection." });
  expect(await runs.resolveConnection('text')).toEqual({ id: 'text' });
  get.mockRestore();
});

test('a cleanup is never started on a CLI connection: a workflow cannot run on one', async () => {
  const get = vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id) => (
    id === 'cli' ? { id, name: 'Claude', provider: 'claude-code' } : { id, name: 'Text', provider: 'openai' }) as never);
  const fallback = vi.spyOn(ConnectionService, 'getDefaultExecutorConnectionId').mockResolvedValue('text');
  const runs = sessionManagerDiskRuns({ createWorkflowSession: vi.fn(), getSession: () => null });
  expect(await runs.resolveConnection('cli')).toEqual({ error: "The connection 'Claude' runs a CLI and cannot run the cleanup workflow: pick a text connection." });
  expect(await runs.resolveConnection('text')).toEqual({ id: 'text' });
  expect(await runs.resolveConnection(undefined)).toEqual({ id: 'text' });
  get.mockRestore(); fallback.mockRestore();
});
