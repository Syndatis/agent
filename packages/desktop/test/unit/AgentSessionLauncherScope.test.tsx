/**
 * @vitest-environment jsdom
 *
 * The launcher's project/task pickers: what they default to, what they send,
 * and what the inline "New project…" entry does. These are the paths where a
 * session can end up filed somewhere the user did not choose, so they are
 * asserted on the payload that actually reaches the server rather than on the
 * rendered text alone.
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import type { ProjectWithTasks } from '../../src/lib/api.js';

const general: ProjectWithTasks = {
  id: 'general',
  name: 'General',
  archived: false,
  builtin: true,
  createdAt: '',
  updatedAt: '',
  tasks: [
    {
      id: 'general:default',
      projectId: 'general',
      name: 'Default',
      archived: false,
      builtin: true,
      createdAt: '',
      updatedAt: '',
    },
  ],
};

const rpg: ProjectWithTasks = {
  id: 'my-rpg-engine',
  name: 'My RPG Engine',
  archived: false,
  builtin: false,
  createdAt: '',
  updatedAt: '',
  tasks: [
    {
      id: 'my-rpg-engine:default',
      projectId: 'my-rpg-engine',
      name: 'Default',
      archived: false,
      builtin: true,
      createdAt: '',
      updatedAt: '',
    },
  ],
};

const createSessionSpy = vi.fn(async (_params: unknown) => 'session-1');
const createProjectSpy = vi.fn(async (_name: string) => rpg);
const createTaskSpy = vi.fn(async (projectId: string, name: string) => ({
  id: `${projectId}:combat`,
  projectId,
  name,
  archived: false,
  builtin: false,
  createdAt: '',
  updatedAt: '',
}));
let projectListing: ProjectWithTasks[] = [general];

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  getExecutorModels: async () => ({ models: [{ id: 'chosen-model', name: 'Chosen model', efforts: ['low', 'high'] }], efforts: ['low', 'high'] }),
  getConnections: async () => [
    { id: 'conn-1', name: 'Local', provider: 'ollama', model: 'llama' },
  ],
  getDefaultConnectionId: async () => null,
  getPersonas: async () => [],
  getMcpServers: async () => [],
  getNativePlugins: async () => [],
  listWorkflows: async () => [],
  getProjectRoot: async () => '/devel/checkout',
  listProjects: async () => projectListing,
  createProject: (name: string) => createProjectSpy(name),
  createTask: (projectId: string, name: string) => createTaskSpy(projectId, name),
  createAgentSession: (params: unknown) => createSessionSpy(params),
}));

/* eslint-disable import-x/order -- deferred until after vi.mock above so the component picks up the mocked api. */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import AgentSessionLauncher from '../../src/components/AgentSessionLauncher';
/* eslint-enable import-x/order */

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, String(value)); },
  };
}

/** Pick an option out of the custom Select (a button + listbox, not a <select>). */
async function choose(triggerId: string, optionLabel: string): Promise<void> {
  fireEvent.click(document.getElementById(triggerId)!);
  const option = await screen.findByRole('option', { name: optionLabel });
  await act(async () => {
    fireEvent.mouseDown(option);
  });
}

