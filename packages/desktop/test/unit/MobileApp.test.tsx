/**
 * @vitest-environment jsdom
 *
 * The phone's shell: it opens on Now, switches tabs, badges the tasks that
 * need the user, and asks for the browser's speech engine only when the user
 * opted in.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  getDashboard: vi.fn(async () => ({
    generatedAt: new Date().toISOString(),
    projects: [],
    running: [{ id: 'r1', title: 'Approve the push', kind: 'chat', projectId: 'general', taskId: 'general:default', status: 'waiting-input', state: 'needs-input', lastActivityAt: new Date().toISOString(), summary: '', active: [] }],
    paused: [],
    timeline: { from: Date.now() - 86_400_000, to: Date.now(), bucketMs: 300_000, lanes: [] },
  })),
  getDashboardChat: vi.fn(async () => 'sess_dash'),
  getRecentChats: vi.fn(async () => []),
  getRecentWorkflows: vi.fn(async () => []),
  listProjects: vi.fn(async () => []),
  listRecentDeliverables: vi.fn(async () => ({ folders: [], entries: [] })),
  getSessionCompletions: vi.fn(async () => ({ generatedAt: '2026-11-08T12:00:00.000Z', completions: [] })),
}));

// Imported after vi.mock above so the shell picks up the mocks.
import { getDashboard } from '../../src/lib/api';
import { noSpeech } from '../../src/lib/speech';
import { notificationStorageKey } from '../../src/lib/useCompletionNotifications';
import { MobileApp } from '../../src/mobile/MobileApp';

beforeEach(() => {
  localStorage.clear();
  window.history.replaceState(null, '', '/');
});
afterEach(cleanup);

describe('MobileApp', () => {
  it('opens the dashboard on Now even when another tab was saved', async () => {
    localStorage.setItem('syndatis.mobile.tab', 'settings');
    window.history.replaceState(null, '', '/?view=dashboard&project=sample');
    render(<MobileApp detectSpeech={async () => noSpeech} />);
    expect(await screen.findByTestId('mobile-now')).toBeTruthy();
  });
  it('opens on Now, badges what needs the user, and switches tabs', async () => {
    const detect = vi.fn(async () => noSpeech);
    render(<MobileApp detectSpeech={detect} />);
    expect(await screen.findByTestId('mobile-now')).toBeTruthy();
    expect(await screen.findByLabelText('1 need you')).toBeTruthy();
    expect(detect).toHaveBeenCalledWith({ webOptIn: false, language: undefined });

    fireEvent.click(screen.getByRole('button', { name: /^Sessions/ }));
    expect(await screen.findByTestId('mobile-sessions')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Settings/ }));
    expect(await screen.findByTestId('mobile-settings')).toBeTruthy();
  });

  it('asks for the browser engine once the user opts in', async () => {
    localStorage.setItem('syndatis.mobile.webDictation', '1');
    localStorage.setItem('syndatis.mobile.speechLanguage', 'pl-PL');
    const detect = vi.fn(async () => noSpeech);
    render(<MobileApp detectSpeech={detect} />);
    await waitFor(() => expect(detect).toHaveBeenCalledWith({ webOptIn: true, language: 'pl-PL' }));
  });

  it('badges unread finished sessions on Now when nothing needs the user', async () => {
    vi.mocked(getDashboard).mockResolvedValueOnce({
      generatedAt: new Date().toISOString(), projects: [], running: [], paused: [],
      timeline: { from: Date.now() - 86_400_000, to: Date.now(), bucketMs: 300_000, lanes: [] },
    });
    localStorage.setItem(notificationStorageKey(), JSON.stringify({
      baselineAt: '2026-11-08T11:00:00.000Z', read: {},
      unread: { f1: { id: 'f1', title: 'Wide MTP run', kind: 'codex', finishedAt: '2026-11-08T11:30:00.000Z', error: false } },
    }));
    render(<MobileApp detectSpeech={async () => noSpeech} />);
    expect(await screen.findByLabelText('1 finished')).toBeTruthy();
    expect(await screen.findByTestId('m-finished')).toBeTruthy();
  });
});
