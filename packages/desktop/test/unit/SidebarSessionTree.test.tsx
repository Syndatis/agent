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

type Row = { sessionId: string; title: string; createdAt: string; parentSessionId?: string; reflectionOf?: { id: string; title: string } };
let rows: Row[] = [
  { sessionId: 'parent', title: 'Parent chat', createdAt: '2026-01-02T03:04:05.000Z' },
  {
    sessionId: 'child',
    title: 'Spawned coder',
    createdAt: '2026-01-02T03:05:05.000Z',
    parentSessionId: 'parent',
  },
];
const asked: number[] = [];

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  getRecentChatTrees: async (roots: number) => {
    asked.push(roots);
    return rows;
  },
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

  test('five chats collapsed, every fetched one expanded — sub-sessions do not count', async () => {
    // Six chats, each with delegates listed ahead of the next chat: a row
    // count filled up with one chat's delegates.
    const at = (i: number) => `2026-01-02T03:${String(59 - i).padStart(2, '0')}:00.000Z`;
    rows = [];
    for (let chat = 1; chat <= 6; chat += 1) {
      rows.push({ sessionId: `c${chat}`, title: `Chat ${chat}`, createdAt: at(chat * 8) });
      for (let d = 1; d <= 4; d += 1) {
        rows.push({ sessionId: `c${chat}d${d}`, title: `Delegate ${chat}.${d}`, createdAt: at(chat * 8 + d), parentSessionId: `c${chat}` });
      }
    }
    render(<Sidebar />);
    expect(await screen.findByText('Chat 1')).toBeTruthy();
    expect(asked.at(-1)).toBe(20);
    expect(screen.getByText('Chat 5')).toBeTruthy();
    expect(screen.queryByText('Chat 6')).toBeNull();
    expect(screen.queryByText('Delegate 1.1')).toBeNull();

    fireEvent.click(screen.getByLabelText('Show all chats'));
    expect(await screen.findByText('Chat 6')).toBeTruthy();
    expect(screen.queryByText('Delegate 1.1')).toBeNull();

    fireEvent.click(screen.getByLabelText('Collapse chat list'));
    expect(screen.getByText('Chat 5')).toBeTruthy();
    expect(screen.queryByText('Chat 6')).toBeNull();
  });

  test('a reflection chat is marked, naming what it reflects on', async () => {
    rows = [
      { sessionId: 'target', title: 'Parser refactor', createdAt: '2026-01-02T03:04:05.000Z' },
      { sessionId: 'mirror', title: 'Reflection: Parser refactor', createdAt: '2026-01-02T03:05:05.000Z', reflectionOf: { id: 'target', title: 'Parser refactor' } },
    ];
    render(<Sidebar />);
    expect(await screen.findByText('Parser refactor')).toBeTruthy();
    const marks = screen.getAllByTestId('reflection-mark');
    expect(marks).toHaveLength(1);
    expect(marks[0].getAttribute('title')).toBe('Reflection on Parser refactor');
    expect(marks[0].parentElement?.textContent).toBe('Reflection Reflection: Parser refactor');
  });
});
