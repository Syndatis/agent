/**
 * @vitest-environment jsdom
 *
 * Every chat in Recent Chats can be renamed by hand and given a generated
 * title. A CLI chat (Claude Code, Codex) is listed under its placeholder name,
 * so offering these only on untitled rows left it with neither.
 */
import React from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';

import type { ProjectWithTasks } from '../../src/lib/api.js';

const general: ProjectWithTasks = {
  id: 'general', name: 'General', archived: false, builtin: true, createdAt: '', updatedAt: '', tasks: [],
};

const setChatTitle = vi.fn(async (_id: string, title: string) => title.trim());
const generateChatTitle = vi.fn(async () => 'Flaky login test fix');

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  getRecentChatTrees: async () => [{ sessionId: 'cli', title: 'Claude Code chat', createdAt: '2026-01-02T03:04:05.000Z' }],
  getRecentWorkflows: async () => [],
  listProjects: async () => [general],
  setChatTitle: (id: string, title: string) => setChatTitle(id, title),
  generateChatTitle: () => generateChatTitle(),
}));

/* eslint-disable import-x/order -- deferred until after vi.mock so the component picks up the mocked api. */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

import Sidebar from '../../src/components/Sidebar';
/* eslint-enable import-x/order */

describe('Sidebar — chat titles', () => {
  afterEach(() => { cleanup(); vi.restoreAllMocks(); setChatTitle.mockClear(); generateChatTitle.mockClear(); });

  test('a titled chat can be renamed by hand', async () => {
    const prompt = vi.spyOn(window, 'prompt').mockReturnValue('  Login flake  ');
    render(<Sidebar />);
    expect(await screen.findByText('Claude Code chat')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('Rename chat'));
    expect(prompt).toHaveBeenCalledWith('Name this chat', 'Claude Code chat');
    expect(await screen.findByText('Login flake')).toBeTruthy();
    expect(setChatTitle).toHaveBeenCalledWith('cli', 'Login flake');
  });

  test('a cancelled or unchanged name sends nothing', async () => {
    const prompt = vi.spyOn(window, 'prompt').mockReturnValueOnce(null).mockReturnValueOnce('Claude Code chat');
    render(<Sidebar />);
    fireEvent.click(await screen.findByLabelText('Rename chat'));
    fireEvent.click(screen.getByLabelText('Rename chat'));
    expect(prompt).toHaveBeenCalledTimes(2);
    expect(setChatTitle).not.toHaveBeenCalled();
  });

  test('a title that cannot be generated says why', async () => {
    generateChatTitle.mockRejectedValueOnce(new Error('No active text connection is configured.'));
    const alert = vi.spyOn(window, 'alert').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    render(<Sidebar />);
    fireEvent.click(await screen.findByLabelText('Generate title'));
    await vi.waitFor(() => expect(alert).toHaveBeenCalledWith('Could not generate a title: No active text connection is configured.'));
    expect(screen.getByText('Claude Code chat')).toBeTruthy();
  });

  test('a titled chat can be given a generated title', async () => {
    render(<Sidebar />);
    fireEvent.click(await screen.findByLabelText('Generate title'));
    expect(await screen.findByText('Flaky login test fix')).toBeTruthy();
    expect(generateChatTitle).toHaveBeenCalledOnce();
  });
});
