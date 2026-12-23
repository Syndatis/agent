import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type MeshExecutionMode, MESH_JOB_FINAL, RoundRobinHardwareQueue } from '@syndatis-agent/core/services';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { jobEnvironment, MeshJobs } from '../../../../src/services/mesh/jobs.js';

const A = { id: 'a'.repeat(32), name: 'a' };
const B = { id: 'b'.repeat(32), name: 'b' };
let root: string;
let queue: RoundRobinHardwareQueue;
let mode: MeshExecutionMode;
let authorize: ReturnType<typeof vi.fn>;
let jobs: MeshJobs;
const create = () => new MeshJobs({ root, queue: () => queue, permissions: { authorize: authorize as never }, policy: () => ({ mode, resources: ['gpu', 'cpu'] }) });
const end = (id: string) => vi.waitFor(async () => { const view = await jobs.view(id); expect(MESH_JOB_FINAL.has(view.job.status)).toBe(true); return view; }, { timeout: 8_000 });

beforeEach(() => {
  root = join(mkdtempSync(join(tmpdir(), 'syndatis-mesh-jobs-')), 'jobs');
  queue = new RoundRobinHardwareQueue();
  mode = 'allow';
  authorize = vi.fn(async () => ({ allowed: true }));
  jobs = create();
});
afterEach(async () => { await jobs.stop(); rmSync(join(root, '..'), { recursive: true, force: true }); });

describe('commands from other instances', () => {
  it('reports the exit code and the output, by offset too', async () => {
    const { id } = await jobs.start(A, { command: 'printf 12345; printf err >&2; exit 3' });
    const view = await end(id);
    expect(view.job).toMatchObject({ status: 'failed', exitCode: 3 });
    expect([...view.output].sort().join('')).toBe('12345err');
    expect(await jobs.view(id, { offset: 6 })).toMatchObject({ offset: 6, nextOffset: 8 });
  });

  it('checks the command as a shell call, and asks only in that mode', async () => {
    await end((await jobs.start(A, { command: 'true' })).id);
    expect(authorize.mock.calls[0][0]).toMatchObject({ name: 'shell_exec', arguments: { command: 'true' } });
    expect(authorize.mock.calls[0][1]).toMatchObject({ id: `mesh:${A.id}` });
    expect(authorize.mock.calls[0][1].ask).toBeUndefined();
    mode = 'ask';
    await end((await jobs.start(A, { command: 'true' })).id);
    expect(authorize.mock.calls[1][1].ask).toContain('only when you allow it');
  });

  it('runs nothing the user refused, and nothing at all when turned off', async () => {
    authorize.mockResolvedValue({ allowed: false, reason: 'no' });
    const { id } = await jobs.start(A, { command: 'echo ran > ran' });
    expect((await end(id)).job).toMatchObject({ status: 'denied', note: 'no' });
    expect(existsSync(join(root, id, 'work', 'ran'))).toBe(false);
    mode = 'off';
    await expect(jobs.start(A, { command: 'true' })).rejects.toThrow('does not run commands');
  });

  it('waits for the hardware it named, holds it while it runs, and gives it back', async () => {
    const held = await queue.acquire('local', 'gpu');
    const { id } = await jobs.start(A, { command: 'echo go; sleep 0.3', resources: [{ resource: 'gpu' }] });
    await vi.waitFor(async () => expect((await jobs.view(id)).job).toMatchObject({ status: 'queued', note: "Waiting for 'gpu'." }));
    queue.release(held.id);
    await vi.waitFor(async () => expect((await jobs.view(id)).job.status).toBe('running'));
    expect(queue.status().find((r) => r.resource === 'gpu')).toMatchObject({ inUse: 1, holders: [{ sessionId: `mesh:${A.id}` }] });
    expect((await end(id)).job.status).toBe('done');
    await vi.waitFor(() => expect(queue.status().find((r) => r.resource === 'gpu')?.inUse ?? 0).toBe(0));
  });

  it('refuses hardware it does not offer or does not have', async () => {
    await expect(jobs.start(A, { command: 'true', resources: [{ resource: 'fpga' }] })).rejects.toThrow("does not offer 'fpga'");
    await expect(jobs.start(A, { command: 'true', resources: [{ resource: 'gpu', slots: 5 }] })).rejects.toThrow('slot(s)');
  });

  it('cancels a waiting and a running command', async () => {
    await queue.acquire('local', 'gpu');
    const waiting = await jobs.start(A, { command: 'true', resources: [{ resource: 'gpu' }] });
    const running = await jobs.start(A, { command: 'sleep 60' });
    await vi.waitFor(async () => expect((await jobs.view(running.id)).job.status).toBe('running'));
    jobs.cancel(waiting.id, A.id);
    jobs.cancel(running.id, A.id);
    for (const { id } of [waiting, running]) expect((await end(id)).job.status).toBe('cancelled');
    expect(queue.status().find((r) => r.resource === 'gpu')).toMatchObject({ inUse: 1, waiters: [] });
  });

  it('stops a command at its time limit', async () => {
    const { id } = await jobs.start(A, { command: 'sleep 60', timeoutSeconds: 1 });
    expect((await end(id)).job).toMatchObject({ status: 'failed', note: 'Stopped after 1 seconds.' });
  });

  it("keeps one instance's commands from another", async () => {
    const { id } = await jobs.start(A, { command: 'true' });
    await expect(jobs.view(id, { node: B.id })).rejects.toMatchObject({ status: 404 });
    expect(() => jobs.cancel(id, B.id)).toThrow('No job');
  });

  it.each(['../x', '/etc/x', 'a/../../x', '.', ''])('refuses the file name %j', async (name) => {
    await expect(jobs.start(A, { command: 'true', files: { [name]: 'x' } })).rejects.toMatchObject({ status: 400 });
  });

  it('gives a command none of the server\'s secrets, and no GPU it did not ask for', async () => {
    const env = { PATH: '/bin', HOME: '/h', SESSION_SECRET: 's', SIDECAR_AUTH_TOKEN: 't', OPENAI_API_KEY: 'k', HF_TOKEN: 'h', HF_HOME: '/m' };
    const without = jobEnvironment(env, '/w', { id: 'j', resources: [] });
    expect(without).toMatchObject({ PATH: '/bin', HOME: '/h', HF_HOME: '/m', TMPDIR: '/w', CUDA_VISIBLE_DEVICES: '' });
    expect(Object.keys(without).filter((name) => /SECRET|TOKEN|KEY/.test(name))).toEqual([]);
    expect(jobEnvironment(env, '/w', { id: 'j', resources: [{ resource: 'gpu', slots: 1 }] })).not.toHaveProperty('CUDA_VISIBLE_DEVICES');
    process.env.MESH_TEST_SECRET = 'leaked';
    const { id } = await jobs.start(A, { command: 'env' }).finally(() => { delete process.env.MESH_TEST_SECRET; });
    expect((await end(id)).output).not.toContain('leaked');
  });

  it('answers a waiting view as soon as the command ends', async () => {
    const { id } = await jobs.start(A, { command: 'sleep 0.2' });
    const before = Date.now();
    expect((await jobs.view(id, { waitMs: 20_000 })).job.status).toBe('done');
    expect(Date.now() - before).toBeLessThan(5_000);
  });

  it('marks what a stopped server left unfinished', async () => {
    const { id } = await jobs.start(A, { command: 'sleep 60' });
    await vi.waitFor(async () => expect((await jobs.view(id)).job.status).toBe('running'));
    await jobs.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));
    jobs = create();
    await jobs.load();
    expect((await jobs.view(id)).job.status).toBe('interrupted');
  });
});
