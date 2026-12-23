import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { runWithToolAbortSignal } from '../../src/lib/tool-abort.js';
import { createMeshTools, MESH_READ_TOOL_NAMES } from '../../src/plugins/builtin/mesh/index.js';
import { type MeshJobView, type MeshNode, type MeshProvider, setMeshProvider } from '../../src/services/mesh.js';
import { runWithWorkspaceScope } from '../../src/services/workspace/scope-context.js';

const view = (status = 'done') => ({
  instance: 'box', job: { id: 'mj_1', from: { id: 'x', name: 'me' }, command: 'true', resources: [], status, createdAt: '', outputBytes: 3, exitCode: 0 },
  output: 'out', offset: 0, nextOffset: 3,
}) as unknown as MeshJobView;
const usage = { cpu: 0.254, queues: { gpu: 0.5 }, hoursMeasured: 6.04 };
const node = {
  id: 'f'.repeat(32), name: 'box', version: '1', hops: 2, via: 'hub', offers: { knowledge: true, execution: 'ask', resources: ['gpu'] },
  hardware: {
    measuredAt: 't', platform: 'linux x64', cpus: [{ model: 'C', threads: 8 }], gpus: [{ name: 'G', vramBytes: 24 * 2 ** 30 }], npus: [],
    memory: { totalBytes: 64 * 2 ** 30, availableBytes: 2 ** 30 }, disks: [{ totalBytes: 2 ** 40, freeBytes: 2 ** 30 }],
    usage: { '6h': usage, '24h': usage, '7d': usage }, queues: { gpu: { capacity: 1, inUse: 1, waiting: 0 } },
  },
} as unknown as MeshNode;

let mesh: { [K in keyof MeshProvider]: ReturnType<typeof vi.fn> };
beforeEach(() => {
  mesh = {
    active: vi.fn(() => true), self: vi.fn(() => ({ id: 'x', name: 'me' })), nodes: vi.fn(() => [node]),
    catalog: vi.fn(async () => ({ topics: [{ type: 'library', topic: 'cmake', count: 2 }], projects: [] })),
    queryKnowledge: vi.fn(async () => [{ instance: 'box', articles: [{ id: 'e', type: 'library', topic: 'cmake', title: 'T', content: 'C', confidence: 'verified', tags: [], updatedAt: 'd' }] }]),
    fetchKnowledge: vi.fn(async () => ({ instance: 'box', received: 1, added: [{ id: 'n', title: 'T' }], duplicates: [], refused: [], withheld: 0, omitted: 0 })),
    startJob: vi.fn(async () => view('queued')), job: vi.fn(async () => view()), cancelJob: vi.fn(async () => view('cancelled')),
  };
  setMeshProvider(mesh as unknown as MeshProvider);
});
afterEach(() => setMeshProvider(undefined));

const call = async (name: string, args: Record<string, unknown> = {}) =>
  JSON.parse(await createMeshTools().find((t) => t.name === name)!.executor(args) as string) as Record<string, unknown>;

describe('mesh tools', () => {
  it('offers a read-only run the reading tools only', () => {
    expect(createMeshTools({ write: false }).map((t) => t.name)).toEqual([...MESH_READ_TOOL_NAMES]);
  });

  it('describes an instance in units an agent can compare', async () => {
    const { instances } = await call('mesh_status') as { instances: unknown[] };
    expect(instances).toMatchObject([{
      instance: 'box', through: 'hub', execution: expect.stringContaining('after its user allows'),
      hardware: { gpu: ['G, 24 GiB VRAM'], memoryGiB: { total: 64, available: 1 }, average: { '6h': { cpu: '25%', queues: { gpu: '50%' }, hoursMeasured: 6 } } },
    }]);
    expect(await call('mesh_status', { instance: 'nobody' })).toMatchObject({ ok: false });
  });

  it('asks a question, or lists what an instance shares', async () => {
    expect(await call('mesh_knowledge_query', { question: 'q' })).toMatchObject({ ok: true, answers: [{ instance: 'box', articles: [{ path: 'library/cmake', title: 'T' }] }] });
    expect(await call('mesh_knowledge_query', { instance: 'box' })).toMatchObject({ topics: [{ topic: 'cmake' }] });
    expect(await call('mesh_knowledge_query')).toMatchObject({ ok: false });
  });

  it('files fetched articles under the session\'s project unless told global', async () => {
    const scope = { projectId: 'p', taskId: 'p:t' };
    await runWithWorkspaceScope(scope, () => call('mesh_knowledge_fetch', { instance: 'box', topic: 'cmake' }));
    expect(mesh.fetchKnowledge.mock.calls[0][2]).toEqual({ scope: 'project', ...scope });
    await runWithWorkspaceScope(scope, () => call('mesh_knowledge_fetch', { instance: 'box', topic: 'cmake', scope: 'global' }));
    expect(mesh.fetchKnowledge.mock.calls[1][2]).toEqual({ scope: 'global' });
  });

  it('starts a command with its queues and files, and waits for it', async () => {
    const args = { instance: 'box', command: 'make', resources: ['gpu:2', 'cpu'], files: '{"a.txt":"x"}' };
    expect(await call('mesh_run', args)).toMatchObject({ ok: true, job: 'mj_1', status: 'done', output: 'out' });
    expect(mesh.startJob.mock.calls[0][1]).toMatchObject({ command: 'make', resources: [{ resource: 'gpu', slots: 2 }, { resource: 'cpu', slots: 1 }], files: { 'a.txt': 'x' } });
    expect(await call('mesh_run', { ...args, files: '[1]' })).toMatchObject({ ok: false });
  });

  it('names the job when the connection is lost after it started', async () => {
    mesh.job.mockRejectedValue(new Error('The connection to that instance was lost.'));
    const { error } = await call('mesh_run', { instance: 'box', command: 'make' });
    expect(error).toMatch(/lost\. .*mj_1.*mesh_job/);
    expect(mesh.cancelJob).not.toHaveBeenCalled();
  });

  it('cancels the command when the call is interrupted', async () => {
    const stop = new AbortController();
    mesh.job.mockImplementation(async () => { stop.abort(); throw new Error('The request was interrupted.'); });
    const result = await runWithToolAbortSignal(stop.signal, () => call('mesh_run', { instance: 'box', command: 'make' }));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('cancelled') });
    expect(mesh.cancelJob).toHaveBeenCalledWith('box', 'mj_1');
  });

  it('follows and cancels a job, and says when there is no mesh', async () => {
    expect(await call('mesh_job', { instance: 'box', job: 'mj_1', offset: 3 })).toMatchObject({ ok: true });
    expect(mesh.job.mock.calls[0][2]).toMatchObject({ waitSeconds: 0, offset: 3 });
    expect(await call('mesh_job', { instance: 'box', job: 'mj_1', cancel: true })).toMatchObject({ status: 'cancelled' });
    mesh.active.mockReturnValue(false);
    expect(await call('mesh_status')).toMatchObject({ ok: false, error: expect.stringContaining('not connected to a mesh') });
  });
});