describe('AgentSessionLauncher — project and task', () => {
  beforeEach(() => {
    projectListing = [general];
    vi.stubGlobal('localStorage', memoryStorage());
    createSessionSpy.mockClear();
    createProjectSpy.mockClear();
    createTaskSpy.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  test('defaults to General / Default and sends that scope alongside the directory', async () => {
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByText('General');
    expect(screen.getByText('Default')).toBeTruthy();

    fireEvent.click(screen.getByText('Create session'));
    await waitFor(() => expect(createSessionSpy).toHaveBeenCalled());
    expect(createSessionSpy.mock.calls[0][0]).toMatchObject({
      type: 'chat',
      projectId: 'general',
      taskId: 'general:default',
      // The directory is a separate setting and must survive untouched.
      projectDirectory: '/devel/checkout',
    });
  });

  test('remembers the chosen scope for the next launch', async () => {
    projectListing = [general, rpg];
    const first = render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByText('General');
    await choose('project-picker', 'My RPG Engine');

    fireEvent.click(screen.getByText('Create session'));
    await waitFor(() => expect(createSessionSpy).toHaveBeenCalled());
    first.unmount();

    render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByText('My RPG Engine');
  });

  test.each(['claude-code', 'codex'])('starts %s with the chosen model and effort', async (executor) => {
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByText('General');
    fireEvent.change(screen.getByLabelText('Executor'), { target: { value: executor } });
    await screen.findByRole('option', { name: 'Chosen model' });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'chosen-model' } });
    fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'high' } });
    fireEvent.click(screen.getByText('Create session'));
    await waitFor(() => expect(createSessionSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'coding', provider: executor, model: 'chosen-model', effort: 'high', projectDirectory: '/devel/checkout' })));
  });

  test('switching executor clears model and effort and uses native settings for Syndatis', async () => {
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByRole('option', { name: 'Chosen model' });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'chosen-model' } });
    fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'high' } });
    fireEvent.change(screen.getByLabelText('Executor'), { target: { value: 'codex' } });
    expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('');
    expect((screen.getByLabelText('Effort') as HTMLSelectElement).value).toBe('');
    fireEvent.change(screen.getByLabelText('Executor'), { target: { value: 'syndatis' } });
    await screen.findByRole('option', { name: 'Chosen model' });
    fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'chosen-model' } });
    fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'low' } });
    fireEvent.click(screen.getByText('Create session'));
    await waitFor(() => expect(createSessionSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'chat', connectionId: 'conn-1', model: 'chosen-model', effort: 'low' })));
  });

  test('a scope is only remembered once the server accepted the session', async () => {
    projectListing = [general, rpg];
    createSessionSpy.mockRejectedValueOnce(new Error('nope'));
    const first = render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByText('General');
    await choose('project-picker', 'My RPG Engine');
    fireEvent.click(screen.getByText('Create session'));
    await screen.findByText('nope');
    first.unmount();

    render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByText('General');
  });

  test('"New project…" creates it, selects it and files the session under it', async () => {
    vi.stubGlobal('prompt', vi.fn(() => '  My RPG Engine  '));
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByText('General');

    await choose('project-picker', 'New project…');
    // The name is trimmed before it goes out: the server rejects a blank one.
    expect(createProjectSpy).toHaveBeenCalledWith('My RPG Engine');
    await screen.findByText('My RPG Engine');

    fireEvent.click(screen.getByText('Create session'));
    await waitFor(() => expect(createSessionSpy).toHaveBeenCalled());
    expect(createSessionSpy.mock.calls[0][0]).toMatchObject({
      projectId: 'my-rpg-engine',
      taskId: 'my-rpg-engine:default',
    });
  });

  test('a cancelled "New project…" prompt creates nothing', async () => {
    vi.stubGlobal('prompt', vi.fn(() => null));
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByText('General');

    await choose('project-picker', 'New project…');
    expect(createProjectSpy).not.toHaveBeenCalled();
    expect(screen.getByText('General')).toBeTruthy();
  });

  test('"New task…" files the session under the new task of the current project', async () => {
    projectListing = [general, rpg];
    vi.stubGlobal('prompt', vi.fn(() => 'Combat'));
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByText('General');
    await choose('project-picker', 'My RPG Engine');
    await choose('task-picker', 'New task…');

    expect(createTaskSpy).toHaveBeenCalledWith('my-rpg-engine', 'Combat');
    await screen.findByText('Combat');

    fireEvent.click(screen.getByText('Create session'));
    await waitFor(() => expect(createSessionSpy).toHaveBeenCalled());
    expect(createSessionSpy.mock.calls[0][0]).toMatchObject({
      projectId: 'my-rpg-engine',
      taskId: 'my-rpg-engine:combat',
    });
  });

  test('archived projects are not offered', async () => {
    projectListing = [general, { ...rpg, archived: true }];
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByText('General');
    fireEvent.click(document.getElementById('project-picker')!);
    expect(screen.queryByRole('option', { name: 'My RPG Engine' })).toBeNull();
  });
});
