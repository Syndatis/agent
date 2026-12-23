/**
 * @vitest-environment jsdom
 */
import type { MeshStatus } from '@syndatis-agent/api-client';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  listProjects: vi.fn(),
  mesh: Object.fromEntries(['status', 'saveSettings', 'addPeer', 'updatePeer', 'reconnectPeer', 'removePeer', 'updateNode', 'catalog', 'query', 'fetch', 'startJob', 'job', 'cancelJob', 'localJob', 'cancelLocalJob']
    .map((name) => [name, vi.fn()])),
}));
vi.mock('../../src/lib/api', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/lib/api')>()), ...api }));

import MeshPanel from '../../src/components/MeshPanel';
import { hasSession } from '../../src/components/PermissionApprovals';

const usage = { cpu: 0.42, queues: { gpu: 0.75 }, hoursMeasured: 6 };
const node = {
  id: 'n1', name: 'workstation', version: '1.0', hops: 2, via: 'hub', offers: { knowledge: true, execution: 'ask' as const, resources: ['gpu', 'cpu'] },
  hardware: {
    measuredAt: '2026-12-22T10:00:00Z', platform: 'linux x64', cpus: [{ model: 'Big CPU', threads: 64 }], gpus: [{ name: 'Big GPU', vramBytes: 24 * 2 ** 30 }], npus: [],
    memory: { totalBytes: 2 ** 36, availableBytes: 2 ** 35 }, disks: [{ totalBytes: 2 ** 40, freeBytes: 2 ** 39 }],
    usage: { '6h': usage, '24h': { ...usage, cpu: 0.2 }, '7d': { ...usage, cpu: 0.1 } }, queues: { gpu: { capacity: 1, inUse: 1, waiting: 2 } },
  },
};
const status = (over: Partial<MeshStatus> = {}): MeshStatus => ({
  enabled: true, self: { id: 'me', name: 'laptop', customName: '', defaultName: 'laptop' },
  sharing: { knowledge: true, projects: [], hardware: true, execution: 'ask', resources: ['gpu'] },
  peers: [{ id: 'p1', url: 'http://hub:4040', enabled: true, state: 'connected', nodeId: 'h', nodeName: 'hub' }], inbound: [], nodes: [node], nodeSettings: {}, jobs: [], ...over,
});
const job = (state: string, extra = {}) => ({ instance: 'workstation', job: { id: 'j', from: { id: 'me', name: 'laptop' }, command: 'x', resources: [], status: state, createdAt: '2026-12-22T10:00:00Z', outputBytes: 0, ...extra }, output: '', offset: 0, nextOffset: 0 });

beforeEach(() => { api.listProjects.mockResolvedValue([{ id: 'p', name: 'Engine', tasks: [] }]); api.mesh.status.mockResolvedValue(status()); api.mesh.catalog.mockResolvedValue({ topics: [{ type: 'library', topic: 'cmake', count: 3 }], projects: [] }); });
afterEach(() => { cleanup(); vi.resetAllMocks(); });

describe('MeshPanel', () => {
  it('shows an instance behind another, with its hardware and use', async () => {
    render(<MeshPanel onClose={vi.fn()} />);
    const card = await screen.findByRole('article', { name: 'workstation' });
    for (const text of ['through hub, 2 hops', 'Big CPU, 64 threads', 'Big GPU, 24 GiB VRAM', '42%', '75%', '1 of 1 in use, 2 waiting']) expect(card.textContent).toContain(text);
  });

  it('connects with an address and a key, and says why one is refused', async () => {
    render(<MeshPanel onClose={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText('Address of the other instance'), { target: { value: 'box:4040' } });
    fireEvent.change(screen.getByLabelText('API key it issued'), { target: { value: 'secret' } });
    api.mesh.addPeer.mockResolvedValue({});
    api.mesh.status.mockResolvedValue(status({ peers: [{ id: 'p2', url: 'http://box:4040', enabled: true, state: 'refused', error: 'The other instance did not accept the API key.' }] }));
    fireEvent.click(within(screen.getByRole('region', { name: 'Connections' })).getByRole('button', { name: 'Connect' }));
    expect(await screen.findByText('The other instance did not accept the API key.')).toBeTruthy();
    expect(api.mesh.addPeer).toHaveBeenCalledWith({ url: 'box:4040', apiKey: 'secret' });
    fireEvent.click(screen.getByRole('button', { name: 'Change key' }));
    fireEvent.change(screen.getByLabelText('New API key'), { target: { value: 'right' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save key' }));
    await waitFor(() => expect(api.mesh.updatePeer).toHaveBeenCalledWith('p2', { apiKey: 'right' }));
  });

  it('copies a topic into the chosen project and reports the outcome', async () => {
    api.mesh.fetch.mockResolvedValue({ instance: 'workstation', received: 2, added: [{ id: 'a', title: 'A' }], duplicates: [], refused: [{ title: 'B', reason: 'It is incomplete.' }], withheld: 1, omitted: 0 });
    render(<MeshPanel onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Knowledge' }));
    fireEvent.change(await screen.findByLabelText('Copy a topic or project into'), { target: { value: 'p' } });
    fireEvent.click(screen.getByRole('button', { name: 'cmake (3)' }));
    expect(await screen.findByText(/1 added, 0 already on file, 1 refused, 1 withheld by workstation/)).toBeTruthy();
    expect(api.mesh.fetch).toHaveBeenCalledWith('n1', { topic: 'cmake' }, 'p');
  });

  it('runs a command with the queues ticked and follows it to its end', async () => {
    api.mesh.startJob.mockResolvedValue(job('awaiting-approval'));
    api.mesh.job.mockResolvedValueOnce(job('running')).mockResolvedValue({ ...job('done', { exitCode: 0 }), output: 'built' });
    render(<MeshPanel onClose={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Run a command' }));
    fireEvent.change(screen.getByLabelText(/^Command, run by sh/), { target: { value: 'make' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'gpu' }));
    fireEvent.click(screen.getByRole('button', { name: 'Run' }));
    expect(await screen.findByText('built')).toBeTruthy();
    expect(api.mesh.startJob).toHaveBeenCalledWith('n1', { command: 'make', resources: [{ resource: 'gpu' }] });
  });

  it('settles what the others may do', async () => {
    api.mesh.saveSettings.mockResolvedValue({});
    render(<MeshPanel onClose={vi.fn()} />);
    fireEvent.change(await screen.findByLabelText('Commands from others'), { target: { value: 'off' } });
    await waitFor(() => expect(api.mesh.saveSettings).toHaveBeenCalledWith({ sharing: { execution: 'off' } }));
    fireEvent.change(screen.getByLabelText('Its commands here'), { target: { value: 'allow' } });
    await waitFor(() => expect(api.mesh.updateNode).toHaveBeenCalledWith('n1', { execution: 'allow' }));
  });

  it('shows why the panel is empty when the server cannot be asked', async () => {
    api.mesh.status.mockRejectedValue(new Error('Not found'));
    render(<MeshPanel onClose={vi.fn()} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Not found');
  });
});

it('knows an approval no session stands behind', () => {
  expect(hasSession({ sessionId: 'mesh:abc' })).toBe(false);
  expect(hasSession({ sessionId: 'sess_1' })).toBe(true);
});
