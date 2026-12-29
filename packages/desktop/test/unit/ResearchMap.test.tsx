/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ view: vi.fn(), regroup: vi.fn(), area: vi.fn(), writeNote: vi.fn(), split: vi.fn(), chat: vi.fn() }));
const connections = vi.hoisted(() => ({ getConnections: vi.fn(), getDefaultConnectionId: vi.fn() }));
vi.mock('../../src/lib/api', async (original) => ({ ...(await original<object>()), ...connections, researchMap: api }));

import ResearchMap from '../../src/components/ResearchMap';
import { ApiError } from '../../src/lib/api';
import { layoutAreas, packInside, radiusOf } from '../../src/lib/research-layout';
import { areaPick, groupPicked, togglePick } from '../../src/lib/research-selection';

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

const divided = (over = {}) => area('alpha', {
  canSplit: true, splitting: false, loose: { topics: 1, sessions: 2 }, subgroupEdges: [], subgroups: [area('alpha.left', { name: 'LEFT' }), area('alpha.right', { name: 'RIGHT' })], ...over,
});

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  for (const mock of Object.values(api)) mock.mockReset();
  api.view.mockResolvedValue(view());
  connections.getConnections.mockResolvedValue([
    { id: 'local', name: 'Local', provider: 'openai-compatible' }, { id: 'cli', name: 'Claude', provider: 'claude-code' }, { id: 'off', name: 'Retired', provider: 'openai', active: false },
  ]);
  connections.getDefaultConnectionId.mockResolvedValue('local');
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

  it('opens one chat about whatever is ticked, on the connection chosen, which it remembers', async () => {
    api.view.mockResolvedValue(view({ areas: [divided(), area('beta', { score: 0.5 })] }));
    api.area.mockResolvedValue(detail('alpha', { noteText: 'Known.' }));
    api.chat.mockResolvedValue('sess_new');
    const onOpen = vi.fn();
    const { unmount } = render(<ResearchMap onOpenSession={onOpen} />);
    fireEvent.click(await screen.findByLabelText('Select BETA in the list'));
    fireEvent.click(within(screen.getByRole('list')).getByRole('button', { name: /ALPHA/ }));
    fireEvent.click(await screen.findByLabelText('Select RIGHT in the list'));
    const bar = within(screen.getByRole('region', { name: 'Selection' }));
    expect(bar.getAllByTitle('Remove from the selection').map((chip) => chip.textContent)).toEqual(['BETA ×', 'ALPHA › RIGHT ×']);
    await bar.findByRole('option', { name: 'Claude' });
    expect(bar.getAllByRole('option').map((option) => option.textContent)).toEqual(['Default · Local', 'Local', 'Claude']);
    fireEvent.click(bar.getByRole('button', { name: 'Open chat about selection' }));
    await waitFor(() => expect(onOpen).toHaveBeenCalledWith('sess_new'));
    expect(api.chat).toHaveBeenLastCalledWith(['beta', 'alpha.right'], undefined);
    fireEvent.change(bar.getByRole('combobox'), { target: { value: 'cli' } });
    unmount();

    render(<ResearchMap onOpenSession={onOpen} />);
    fireEvent.click(await screen.findByLabelText('Select BETA in the list'));
    await waitFor(() => expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('cli'));
    fireEvent.click(screen.getByRole('button', { name: 'Open chat about selection' }));
    await waitFor(() => expect(api.chat).toHaveBeenLastCalledWith(['beta'], 'cli'));
  });

  it('has an opened area divided once, and leaves a failure to the user', async () => {
    const undivided = (over = {}) => view({ areas: [divided({ subgroups: [], ...over })], edges: [] });
    api.view.mockResolvedValue(undivided());
    api.area.mockResolvedValue(detail('alpha', { noteText: 'Known.' }));
    api.split.mockResolvedValue(undivided({ splitError: 'no credit' }));
    render(<ResearchMap onOpenSession={() => {}} />);
    const openAlpha = async () => fireEvent.click(within(await screen.findByRole('list')).getByRole('button', { name: /ALPHA/ }));
    await openAlpha();
    expect((await screen.findByRole('alert')).textContent).toContain('no credit');
    fireEvent.click(screen.getByRole('button', { name: 'All areas' }));
    await openAlpha();
    expect(api.split).toHaveBeenCalledExactlyOnceWith('alpha');
    api.split.mockResolvedValue(view({ areas: [divided()], edges: [] }));
    fireEvent.click(await screen.findByRole('button', { name: 'Find subgroups' }));
    expect(await screen.findByRole('button', { name: 'LEFT' })).toBeTruthy();
    expect(screen.getByText(/1 topic and 2 sessions in none of them/)).toBeTruthy();
  });

  it('shows the map of a server that knows no subgroups', async () => {
    api.area.mockResolvedValue(detail('alpha', { noteText: 'Known.' }));
    render(<ResearchMap onOpenSession={() => {}} />);
    fireEvent.click(within(await screen.findByRole('list')).getByRole('button', { name: /ALPHA/ }));
    expect(await screen.findByText('Known.')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Subgroups' })).toBeNull();
    expect(api.split).not.toHaveBeenCalled();
  });

  it('on the phone, back leaves a subgroup for its area, then the area for the map', async () => {
    api.view.mockResolvedValue(view({ areas: [divided(), area('beta')] }));
    api.area.mockImplementation(async (id: string) => detail(id, { name: id === 'alpha' ? 'ALPHA' : 'LEFT', noteText: 'Known.' }));
    render(<ResearchMap variant="screen" onOpenSession={() => {}} />);
    fireEvent.click(within(await screen.findByRole('list')).getByRole('button', { name: /ALPHA/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'LEFT' }));
    await screen.findByRole('heading', { name: 'LEFT' });
    window.history.back();
    await screen.findByRole('heading', { name: 'ALPHA' });
    expect(window.history.state?.overlay).toBe(true);
    window.history.back();
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'ALPHA' })).toBeNull());
    expect(window.history.state?.overlay).toBeUndefined();
  });
});

