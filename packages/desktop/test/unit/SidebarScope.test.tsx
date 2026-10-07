/**
 * @vitest-environment jsdom
 *
 * The Recent Chats rows say which project and task each chat is filed under.
 * The second case is the one that matters: the projects fetch is a decoration
 * on a list that must render without it, so a failure there has to degrade to
 * bare ids rather than emptying the history.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { ProjectWithTasks } from '../../src/lib/api.js';

const rpg: ProjectWithTasks = {
  id: 'my-rpg-engine',
  name: 'My RPG Engine',
  archived: false,
  builtin: false,
  createdAt: '',
  updatedAt: '',
  tasks: [
    {
      id: 'my-rpg-engine:combat',
      projectId: 'my-rpg-engine',
      name: 'Combat',
      archived: false,
      builtin: false,
      createdAt: '',
      updatedAt: '',
    },
  ],
};

let listProjectsImpl: () => Promise<ProjectWithTasks[]> = async () => [rpg];

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  getRecentChatTrees: async () => [
    {
      sessionId: 's1',
      title: 'Hit detection',
      createdAt: '2026-01-02T03:04:05.000Z',
      projectId: 'my-rpg-engine',
      taskId: 'my-rpg-engine:combat',
    },
    { sessionId: 's2', title: 'Unfiled', createdAt: '2026-01-02T03:04:05.000Z' },
  ],
  getRecentWorkflows: async () => [],
  listProjects: () => listProjectsImpl(),
}));

/* eslint-disable import-x/order -- deferred until after vi.mock above so the component picks up the mocked api. */
import { cleanup, render, screen } from '@testing-library/react';

import Sidebar from '../../src/components/Sidebar';
/* eslint-enable import-x/order */

describe('Sidebar — chat scope labels', () => {
  beforeEach(() => {
    listProjectsImpl = async () => [rpg];
  });
  afterEach(cleanup);

  test('names the project and task, and reads General / Default when unfiled', async () => {
    render(<Sidebar />);
    expect(await screen.findByText('My RPG Engine / Combat')).toBeTruthy();
    expect(screen.getByText('General / Default')).toBeTruthy();
  });

  test('a failed projects fetch leaves the chats listed', async () => {
    listProjectsImpl = async () => {
      throw new Error('offline');
    };
    render(<Sidebar />);
    expect(await screen.findByText('Hit detection')).toBeTruthy();
    expect(screen.getByText('my-rpg-engine / my-rpg-engine:combat')).toBeTruthy();
  });

  test('no longer renders a Recent Workflows section', async () => {
    render(<Sidebar />);
    // Wait for the chat list to settle so the sidebar has fully rendered.
    expect(await screen.findByText('Hit detection')).toBeTruthy();
    expect(screen.queryByText('Recent Workflows')).toBeNull();
  });
});
