/**
 * @vitest-environment jsdom
 *
 * Recent Chats folds spawned sessions under the chat that launched them. A
 * child must not show until its parent is expanded — otherwise the tree buys
 * nothing and the list is flat again.
 */
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import type { ProjectWithTasks } from '../../src/lib/api.js';

const general: ProjectWithTasks = {
  id: 'general',
  name: 'General',
  archived: false,
  builtin: true,
  createdAt: '',
  updatedAt: '',
  tasks: [],
};

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  getRecentChats: async () => [
    { sessionId: 'parent', title: 'Parent chat', createdAt: '2026-01-02T03:04:05.000Z' },
    {
      sessionId: 'child',
      title: 'Spawned coder',
      createdAt: '2026-01-02T03:05:05.000Z',
      parentSessionId: 'parent',
    },
  ],
  getRecentWorkflows: async () => [],
  listProjects: async () => [general],
}));

/* eslint-disable import-x/order -- deferred until after vi.mock so the component picks up the mocked api. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import Sidebar from '../../src/components/Sidebar';
/* eslint-enable import-x/order */

describe('Sidebar — session tree', () => {
  afterEach(cleanup);

  test('a child chat is hidden until its parent is expanded', async () => {
    render(<Sidebar />);
    // Parent is a root and shows immediately; the child is collapsed away.
    expect(await screen.findByText('Parent chat')).toBeTruthy();
    expect(screen.queryByText('Spawned coder')).toBeNull();

    // The subtree-size badge shows the child count on the parent row.
    expect(screen.getByTitle('1 session spawned from this one')).toBeTruthy();

    // Expanding the parent reveals the child.
    fireEvent.click(screen.getByLabelText('Expand spawned sessions'));
    expect(await screen.findByText('Spawned coder')).toBeTruthy();

    // Collapsing hides it again.
    fireEvent.click(screen.getByLabelText('Collapse spawned sessions'));
    expect(screen.queryByText('Spawned coder')).toBeNull();
  });
});