describe('the selection', () => {
  const areas = [{ id: 'a', subgroups: [{ id: 'a.1' }, { id: 'a.2' }, { id: 'a.3' }] }, { id: 'b' }];
  const [a] = areas;

  it('takes an area in place of its subgroups, and gives them back when one is taken out', () => {
    let picked = togglePick(togglePick([], 'a.1', areas), 'b', areas);
    expect([areaPick(picked, a), groupPicked(picked, a, 'a.1'), groupPicked(picked, a, 'a.2')]).toEqual(['some', true, false]);
    picked = togglePick(picked, 'a', areas);
    expect(picked).toEqual(['b', 'a']);
    expect([areaPick(picked, a), groupPicked(picked, a, 'a.2')]).toEqual(['all', true]);
    picked = togglePick(picked, 'a.2', areas);
    expect(picked).toEqual(['b', 'a.1', 'a.3']);
    expect(togglePick(togglePick(togglePick(picked, 'a.1', areas), 'a.3', areas), 'b', areas)).toEqual([]);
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

  it('keeps subgroups inside their area and off each other', () => {
    for (const count of [1, 2, 3, 6, 10]) {
      const spots = [...packInside(Array.from({ length: count }, (_, i) => ({ id: `g${i}`, score: 2 / (i + 1) })), [{ from: 'g0', to: 'g1', strength: 1 }], 100).values()];
      expect(spots).toHaveLength(count);
      spots.forEach((spot, i) => {
        expect(Math.hypot(spot.x, spot.y) + spot.radius).toBeLessThan(97);
        for (const other of spots.slice(i + 1)) expect(Math.hypot(spot.x - other.x, spot.y - other.y)).toBeGreaterThan(spot.radius + other.radius - 1);
      });
    }
  });
});
