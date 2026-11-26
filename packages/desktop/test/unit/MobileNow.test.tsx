/**
 * @vitest-environment jsdom
 *
 * The phone's home: how many tasks run, need the user or are paused; a card
 * per task with Status / Pause / Resume; the status report in a sheet; a
 * resume with a note (dictated or typed); the timeline. And how Settings
 * words the dictation in use.
 */
import type { DashboardData } from '@syndatis-agent/session-view';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  listRecentDeliverables: vi.fn(async () => ({
    folders: [{ directory: '/work/repo', projectId: 'llama', sessionId: 'r1', count: 1, folderHref: '', folderUrl: '' }],
    entries: [{ path: 'bench.html', isDir: false, size: 2048, modified: new Date().toISOString(), href: '/api/deliverables/r1/tok/bench.html', url: '', directory: '/work/repo', projectId: 'llama', sessionId: 'r1' }],
  })),
  deliverableUrl: vi.fn(async (href: string) => `http://srv${href}`),
}));

import type { CompletionNotifications } from '../../src/lib/useCompletionNotifications';
import type { DashboardState } from '../../src/lib/useDashboard';
import { MobileNow } from '../../src/mobile/MobileNow';
import { describeSpeech } from '../../src/mobile/MobileSettings';

const NOW = Date.now();
const ago = (minutes: number) => new Date(NOW - minutes * 60_000).toISOString();

function data(): DashboardData {
  return {
    generatedAt: ago(0),
    projects: [{ id: 'llama', name: 'Llama', tasks: [{ id: 'llama:default', name: 'Default' }, { id: 'llama:mtp', name: 'MTP' }] }],
    running: [
      { id: 'r1', title: 'GLM profiling', kind: 'chat', projectId: 'llama', taskId: 'llama:mtp', status: 'running', state: 'running', lastActivityAt: ago(3), summary: '**Measuring** the deep prompt', active: [{ id: 's1', title: 'Wide MTP run', kind: 'codex', status: 'running', updatedAt: ago(1) }], goal: { text: 'Ship MTP', state: 'on' } },
      { id: 'r2', title: 'Approve the push', kind: 'chat', projectId: 'llama', taskId: 'llama:default', status: 'waiting-input', state: 'needs-input', lastActivityAt: ago(1), summary: '', active: [] },
    ],
    paused: [{
      id: 'p1', title: 'Decode benchmark', kind: 'chat', projectId: 'llama', taskId: 'llama:default', status: 'interrupted', state: 'paused', lastActivityAt: ago(30), summary: '', active: [],
      pause: { sessionId: 'p1', title: 'Decode benchmark', kind: 'chat', projectId: 'llama', taskId: 'llama:default', pausedAt: ago(30), reason: 'restart', stopped: [{ id: 'x', title: 'GSM8K', kind: 'codex', status: 'stopped', updatedAt: ago(31) }] },
    }],
    timeline: { from: NOW - 86_400_000, to: NOW, bucketMs: 300_000, lanes: [{ projectId: 'llama', name: 'Llama', pushes: [], rows: [{ id: 'r1', title: 'GLM profiling', kind: 'chat', projectId: 'llama', taskId: 'llama:mtp', state: 'running', spans: [[NOW - 3_600_000, NOW]], lastActivityAt: NOW }] }] },
  };
}

function dashboard(over: Partial<DashboardState> = {}): DashboardState {
  return {
    data: data(),
    error: '',
    hours: 24,
    setHours: vi.fn(),
    refresh: vi.fn(async () => {}),
    busy: {},
    actionError: {},
    reports: {},
    askStatus: vi.fn(async () => {}),
    pause: vi.fn(async () => {}),
    resume: vi.fn(async () => true),
    ...over,
  };
}

afterEach(cleanup);

const card = (title: string) => screen.getAllByTestId('task-card').find((c) => c.textContent?.includes(title)) as HTMLElement;

