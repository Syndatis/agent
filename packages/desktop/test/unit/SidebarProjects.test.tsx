/**
 * @vitest-environment jsdom
 *
 * A project the server refuses to create is reported in the Projects section;
 * the Recent Chats list beside it stays.
 */
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import type { ProjectWithTasks } from '../../src/lib/api.js';

const general: ProjectWithTasks = {
  id: 'general', name: 'General', archived: false, builtin: true, createdAt: '', updatedAt: '', tasks: [],
};

const createProject = vi.fn(async (_name: string): Promise<ProjectWithTasks> => {
  throw new Error("A project named 'General' already exists.");
});

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  getRecentChatTrees: async () => [{ sessionId: 's1', title: 'Parser refactor', createdAt: '2026-01-02T03:04:05.000Z' }],
  listProjects: async () => [general],
  getDiskStatus: async () => ({ enabled: false, disks: [], cleanups: [] }),
  getKnowledgeHealth: async () => ({ state: 'ok' }),
  createProject: (name: string) => createProject(name),
}));

/* eslint-disable import-x/order -- deferred until after vi.mock so the component picks up the mocked api. */
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';

import Sidebar from '../../src/components/Sidebar';
/* eslint-enable import-x/order */

describe('Sidebar — projects', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); createProject.mockClear(); });

  test('a refused project creation keeps the chat list and says why under Projects', async () => {
    vi.spyOn(window, 'prompt').mockReturnValue('General');
    render(<Sidebar />);
    expect(await screen.findByText('Parser refactor')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Create project'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe("A project named 'General' already exists.");
    const projects = screen.getByRole('heading', { name: 'Projects' }).closest('div')!.parentElement!;
    expect(within(projects).getByRole('alert')).toBe(alert);
    expect(screen.getByText('Parser refactor')).toBeTruthy();
    expect(createProject).toHaveBeenCalledWith('General');
  });
});
