/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ view: vi.fn(), regroup: vi.fn(), area: vi.fn(), writeNote: vi.fn(), chat: vi.fn() }));
vi.mock('../../src/lib/api', async (original) => ({ ...(await original<object>()), researchMap: api }));

import ResearchMap from '../../src/components/ResearchMap';
import { ApiError } from '../../src/lib/api';
import { layoutAreas, radiusOf } from '../../src/lib/research-layout';

const area = (id: string, over = {}) => ({
  id, name: id.toUpperCase(), description: `about ${id}`, score: 1, topics: 3, entries: 9, sessions: 2, projects: [], topTopics: ['t1'], updatedAt: '2026-12-20T10:00:00Z', writingNote: false, ...over,
});
const view = (over = {}) => ({
  source: 'model', generatedAt: '2026-12-20T10:00:00Z', connection: 'Local', grouping: false, knowledge: { available: true },
  areas: [area('alpha'), area('beta', { score: 0.5 })], edges: [{ from: 'alpha', to: 'beta', how: 'feeds it', overlap: 0 }], unplaced: { topics: 0, sessions: 0 }, ...over,
});
const detail = (id: string, over = {}) => ({
  ...area(id), topicList: [{ name: 't1', entries: 3, updatedAt: '' }], directories: ['/work'], related: [{ id: 'beta', name: 'BETA', how: 'feeds it' }],
  sessionList: [{ id: 's1', title: 'Old session', kind: 'chat', projectId: 'p', projectName: 'P', updatedAt: '2026-12-20T10:00:00Z' }], ...over,
});

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  for (const mock of Object.values(api)) mock.mockReset();
  api.view.mockResolvedValue(view());
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('ResearchMap', () => {
  it('asks for a grouping once when there is none, and not after one failed', async () => {
    api.view.mockResolvedValue(view({ source: 'projects' }));
    api.regroup.mockResolvedValue(view({ source: 'projects', grouping: true }));
    const { unmount } = render(<ResearchMap onOpenSession={() => {}} />);
    await screen.findByText(/is grouping your topics/);
    expect(api.regroup).toHaveBeenCalledTimes(1);
    unmount();
    api.view.mockResolvedValue(view({ source: 'projects', error: 'no credit' }));
    render(<ResearchMap onOpenSession={() => {}} />);
    await screen.findByText(/no credit/);
    expect(api.regroup).toHaveBeenCalledTimes(1);
  });

  it('opens an area, has its note written when there is none, and shows it', async () => {
    api.area.mockResolvedValue(detail('alpha'));
    api.writeNote.mockResolvedValue(detail('alpha', { noteText: '## Where it stands\nDone.', note: { at: '2026-12-21T10:00:00Z', behind: false }, noteConnection: 'Local' }));
    const onOpen = vi.fn();
    render(<ResearchMap onOpenSession={onOpen} />);
    fireEvent.click(within(await screen.findByRole('list')).getByRole('button', { name: /ALPHA/ }));
    expect(await screen.findByText('Done.')).toBeTruthy();
    expect(api.writeNote).toHaveBeenCalledExactlyOnceWith('alpha');
    fireEvent.click(screen.getByRole('button', { name: 'Old session' }));
    expect(onOpen).toHaveBeenCalledWith('s1');
  });

  it('closes an area that a regrouping took off the map, its back step included, and keeps one it only failed to reach', async () => {
    render(<ResearchMap variant="screen" onOpenSession={() => {}} />);
    const alpha = async () => within(await screen.findByRole('list')).getByRole('button', { name: /ALPHA/ });
    api.area.mockRejectedValueOnce(new ApiError('Failed to reach server', 0));
    fireEvent.click(await alpha());
    expect((await screen.findByRole('alert')).textContent).toContain('Failed to reach server');
    fireEvent.click(screen.getByRole('button', { name: 'All areas' }));
    const before = await alpha();
    api.area.mockRejectedValueOnce(new ApiError("No area 'alpha' on the map.", 404));
    fireEvent.click(before);
    expect((await screen.findByRole('alert')).textContent).toContain('drawn afresh');
    await alpha();
    expect(window.history.state?.overlay).toBeUndefined();
  });

  it('starts one chat on every area ticked', async () => {
    api.chat.mockResolvedValue('sess_new');
    const onOpen = vi.fn();
    render(<ResearchMap onOpenSession={onOpen} />);
    for (const name of ['ALPHA', 'BETA']) fireEvent.click(await screen.findByLabelText(`Select ${name} in the list`));
    fireEvent.click(screen.getByRole('button', { name: 'Start a chat on 2 areas' }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('sess_new'));
    expect(api.chat).toHaveBeenCalledWith(['alpha', 'beta']);
  });
});

describe('the layout', () => {
  it('keeps circles apart, puts related ones nearer, and never moves by itself', () => {
    const nodes = Array.from({ length: 25 }, (_, i) => ({ id: `n${i}`, radius: radiusOf(25 - i, 25) }));
    const links = [{ from: 'n0', to: 'n24', strength: 1 }];
    const points = layoutAreas(nodes, links);
    const distance = (a: string, b: string) => Math.hypot(points.get(a)!.x - points.get(b)!.x, points.get(a)!.y - points.get(b)!.y);
    for (const a of nodes) for (const b of nodes) if (a.id < b.id) expect(distance(a.id, b.id)).toBeGreaterThan(a.radius + b.radius - 4);
    const loose = layoutAreas(nodes, []);
    expect(distance('n0', 'n24')).toBeLessThan(Math.hypot(loose.get('n0')!.x - loose.get('n24')!.x, loose.get('n0')!.y - loose.get('n24')!.y));
    expect(layoutAreas(nodes, links)).toEqual(points);
  });
});