describe('MobileNow', () => {
  it('counts what runs, needs the user and is paused, and shows each task', () => {
    const open = vi.fn();
    render(<MobileNow dashboard={dashboard()} onOpenSession={open} onNew={vi.fn()} />);
    const stats = screen.getAllByRole('button').filter((b) => /Running|Need you|Paused/.test(b.textContent ?? '') && /^\d/.test(b.textContent ?? ''));
    expect(stats.map((b) => b.textContent)).toEqual(['1Running', '1Need you', '1Paused']);
    expect(screen.getByRole('heading', { name: 'Needs you' })).toBeTruthy();

    const glm = card('GLM profiling');
    expect(within(glm).getByText('Llama · MTP')).toBeTruthy();
    expect(within(glm).getByText('Goal · on')).toBeTruthy();
    expect(within(glm).getByText('Measuring the deep prompt')).toBeTruthy();
    fireEvent.click(within(glm).getByRole('button', { name: /Wide MTP run/ }));
    expect(open).toHaveBeenCalledWith('s1');
    fireEvent.click(within(glm).getByText('GLM profiling'));
    expect(open).toHaveBeenLastCalledWith('r1');

    expect(within(card('Decode benchmark')).getByText(/by a server restart · stopped 1 under it/)).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Timeline' })).toBeTruthy();
  });

  it('pauses, resumes, and resumes with a note', async () => {
    const d = dashboard();
    render(<MobileNow dashboard={d} onOpenSession={vi.fn()} onNew={vi.fn()} />);
    fireEvent.click(within(card('GLM profiling')).getByRole('button', { name: /Pause/ }));
    expect(d.pause).toHaveBeenCalledWith('r1');
    fireEvent.click(within(card('Decode benchmark')).getByRole('button', { name: /^Resume/ }));
    expect(d.resume).toHaveBeenCalledWith('p1');

    fireEvent.click(within(card('Decode benchmark')).getByRole('button', { name: 'Note…' }));
    const sheet = screen.getByRole('dialog', { name: 'Resume · Decode benchmark' });
    fireEvent.change(within(sheet).getByLabelText('Note for the task'), { target: { value: 'Skip the long pools.' } });
    fireEvent.click(within(sheet).getByRole('button', { name: /Resume/ }));
    await waitFor(() => expect(d.resume).toHaveBeenLastCalledWith('p1', 'Skip the long pools.'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('asks for a status report and shows it in a sheet', () => {
    const report = { text: '- Waiting on **CI**.', generatedAt: ago(0), connection: 'DS Flash' };
    const d = dashboard({ reports: { r1: report } });
    render(<MobileNow dashboard={d} onOpenSession={vi.fn()} onNew={vi.fn()} />);
    fireEvent.click(within(card('GLM profiling')).getByRole('button', { name: /Status/ }));
    expect(d.askStatus).toHaveBeenCalledWith('r1');
    const sheet = screen.getByRole('dialog', { name: 'Status · GLM profiling' });
    expect(within(sheet).getByText('CI')).toBeTruthy();
    expect(within(sheet).getByText(/^DS Flash/)).toBeTruthy();
  });

  it("closes a sheet on Android's back rather than leaving the screen", async () => {
    render(<MobileNow dashboard={dashboard()} onOpenSession={vi.fn()} onNew={vi.fn()} />);
    fireEvent.click(within(card('GLM profiling')).getByRole('button', { name: /Status/ }));
    expect(screen.getByRole('dialog', { name: 'Status · GLM profiling' })).toBeTruthy();
    window.dispatchEvent(new PopStateEvent('popstate'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('says when nothing runs, and when the server cannot be reached', () => {
    const quiet = data();
    quiet.running = [];
    quiet.paused = [];
    render(<MobileNow dashboard={dashboard({ data: quiet, error: 'Failed to fetch' })} onOpenSession={vi.fn()} onNew={vi.fn()} />);
    expect(screen.getByText('All quiet')).toBeTruthy();
    expect(screen.getByRole('alert').textContent).toContain('Failed to fetch');
  });
});

describe('dictation, in Settings', () => {
  const backend = (kind: 'native' | 'web' | 'none') => ({ kind }) as never;
  it('says how recognition runs, or why it does not', () => {
    expect(describeSpeech(backend('native'), { available: true, onDevice: true, mode: 'on-device' })).toEqual({ ok: true, text: 'On-device recognition. Nothing you say leaves the phone.' });
    expect(describeSpeech(backend('native'), { available: true, mode: 'offline' }).text).toMatch(/^Offline recognition/);
    expect(describeSpeech(backend('web'), { available: true, mode: 'browser-local' }).text).toMatch(/^On-device recognition in this browser/);
    expect(describeSpeech(backend('web'), { available: false, downloading: true })).toEqual({ ok: false, text: 'The speech model is downloading…' });
    expect(describeSpeech(backend('none'), { available: false }).text).toBe('Dictation is off.');
  });

  it('lists sessions that finished unread: opens one, dismisses one, marks all read', () => {
    const rows = [
      { id: 'f1', title: 'Wide MTP run', kind: 'codex', finishedAt: ago(2), error: false },
      { id: 'f2', title: 'Broken build', kind: 'chat', finishedAt: ago(5), error: true },
      { id: 'f3', title: 'Third', kind: 'chat', finishedAt: ago(6), error: false },
      { id: 'f4', title: 'Fourth', kind: 'chat', finishedAt: ago(7), error: false },
    ];
    const completions: CompletionNotifications = { rows, apply: vi.fn(), error: '' };
    const open = vi.fn();
    render(<MobileNow dashboard={dashboard()} completions={completions} onOpenSession={open} onNew={vi.fn()} />);
    const section = screen.getByTestId('m-finished');
    expect(within(section).queryByText('Fourth')).toBeNull();
    expect(within(section).getByText(/ended with an error/)).toBeTruthy();
    fireEvent.click(within(section).getByRole('button', { name: 'Show all 4' }));
    expect(within(section).getByText('Fourth')).toBeTruthy();
    fireEvent.click(within(section).getByText('Wide MTP run'));
    expect(completions.apply).toHaveBeenCalledWith({ type: 'read', id: 'f1' });
    expect(open).toHaveBeenCalledWith('f1');
    fireEvent.click(within(section).getByRole('button', { name: 'Dismiss Broken build' }));
    expect(completions.apply).toHaveBeenCalledWith({ type: 'read', id: 'f2' });
    fireEvent.click(within(section).getByRole('button', { name: 'Mark all read' }));
    expect(completions.apply).toHaveBeenCalledWith({ type: 'read-all' });
  });

  it('shows no finished section without unread completions, and lists deliverables', async () => {
    render(<MobileNow dashboard={dashboard()} completions={{ rows: [], apply: vi.fn(), error: '' }} onOpenSession={vi.fn()} onNew={vi.fn()} />);
    expect(screen.queryByTestId('m-finished')).toBeNull();
    const link = await screen.findByRole('link', { name: 'bench.html' });
    expect(link.getAttribute('href')).toBe('http://srv/api/deliverables/r1/tok/bench.html');
    expect(within(screen.getByRole('region', { name: 'Deliverables' })).getByText(/Llama/)).toBeTruthy();
  });
});
