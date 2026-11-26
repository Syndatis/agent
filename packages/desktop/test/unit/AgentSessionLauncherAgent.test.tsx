/**
 * @vitest-environment jsdom
 *
 * A Claude Code or Codex connection in the launcher: the starred one is where
 * a new chat starts, the launch goes through the chat path so the connection
 * is recorded, and executor and connection never contradict each other.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

const createSessionSpy = vi.fn(async (_params: unknown) => 'session-1');
let starred: string | null = 'cc';

const general = {
  id: 'general', name: 'General', archived: false, builtin: true, createdAt: '', updatedAt: '',
  tasks: [{ id: 'general:default', projectId: 'general', name: 'Default', archived: false, builtin: true, createdAt: '', updatedAt: '' }],
};

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  getExecutorModels: async (executor: string) => executor === 'syndatis'
    ? { models: [], efforts: [] }
    : { defaultModel: 'fable', efforts: ['low', 'high'], models: [{ id: 'fable', name: 'Fable', efforts: ['low', 'high'] }, { id: 'haiku', name: 'Haiku', efforts: ['low'] }] },
  getConnections: async () => [
    { id: 'conn-1', name: 'Local', provider: 'openai-compatible', model: 'llama' },
    { id: 'cc', name: 'My Claude', provider: 'claude-code', model: 'haiku', reasoningEffort: 'low', metadata: { directory: '/srv/cc', access: 'read-only' } },
    { id: 'cx', name: 'My Codex', provider: 'codex' },
  ],
  getDefaultConnectionId: async () => starred,
  getPersonas: async () => [{ id: 'coder', name: 'Coder' }],
  getMcpServers: async () => [{ name: 'files' }],
  getNativePlugins: async () => [],
  listWorkflows: async () => [],
  getProjectRoot: async () => '/work/checkout',
  listProjects: async () => [general],
  createAgentSession: (params: unknown) => createSessionSpy(params),
}));

import AgentSessionLauncher from '../../src/components/AgentSessionLauncher';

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

const select = (label: string) => screen.getByLabelText(label) as HTMLSelectElement;

describe('AgentSessionLauncher with CLI connections', () => {
  beforeEach(() => {
    starred = 'cc';
    vi.stubGlobal('localStorage', memoryStorage());
    createSessionSpy.mockClear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  test('a starred Claude Code connection starts a chat on it, through the chat path', async () => {
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await waitFor(() => expect(select('Executor').value).toBe('claude-code'));
    expect(select('Connection').value).toBe('cc');
    // Its own model and effort are the defaults the pickers name.
    await screen.findByRole('option', { name: 'Connection default · Haiku' });
    expect(screen.getByRole('option', { name: 'Connection default · low' })).toBeTruthy();
    // Nothing a CLI does not take, and one line saying why.
    expect(screen.queryByText('Configuration')).toBeNull();
    expect(screen.queryByText('MCP servers (optional)')).toBeNull();
    expect(screen.queryByText('Workflow')).toBeNull();
    expect(screen.queryByLabelText('Access')).toBeNull();
    expect(screen.getByText(/runs the Claude Code CLI, which brings its own tools/).textContent).toContain('is read-only');
    // The connection's directory, not the global default.
    expect((screen.getByLabelText('Working directory on server (optional)') as HTMLInputElement).value).toBe('/srv/cc');

    fireEvent.click(screen.getByRole('button', { name: 'Create session' }));
    await waitFor(() => expect(createSessionSpy).toHaveBeenCalled());
    expect(createSessionSpy.mock.calls[0][0]).toEqual({
      type: 'chat',
      connectionId: 'cc',
      projectDirectory: '/srv/cc',
      title: undefined,
      projectId: 'general',
      taskId: 'general:default',
    });
  });

  test('sends a model and effort picked for this launch, and no directory when it is left empty', async () => {
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await screen.findByRole('option', { name: 'Fable' });
    fireEvent.change(select('Model'), { target: { value: 'fable' } });
    fireEvent.change(select('Effort'), { target: { value: 'high' } });
    fireEvent.change(screen.getByLabelText('Working directory on server (optional)'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create session' }));
    await waitFor(() => expect(createSessionSpy).toHaveBeenCalled());
    expect(createSessionSpy.mock.calls[0][0]).toEqual({
      type: 'chat', connectionId: 'cc', model: 'fable', effort: 'high', title: undefined, projectId: 'general', taskId: 'general:default',
    });
  });

  test('executor and connection follow each other', async () => {
    starred = null;
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await waitFor(() => expect(select('Connection').value).toBe('conn-1'));
    expect(select('Executor').value).toBe('syndatis');
    // A CLI connection switches the executor to its CLI.
    fireEvent.change(select('Connection'), { target: { value: 'cx' } });
    expect(select('Executor').value).toBe('codex');
    expect(select('Connection').value).toBe('cx');
    expect(screen.getByText(/runs the Codex CLI/)).toBeTruthy();
    // Another CLI by hand: the Codex connection does not belong to it.
    fireEvent.change(select('Executor'), { target: { value: 'claude-code' } });
    expect(select('Connection').value).toBe('');
    expect(screen.getByLabelText('Access')).toBeTruthy();
    // Back to Syndatis: a text connection, never the CLI one.
    fireEvent.change(select('Executor'), { target: { value: 'codex' } });
    fireEvent.change(select('Connection'), { target: { value: 'cx' } });
    fireEvent.change(select('Executor'), { target: { value: 'syndatis' } });
    expect(select('Connection').value).toBe('conn-1');
    expect(screen.getByText('Configuration')).toBeTruthy();
  });

  test('a CLI executor without a connection keeps the one-off coding session', async () => {
    starred = null;
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await waitFor(() => expect(select('Connection').value).toBe('conn-1'));
    fireEvent.change(select('Executor'), { target: { value: 'claude-code' } });
    expect(select('Connection').value).toBe('');
    fireEvent.click(screen.getByRole('button', { name: 'Create session' }));
    await waitFor(() => expect(createSessionSpy).toHaveBeenCalled());
    expect(createSessionSpy.mock.calls[0][0]).toEqual({
      type: 'coding', provider: 'claude-code', access: 'read-only', projectDirectory: '/work/checkout', projectId: 'general', taskId: 'general:default', title: undefined,
    });
  });

  test('a persona chat sends the persona alone, for the server to fill in', async () => {
    starred = null;
    render(<AgentSessionLauncher onCreated={() => {}} />);
    await waitFor(() => expect(select('Connection').value).toBe('conn-1'));
    const pick = async (trigger: HTMLElement, option: string) => {
      fireEvent.click(trigger);
      const item = await screen.findByRole('option', { name: option });
      await act(async () => { fireEvent.mouseDown(item); });
    };
    await pick(await screen.findByRole('button', { name: /Custom — pick a system prompt/ }), 'Persona — use a saved persona');
    await pick(document.getElementById('persona-picker')!, 'Coder');
    fireEvent.click(screen.getByRole('button', { name: 'Create session' }));
    await waitFor(() => expect(createSessionSpy).toHaveBeenCalled());
    expect(createSessionSpy.mock.calls[0][0]).toEqual({
      type: 'chat', connectionId: 'conn-1', personaId: 'coder', projectDirectory: '/work/checkout', title: undefined, projectId: 'general', taskId: 'general:default',
    });
  });
});
