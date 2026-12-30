/**
 * @vitest-environment jsdom
 *
 * The phone's shell: it opens on Now, switches tabs, badges the tasks that
 * need the user, and asks for the browser's speech engine only when the user
 * opted in. A low disk and new commits are said on Now and open their screens; Settings
 * opens the desktop's editors as screens; Projects lists the projects and
 * opens a project's page, whose back button and Android's back gesture both
 * return to what was open before.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  getProjectOverview: vi.fn(async () => ({
    generatedAt: '2026-11-16T12:00:00.000Z', projects: [], historyLimits: { chats: 100, workflows: 100 }, historyMayBeTruncated: false,
    sessions: [
      { id: 's_combat', kind: 'codex', title: 'Fix the parry window', projectId: 'rpg', taskId: 'rpg:combat', status: 'error', updatedAt: '2026-11-16 11:00:00', summary: '' },
      { id: 's_default', kind: 'chat', title: 'Plan the release', projectId: 'rpg', taskId: 'rpg:default', status: 'idle', updatedAt: '2026-11-16 10:00:00', summary: '' },
    ],
  })),
  createProject: vi.fn(async (name: string) => ({ id: 'new', name })),
  setProjectArchived: vi.fn(async () => undefined),
  jobs: { list: vi.fn(async () => ({ jobs: [], running: true })) },
  researchMap: { view: vi.fn(), area: vi.fn(), regroup: vi.fn(), writeNote: vi.fn(), chat: vi.fn() },
  getUpdateStatus: vi.fn(async () => ({
    enabled: true, config: { watch: true, autoUpdate: false, checkMinutes: 30, repository: 'example/agent', branch: 'main' },
    running: 'a', checkout: 'a', upstream: 'c', behind: 2, commits: [], waitingFor: 0,
  })),
  getPersonas: vi.fn(async () => []),
  getDefaultConnectionId: vi.fn(async () => null),
  listWorkflows: vi.fn(async () => []),
  getExecutorModels: vi.fn(async () => ({ models: [], efforts: [] })),
  getKnowledgeHealth: vi.fn(async () => ({ state: 'search-down', since: '2026-12-21T03:22:00.000Z', error: 'Invalid range 0..0' })),
  checkKnowledgeHealth: vi.fn(async () => ({ state: 'ok' })),
  getDiskStatus: vi.fn(async () => ({
    enabled: true,
    config: { enabled: true, thresholdPercent: 5, checkMinutes: 5, paths: [], workingDirectories: true, kinds: [], minAgeMinutes: 60, cooldownMinutes: 60 },
    disks: [{ device: '/dev/nvme0n1p2', mount: '/', paths: ['/home/me/.synagent'], totalBytes: 1e12, freeBytes: 3e10, freePercent: 3, low: true }],
    cleanups: [],
  })),
}));

// Imported after vi.mock above so the shell picks up the mocks.
import { createProject, getDashboard, getProjectOverview, jobs, listProjects, researchMap, setProjectArchived, type ProjectWithTasks } from '../../src/lib/api';
import { acceptAppearance, getAppearanceState } from '../../src/lib/appearance';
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
    // The panel is the screen itself, not a dialog over an empty one.
    expect(await screen.findByRole('region', { name: 'Disk space' })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByTestId('mobile-now')).toBeTruthy();
  });

  it('says on Now that semantic search is down, and a check in its sheet clears it', async () => {
    render(<MobileApp detectSpeech={async () => noSpeech} />);
    fireEvent.click(await screen.findByTestId('m-knowledge-alert'));
    const sheet = await screen.findByRole('dialog', { name: 'Knowledge base' });
    expect(sheet.textContent).toContain('Invalid range 0..0');
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    expect(await screen.findByText('The knowledge base works.')).toBeTruthy();
    expect(screen.queryByTestId('m-knowledge-alert')).toBeNull();
  });

  it('lists the scheduled jobs on Now, those in trouble first, and opens them', async () => {
    const job = { projectId: 'general', taskId: 'general:default', status: 'active', repeat: true, createdAt: '', fireCount: 0, trigger: { kind: 'every', minutes: 60 }, action: { kind: 'chat', prompt: 'p' }, runs: [] };
    vi.mocked(jobs.list).mockResolvedValue({ running: true, jobs: [
      { ...job, id: 'later', name: 'Later', nextAt: '2026-12-30T10:00:00Z' }, { ...job, id: 'soon', name: 'Soon', nextAt: '2026-12-29T10:00:00Z' },
      { ...job, id: 'done', name: 'Done', status: 'finished', statusNote: 'It ran its course.' }, { ...job, id: 'held', name: 'Held', status: 'paused' },
      { ...job, id: 'broken', name: 'Broken', status: 'paused', statusNote: 'Its session is gone.' },
    ] } as never);
    render(<MobileApp detectSpeech={async () => noSpeech} />);
    const section = await screen.findByTestId('m-jobs');
    expect(Array.from(section.querySelectorAll('button')).slice(1).map((b) => b.firstChild?.textContent)).toEqual(['Broken', 'Soon', 'Later']);
    expect(section.textContent).toContain('Paused: Its session is gone.');
    fireEvent.click(screen.getByRole('button', { name: /^Soon/ }));
    expect(await screen.findByTestId('m-manage-jobs')).toBeTruthy();
    expect(await screen.findByRole('article', { name: 'Held' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByTestId('mobile-now')).toBeTruthy();
  });

  it('opens the research map from Projects; back leaves an open area, then the map, and a session returns to it', async () => {
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    const area = { id: 'a1', name: 'GPU kernels', description: '', score: 2, topics: 1, entries: 1, sessions: 1, projects: [], topTopics: [], updatedAt: '', writingNote: false };
    vi.mocked(researchMap.view).mockResolvedValue({ source: 'model', grouping: false, knowledge: { available: true }, areas: [area], edges: [], unplaced: { topics: 0, sessions: 0 } });
    vi.mocked(researchMap.area).mockResolvedValue({ ...area, noteText: 'What it is about.', topicList: [], directories: [], related: [], sessionList: [{ id: 's_gpu', title: 'Tune the kernel', kind: 'chat', projectId: 'general', projectName: 'General', updatedAt: '' }] });
    render(<MobileApp detectSpeech={async () => noSpeech} />);
    fireEvent.click(screen.getByRole('button', { name: /^Projects/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Research map' }));
    const inList = () => screen.findByRole('checkbox', { name: 'Select GPU kernels in the list' });
    const openArea = async () => { fireEvent.click((await inList()).parentElement!.querySelector('button')!); await screen.findByText('What it is about.'); };
    await inList();
    await openArea();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await inList()).toBeTruthy();
    await openArea();
    fireEvent.click(screen.getByRole('button', { name: 'Tune the kernel' }));
    await waitFor(() => expect(screen.queryByTestId('m-manage-map')).toBeNull());
    act(() => window.history.back());
    expect(await screen.findByTestId('m-manage-map')).toBeTruthy();
    await inList();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByTestId('mobile-projects')).toBeTruthy();
  });

  it('says new commits on Now and opens the updates screen from there', async () => {
    render(<MobileApp detectSpeech={async () => noSpeech} />);
    const notice = await screen.findByTestId('m-update-notice');
    expect(notice.textContent).toBe('2 new commits upstream');
    fireEvent.click(notice);
    expect(await screen.findByRole('region', { name: 'Server updates' })).toBeTruthy();
  });

  it('names the instance above every tab once it has a title of its own', async () => {
    const { appearance } = getAppearanceState();
    acceptAppearance({ ...appearance, title: 'Lab' });
    try {
      render(<MobileApp detectSpeech={async () => noSpeech} />);
      for (const [tab, screenId] of [['Projects', 'mobile-projects'], ['Sessions', 'mobile-sessions'], ['Settings', 'mobile-settings']]) {
        fireEvent.click(screen.getByRole('button', { name: new RegExp(`^${tab}`) }));
        expect((await screen.findByTestId(screenId)).querySelector('header')?.textContent).toBe(`Lab${tab}`);
      }
      act(() => acceptAppearance(appearance));
      expect(screen.getByTestId('mobile-settings').querySelector('header')?.textContent).toBe('Settings');
    } finally {
      acceptAppearance(appearance);
    }
  });

  it("opens the desktop's editors from Settings, and every project's overview from Sessions", async () => {
    render(<MobileApp detectSpeech={async () => noSpeech} />);
    fireEvent.click(screen.getByRole('button', { name: /^Settings/ }));
    const manage = await screen.findByTestId('m-manage');
    expect(Array.from(manage.querySelectorAll('button')).map((b) => b.firstChild?.textContent)).toEqual([
      'Permission settings', 'Connections', 'Personas', 'MCP servers', 'Workflow editor', 'Appearance', 'Research map', 'Scheduled jobs', 'Disk space', 'Mesh', 'Server updates', 'Self-improvement',
    ]);
    fireEvent.click(screen.getByRole('button', { name: /^Connections/ }));
    expect(await screen.findByTestId('m-manage-connections')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(await screen.findByTestId('mobile-settings')).toBeTruthy();
  });

  it("lists the projects with their tasks, opens a project's page, and Back returns from each screen in turn", async () => {
    const task = (slug: string, name: string) => ({ id: `rpg:${slug}`, projectId: 'rpg', name, archived: false, builtin: slug === 'default', createdAt: '', updatedAt: '' });
    const general = { id: 'general', name: 'General', archived: false, builtin: true, createdAt: '', updatedAt: '', tasks: [{ ...task('default', 'Default'), id: 'general:default', projectId: 'general' }] };
    const rpg = { id: 'rpg', name: 'RPG engine', archived: false, builtin: false, createdAt: '', updatedAt: '', defaultDirectory: '/home/me/rpg', tasks: [task('default', 'Default'), task('combat', 'Combat')] };
    const archived = { ...rpg, id: 'old', name: 'Old thing', archived: true };
    vi.mocked(listProjects).mockResolvedValue([general, rpg, archived] as ProjectWithTasks[]);
    const overview = vi.mocked(getProjectOverview).getMockImplementation()!;
    // The project page reads the projects from the overview it loads anyway.
    vi.mocked(getProjectOverview).mockImplementation(async (...args) => ({ ...(await overview(...args)), projects: [general, rpg, archived] as ProjectWithTasks[] }));
    try {
      render(<MobileApp detectSpeech={async () => noSpeech} />);
      fireEvent.click(screen.getByRole('button', { name: /^Projects/ }));
      await screen.findByTestId('mobile-projects');
      const cards = await screen.findAllByTestId('m-project');
      // Archived projects are left out; the dashboard's task that needs the user is counted on General.
      expect(cards.map((c) => c.querySelector('button')?.textContent)).toEqual(['General1 needs you', 'RPG engine/home/me/rpg']);
      expect(screen.getByRole('button', { name: 'Combat' })).toBeTruthy();

      // Shown on request, and restored from its page.
      fireEvent.click(screen.getByRole('button', { name: 'Show archived (1)' }));
      fireEvent.click(screen.getByRole('button', { name: /^Old thing/ }));
      fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
      await waitFor(() => expect(setProjectArchived).toHaveBeenCalledWith('old', false));
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));

      // A new project opens on its page.
      fireEvent.click(await screen.findByRole('button', { name: 'New project' }));
      fireEvent.change(screen.getByLabelText('Name of the new project'), { target: { value: ' Atlas ' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create' }));
      await screen.findByTestId('mobile-project');
      expect(createProject).toHaveBeenCalledWith('Atlas', undefined, undefined);
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      await screen.findByTestId('mobile-projects');

      fireEvent.click(screen.getByRole('button', { name: /^RPG engine/ }));
      await screen.findByTestId('mobile-project');
      const sections = await screen.findAllByTestId('m-task-section');
      expect(sections.map((s) => s.querySelector('h2')?.textContent)).toEqual(['Combat', 'Default']);
      expect(sections[0].textContent).toContain('Fix the parry window');
      expect(sections[0].textContent).toContain('Failed');

      // A new session from the Combat task is filed under it; its Back returns to the page.
      fireEvent.click(screen.getByRole('button', { name: 'New session in Combat' }));
      await screen.findByTestId('mobile-launcher');
      await waitFor(() => expect((screen.getByLabelText('Task') as HTMLSelectElement).value).toBe('rpg:combat'));
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await screen.findByTestId('mobile-project');

      // The page's Back returns to the Projects tab.
      fireEvent.click(screen.getByRole('button', { name: 'Back' }));
      expect(await screen.findByTestId('mobile-projects')).toBeTruthy();

      // Android's back gesture closes the page too.
      fireEvent.click(screen.getByRole('button', { name: 'Combat' }));
      await screen.findByTestId('mobile-project');
      expect(await screen.findAllByTestId('m-task-section')).toHaveLength(1);
      window.history.back();
      expect(await screen.findByTestId('mobile-projects')).toBeTruthy();
    } finally {
      vi.mocked(listProjects).mockResolvedValue([]);
      vi.mocked(getProjectOverview).mockImplementation(overview);
    }
  });
});
