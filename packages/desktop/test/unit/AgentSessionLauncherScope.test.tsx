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
const localConnection = { id: 'conn-1', name: 'Local', provider: 'openai-compatible', model: 'llama' };
let connectionListing: Array<Record<string, unknown>> = [localConnection];
let workflowListing: Array<{ id: string; config: Record<string, unknown> }> = [];

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  getExecutorModels: async () => ({ models: [{ id: 'chosen-model', name: 'Chosen model', efforts: ['low', 'high'] }], efforts: ['low', 'high'] }),
  getConnections: async () => connectionListing,
  getDefaultConnectionId: async () => null,
  getPersonas: async () => [],
  getMcpServers: async () => [],
  getNativePlugins: async () => [],
  listWorkflows: async () => workflowListing,
  getProjectRoot: async () => '/work/checkout',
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
    connectionListing = [localConnection];
    workflowListing = [];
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
      projectDirectory: '/work/checkout',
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
    await waitFor(() => expect(createSessionSpy).toHaveBeenCalledWith(expect.objectContaining({ type: 'coding', provider: executor, model: 'chosen-model', effort: 'high', projectDirectory: '/work/checkout' })));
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

  test("picking a project moves the working directory to the project's own, and back to the global default for one without", async () => {
    projectListing = [general, { ...rpg, defaultDirectory: '/work/rpg' }];
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByText('General');
    const directory = () => (document.getElementById('chat-project-dir') as HTMLInputElement).value;
    expect(directory()).toBe('/work/checkout');

    await choose('project-picker', 'My RPG Engine');
    expect(directory()).toBe('/work/rpg');
    fireEvent.click(screen.getByText('Create session'));
    await waitFor(() => expect(createSessionSpy).toHaveBeenCalled());
    expect(createSessionSpy.mock.calls[0][0]).toMatchObject({ projectId: 'my-rpg-engine', projectDirectory: '/work/rpg' });

    await choose('project-picker', 'General');
    expect(directory()).toBe('/work/checkout');
  });

  test('a directory the user typed stays when the project changes', async () => {
    projectListing = [general, { ...rpg, defaultDirectory: '/work/rpg' }];
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByText('General');
    const input = document.getElementById('chat-project-dir') as HTMLInputElement;
    fireEvent.change(input, { target: { value: '/somewhere/else' } });

    await choose('project-picker', 'My RPG Engine');
    expect(input.value).toBe('/somewhere/else');
  });

  test('a launcher opened on a project starts in that project\'s directory', async () => {
    projectListing = [general, { ...rpg, defaultDirectory: '/work/rpg' }];
    render(<AgentSessionLauncher onCreated={() => {}} initialScope={{ projectId: 'my-rpg-engine', taskId: 'my-rpg-engine:default' }} />);
    await screen.findByText('My RPG Engine');
    await waitFor(() => expect((document.getElementById('chat-project-dir') as HTMLInputElement).value).toBe('/work/rpg'));
  });

  test('archived projects are not offered', async () => {
    projectListing = [general, { ...rpg, archived: true }];
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByText('General');
    fireEvent.click(document.getElementById('project-picker')!);
    expect(screen.queryByRole('option', { name: 'My RPG Engine' })).toBeNull();
  });
});

describe('AgentSessionLauncher — staying mounted', () => {
  beforeEach(() => {
    projectListing = [general, rpg];
    connectionListing = [localConnection];
    workflowListing = [];
    vi.stubGlobal('localStorage', memoryStorage());
    createSessionSpy.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  test('editing connections keeps the chosen project, and replaces a connection that was deactivated', async () => {
    const view = render(<AgentSessionLauncher onCreated={() => {}} connectionsVersion={0} />);
    await screen.findByText('General');
    await choose('project-picker', 'My RPG Engine');
    connectionListing = [{ ...localConnection, active: false }, { id: 'conn-2', name: 'Other', provider: 'openai-compatible', model: 'qwen' }];
    view.rerender(<AgentSessionLauncher onCreated={() => {}} connectionsVersion={1} />);
    // The option reads "Local · openai-compatible", so wait for the choice itself: the reload is asynchronous.
    await waitFor(() => expect((screen.getByLabelText('Connection') as HTMLSelectElement).value).toBe('conn-2'));
    expect(screen.queryByRole('option', { name: /^Local/ })).toBeNull();
    expect(screen.getByText('My RPG Engine')).toBeTruthy();
    fireEvent.click(screen.getByText('Create session'));
    await waitFor(() => expect(createSessionSpy).toHaveBeenCalled());
    expect(createSessionSpy.mock.calls[0][0]).toMatchObject({ connectionId: 'conn-2', projectId: 'my-rpg-engine' });
  });

  test('a workflow picked under Workflow does not start as an iterative one', async () => {
    workflowListing = [
      { id: 'researcher', config: { name: 'Researcher', inputParameters: [{ name: 'query', type: 'string', required: true }] } },
      { id: 'iterate', config: { name: 'Iterate', iterative: true } },
    ];
    render(<AgentSessionLauncher onCreated={() => {}} initialMode="workflow" />);
    await screen.findByText('General');
    await choose('workflow-picker', 'Researcher (researcher)');
    expect(screen.getByLabelText(/query/)).toBeTruthy();
    fireEvent.click(screen.getByText('Iterative'));
    expect(screen.queryByLabelText(/query/)).toBeNull();
    fireEvent.click(screen.getByText('Create session'));
    expect(await screen.findByText('Please select a workflow')).toBeTruthy();
    expect(createSessionSpy).not.toHaveBeenCalled();
  });

  test('an open launcher follows the mode the sidebar asks for', async () => {
    const view = render(<AgentSessionLauncher onCreated={() => {}} initialMode="chat" />);
    await screen.findByText('General');
    expect(document.getElementById('workflow-picker')).toBeNull();
    view.rerender(<AgentSessionLauncher onCreated={() => {}} initialMode="workflow" />);
    expect(document.getElementById('workflow-picker')).toBeTruthy();
  });
});
