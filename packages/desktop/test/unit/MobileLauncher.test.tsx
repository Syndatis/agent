/**
 * @vitest-environment jsdom
 *
 * The phone's launcher and its working directory: it starts as the project's
 * own, follows the project until the user types one, offers the directories
 * recent sessions ran in, shows the server's refusal, and remembers only a
 * directory the server started a session in, so a mistyped one does not
 * come back as the default after the server refused it.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const create = vi.fn(async (_params: unknown): Promise<string> => 'sess_new');

const task = (projectId: string) => ({ id: `${projectId}:default`, projectId, name: 'Default', archived: false, builtin: true, createdAt: '', updatedAt: '' });
const projects = [
  { id: 'general', name: 'General', archived: false, builtin: true, createdAt: '', updatedAt: '', tasks: [task('general')] },
  { id: 'agent', name: 'Agent', archived: false, builtin: false, createdAt: '', updatedAt: '', defaultDirectory: '/work/agent', tasks: [task('agent')] },
  { id: 'engine', name: 'Engine', archived: false, builtin: false, createdAt: '', updatedAt: '', defaultDirectory: '/work/engine', tasks: [task('engine')] },
];

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  listProjects: vi.fn(async () => projects),
  getConnections: vi.fn(async () => []),
  getDefaultConnectionId: vi.fn(async () => null),
  getPersonas: vi.fn(async () => []),
  listWorkflows: vi.fn(async () => []),
  getExecutorModels: vi.fn(async () => ({ models: [], efforts: [] })),
  getRecentChats: vi.fn(async () => [
    { sessionId: 's1', createdAt: '', projectDirectory: '/work/other/app', projectId: 'other' },
    { sessionId: 's2', createdAt: '', projectDirectory: '/work/engine/.synagent/scratch/pr/repo', projectId: 'engine' },
    { sessionId: 's3', createdAt: '', projectDirectory: '/work/agent/packages', projectId: 'agent' },
  ]),
  createAgentSession: (params: unknown) => create(params),
}));

// Imported after vi.mock above so the launcher picks up the mocks.
import { ApiError, getConnections, getDefaultConnectionId, getPersonas, listWorkflows } from '../../src/lib/api';
import { defaultPersonaId, directorySuggestions, MAIN_CHAT, MobileLauncher, refusesDirectory } from '../../src/mobile/MobileLauncher';

const DIR_KEY = 'syndatis.mobile.projectDir';
const directory = () => screen.getByTestId('mobile-directory') as HTMLInputElement;

async function openOn(scope?: { projectId: string; taskId: string }) {
  const onCreated = vi.fn();
  render(<MobileLauncher initialScope={scope} onCreated={onCreated} onCancel={() => {}} />);
  await screen.findByRole('option', { name: 'Agent' });
  fireEvent.change(screen.getByLabelText('Executor'), { target: { value: 'codex' } });
  return onCreated;
}

beforeEach(() => {
  localStorage.clear();
  create.mockReset();
  create.mockResolvedValue('sess_new');
});
afterEach(cleanup);

describe('MobileLauncher working directory', () => {
  it("starts in the project's own directory and offers the recent ones, the project's first", async () => {
    localStorage.setItem(DIR_KEY, '/work/agnet');
    await openOn({ projectId: 'agent', taskId: 'agent:default' });
    await waitFor(() => expect(directory().value).toBe('/work/agent'));
    const offered = Array.from(screen.getByTestId('mobile-directory-suggestions').querySelectorAll('button')).map((b) => b.getAttribute('aria-label'));
    expect(offered).toEqual(['/work/agent', '/work/agent/packages', '/work/other/app', '/work/engine']);
    fireEvent.click(screen.getByRole('button', { name: '/work/other/app' }));
    expect(directory().value).toBe('/work/other/app');
  });

  it('follows the project until the user types a directory', async () => {
    await openOn({ projectId: 'agent', taskId: 'agent:default' });
    await waitFor(() => expect(directory().value).toBe('/work/agent'));
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'engine' } });
    expect(directory().value).toBe('/work/engine');
    fireEvent.change(directory(), { target: { value: '/srv/mine' } });
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'agent' } });
    expect(directory().value).toBe('/srv/mine');
  });

  it("shows the server's refusal, forgets the refused directory and stops offering it", async () => {
    const typo = '/work/agnet';
    localStorage.setItem(DIR_KEY, typo);
    create.mockRejectedValueOnce(new ApiError(`No directory ${typo} on the server.`, 400, { error: `No directory ${typo} on the server.` }));
    const onCreated = await openOn({ projectId: 'general', taskId: 'general:default' });
    // General has no directory of its own: the remembered one is filled in.
    await waitFor(() => expect(directory().value).toBe(typo));
    fireEvent.click(screen.getByTestId('mobile-start'));
    expect((await screen.findByTestId('mobile-launch-error')).textContent).toBe(`No directory ${typo} on the server.`);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'coding', provider: 'codex', projectDirectory: typo }));
    expect(onCreated).not.toHaveBeenCalled();
    expect(localStorage.getItem(DIR_KEY)).toBeNull();
    expect(directory().getAttribute('aria-invalid')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: '/work/agent' }));
    fireEvent.click(screen.getByTestId('mobile-start'));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('sess_new'));
    expect(localStorage.getItem(DIR_KEY)).toBe('/work/agent');
  });
});

describe('directorySuggestions', () => {
  it('never offers working data, a relative path, a refused one or the same one twice', () => {
    const recent = [
      { sessionId: 'a', createdAt: '', projectDirectory: '/home/me/.synagent/dashboard' },
      { sessionId: 'b', createdAt: '', projectDirectory: 'relative/dir' },
      { sessionId: 'c', createdAt: '', projectDirectory: '/srv/x/' },
      { sessionId: 'd', createdAt: '', projectDirectory: '/srv/x' },
      { sessionId: 'e', createdAt: '', projectDirectory: '/srv/bad' },
    ];
    expect(directorySuggestions({ projectId: 'general', projects: [], recent, refused: new Set(['/srv/bad']) })).toEqual(['/srv/x']);
  });

  it('stops at the limit', () => {
    const recent = Array.from({ length: 10 }, (_, i) => ({ sessionId: `s${i}`, createdAt: '', projectDirectory: `/d${i}` }));
    expect(directorySuggestions({ projectId: 'general', projects: [], recent })).toHaveLength(6);
  });
});

describe('refusesDirectory', () => {
  it('is a 400 that names the directory', () => {
    expect(refusesDirectory(new ApiError('No directory /x/y on the server.', 400), '/x/y')).toBe(true);
    expect(refusesDirectory(new ApiError('An internal server error occurred.', 500), '/x/y')).toBe(false);
    expect(refusesDirectory(new ApiError("No project 'p'.", 400), '/x/y')).toBe(false);
    expect(refusesDirectory(new Error('No directory /x/y on the server.'), '/x/y')).toBe(false);
  });
});

describe('the persona a new chat starts on', () => {
  it('is the last one used, else none: the main chat', () => {
    const ps = [{ id: 'adhoc-workflow-runner' }, { id: 'coder-plus-plus' }, { id: 'orchestrator' }];
    expect(defaultPersonaId(ps, 'coder-plus-plus')).toBe('coder-plus-plus');
    expect(defaultPersonaId(ps, null)).toBe(MAIN_CHAT);
    expect(defaultPersonaId(ps, 'gone')).toBe(MAIN_CHAT);
  });

  it('starts a main chat unless a persona is picked, and remembers which', async () => {
    vi.mocked(getConnections).mockResolvedValue([{ id: 'c1', name: 'Local', provider: 'openai-compatible' }] as never);
    vi.mocked(getPersonas).mockResolvedValue([{ id: 'planner', name: 'Planner' }] as never);
    const start = async () => {
      render(<MobileLauncher initialScope={{ projectId: 'agent', taskId: 'agent:default' }} onCreated={() => {}} onCancel={() => {}} />);
      await screen.findByRole('option', { name: 'Planner' });
    };
    await start();
    fireEvent.click(screen.getByTestId('mobile-start'));
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({ type: 'chat', connectionId: 'c1', projectDirectory: '/work/agent', allowAllSubagents: true })));
    expect(create.mock.calls[0][0]).not.toHaveProperty('personaId');
    fireEvent.change(screen.getByLabelText('Persona'), { target: { value: 'planner' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Start' }));
    await waitFor(() => expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ personaId: 'planner' })));
    expect(create.mock.lastCall![0]).not.toHaveProperty('allowAllSubagents');
    cleanup();
    await start();
    expect((screen.getByLabelText('Persona') as HTMLSelectElement).value).toBe('planner');
  });
});

describe('workflows from the phone', () => {
  const workflows = [
    { id: 'file-researcher', config: { name: 'File researcher', inputParameters: [{ name: 'filePath', type: 'string', label: 'File', required: true }] } },
    {
      id: 'echo', config: {
        name: 'Echo iterative', iterative: true, defaultParams: { tone: 'dry', turns: 3 },
        inputParameters: [{ name: 'tone', type: 'string', label: 'Tone', required: true }, { name: 'turns', type: 'number' }, { name: 'topic', type: 'string', required: true }],
      },
    },
  ];
  const workflowOptions = () => Array.from((screen.getByRole('combobox', { name: /workflow/i }) as HTMLSelectElement).options).map((o) => o.textContent);

  it('lists runs under Workflow and iterative workflows under Iterative, and starts one as a chat', async () => {
    vi.mocked(listWorkflows).mockResolvedValueOnce(workflows as unknown as Awaited<ReturnType<typeof listWorkflows>>);
    const onCreated = vi.fn();
    render(<MobileLauncher onCreated={onCreated} onCancel={() => {}} />);
    await screen.findByRole('option', { name: 'Agent' });

    fireEvent.click(screen.getByRole('button', { name: 'Workflow' }));
    expect(workflowOptions()).toEqual(['File researcher']);

    fireEvent.click(screen.getByRole('button', { name: 'Iterative' }));
    expect(workflowOptions()).toEqual(['Echo iterative']);
    // The values last saved for it are typed in; a required one left blank is named.
    expect((screen.getByLabelText('Tone *') as HTMLInputElement).value).toBe('dry');
    fireEvent.click(screen.getByTestId('mobile-start'));
    expect((await screen.findByTestId('mobile-launch-error')).textContent).toBe('Fill in: topic');
    expect(create).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText('topic *'), { target: { value: 'kernels' } });
    fireEvent.click(screen.getByTestId('mobile-start'));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('sess_new'));
    expect(create).toHaveBeenCalledWith(expect.objectContaining({
      type: 'workflow', workflowId: 'echo', iterative: true, descriptiveMode: true,
      params: { tone: 'dry', turns: 3, topic: 'kernels' },
    }));
  });

  it('starts a plain run without the iterative flags', async () => {
    vi.mocked(listWorkflows).mockResolvedValueOnce(workflows as unknown as Awaited<ReturnType<typeof listWorkflows>>);
    const onCreated = vi.fn();
    render(<MobileLauncher onCreated={onCreated} onCancel={() => {}} />);
    await screen.findByRole('option', { name: 'Agent' });
    fireEvent.click(screen.getByRole('button', { name: 'Workflow' }));
    fireEvent.change(screen.getByLabelText('File *'), { target: { value: 'notes.txt' } });
    fireEvent.click(screen.getByTestId('mobile-start'));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('sess_new'));
    const sent = create.mock.calls[0][0] as Record<string, unknown>;
    expect(sent).toMatchObject({ type: 'workflow', workflowId: 'file-researcher', params: { filePath: 'notes.txt' } });
    expect(sent.iterative).toBeUndefined();
    expect(sent.descriptiveMode).toBeUndefined();
  });
});

describe('a connection picked next to a project page New chat', () => {
  const connections = [
    { id: 'text', name: 'Text', provider: 'openai' },
    { id: 'local', name: 'Local', provider: 'openai-compatible' },
    { id: 'cc', name: 'My Claude', provider: 'claude-code', metadata: { directory: '/work/cc' } },
  ];

  it('is the one a text chat starts on, ahead of the starred default', async () => {
    vi.mocked(getConnections).mockResolvedValueOnce(connections as never);
    vi.mocked(getDefaultConnectionId).mockResolvedValueOnce('text');
    render(<MobileLauncher initialScope={{ projectId: 'agent', taskId: 'agent:default' }} initialConnectionId="local" onCreated={() => {}} onCancel={() => {}} />);
    await screen.findByRole('option', { name: 'Agent' });
    await waitFor(() => expect((screen.getByLabelText('Connection') as HTMLSelectElement).value).toBe('local'));
    expect((screen.getByLabelText('Executor') as HTMLSelectElement).value).toBe('syndatis');
  });

  it('is a CLI connection: the executor follows it, the connection decides the access, and the chat runs that CLI', async () => {
    vi.mocked(getConnections).mockResolvedValueOnce(connections as never);
    vi.mocked(getDefaultConnectionId).mockResolvedValueOnce('text');
    const onCreated = vi.fn();
    render(<MobileLauncher initialScope={{ projectId: 'agent', taskId: 'agent:default' }} initialConnectionId="cc" onCreated={onCreated} onCancel={() => {}} />);
    await screen.findByRole('option', { name: 'Agent' });
    await waitFor(() => expect((screen.getByLabelText('Executor') as HTMLSelectElement).value).toBe('claude-code'));
    expect((screen.getByLabelText('Connection') as HTMLSelectElement).value).toBe('cc');
    // A choice the connection would overrule is not offered.
    expect(screen.queryByLabelText('Access')).toBeNull();

    fireEvent.click(screen.getByTestId('mobile-start'));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('sess_new'));
    const sent = create.mock.calls[0][0] as Record<string, unknown>;
    expect(sent).toMatchObject({ type: 'chat', connectionId: 'cc', projectDirectory: '/work/agent', projectId: 'agent', taskId: 'agent:default' });
    expect(sent.personaId).toBeUndefined();
    expect(sent.access).toBeUndefined();
  });
});
