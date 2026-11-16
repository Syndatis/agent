/**
 * @vitest-environment jsdom
 *
 * The phone's shell: it opens on Now, switches tabs, badges the tasks that
 * need the user, and asks for the browser's speech engine only when the user
 * opted in. A low disk is said on Now and opens the disk screen; Settings
 * opens the desktop's editors as screens; Sessions opens every project.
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
  listArtifacts: vi.fn(async () => ({ artifacts: [] })),
  getConnections: vi.fn(async () => []),
  getWorkspaceOverview: vi.fn(async () => ({ generatedAt: '2026-11-16T12:00:00.000Z', projects: [], sessions: [], historyLimits: { chats: 100, workflows: 100 }, historyMayBeTruncated: false })),
  getDiskStatus: vi.fn(async () => ({
    enabled: true,
    config: { enabled: true, thresholdPercent: 5, checkMinutes: 5, paths: [], workingDirectories: true, kinds: [], minAgeMinutes: 60, cooldownMinutes: 60 },
    disks: [{ device: '/dev/nvme0n1p2', mount: '/', paths: ['/home/me/.synagent'], totalBytes: 1e12, freeBytes: 3e10, freePercent: 3, low: true }],
    cleanups: [],
  })),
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

  it('says a low disk on Now and opens the disk screen from it, which Back closes', async () => {
    render(<MobileApp detectSpeech={async () => noSpeech} />);
    const alert = await screen.findByTestId('m-disk-alert');
    expect(alert.textContent).toContain('Disk space low: / has 3.0% free');
    fireEvent.click(alert);
    expect(await screen.findByTestId('m-manage-disk')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByTestId('mobile-now')).toBeTruthy();
  });

  it("opens the desktop's editors from Settings, and every project's overview from Sessions", async () => {
    render(<MobileApp detectSpeech={async () => noSpeech} />);
    fireEvent.click(screen.getByRole('button', { name: /^Settings/ }));
    const manage = await screen.findByTestId('m-manage');
    expect(Array.from(manage.querySelectorAll('button')).map((b) => b.firstChild?.textContent)).toEqual([
      'Connections', 'Personas', 'MCP servers', 'Workflow editor', 'Disk space', 'Self-improvement',
    ]);
    fireEvent.click(screen.getByRole('button', { name: /^Connections/ }));
    expect(await screen.findByTestId('m-manage-connections')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    fireEvent.click(await screen.findByRole('button', { name: /^Sessions/ }));
    fireEvent.click(await screen.findByTestId('m-projects'));
    expect(await screen.findByText('Projects')).toBeTruthy();
  });
});
