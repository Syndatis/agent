/**
 * @vitest-environment jsdom
 *
 * The phone's launcher and its working directory: it starts as the project's
 * own, follows the project until the user types one, offers the directories
 * recent sessions ran in, shows the server's refusal, and remembers only a
 * directory the server started a session in. A mistyped one
 * (`/home/dev/syndatis-agenr`) used to be remembered before the request
 * and came back as the default after every "server error".
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const create = vi.fn(async (_params: unknown): Promise<string> => 'sess_new');

const task = (projectId: string) => ({ id: `${projectId}:default`, projectId, name: 'Default', archived: false, builtin: true, createdAt: '', updatedAt: '' });
const projects = [
  { id: 'general', name: 'General', archived: false, builtin: true, createdAt: '', updatedAt: '', tasks: [task('general')] },
  { id: 'agent', name: 'Agent', archived: false, builtin: false, createdAt: '', updatedAt: '', defaultDirectory: '/home/dev/syndatis-agent', tasks: [task('agent')] },
  { id: 'llama', name: 'Llama', archived: false, builtin: false, createdAt: '', updatedAt: '', defaultDirectory: '/home/dev/llama.cpp', tasks: [task('llama')] },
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
    { sessionId: 's1', createdAt: '', projectDirectory: '/home/dev/yacana', projectId: 'yacana' },
    { sessionId: 's2', createdAt: '', projectDirectory: '/home/dev/llama.cpp/.synagent/scratch/pr/repo', projectId: 'llama' },
    { sessionId: 's3', createdAt: '', projectDirectory: '/home/dev/syndatis-agent/packages', projectId: 'agent' },
  ]),
  createAgentSession: (params: unknown) => create(params),
}));

// Imported after vi.mock above so the launcher picks up the mocks.
import { ApiError } from '../../src/lib/api';
import { directorySuggestions, MobileLauncher, refusesDirectory } from '../../src/mobile/MobileLauncher';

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
    localStorage.setItem(DIR_KEY, '/home/dev/syndatis-agenr');
    await openOn({ projectId: 'agent', taskId: 'agent:default' });
    await waitFor(() => expect(directory().value).toBe('/home/dev/syndatis-agent'));
    const offered = Array.from(screen.getByTestId('mobile-directory-suggestions').querySelectorAll('button')).map((b) => b.getAttribute('aria-label'));
    expect(offered).toEqual(['/home/dev/syndatis-agent', '/home/dev/syndatis-agent/packages', '/home/dev/yacana', '/home/dev/llama.cpp']);
    fireEvent.click(screen.getByRole('button', { name: '/home/dev/yacana' }));
    expect(directory().value).toBe('/home/dev/yacana');
  });

  it('follows the project until the user types a directory', async () => {
    await openOn({ projectId: 'agent', taskId: 'agent:default' });
    await waitFor(() => expect(directory().value).toBe('/home/dev/syndatis-agent'));
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'llama' } });
    expect(directory().value).toBe('/home/dev/llama.cpp');
    fireEvent.change(directory(), { target: { value: '/srv/mine' } });
    fireEvent.change(screen.getByLabelText('Project'), { target: { value: 'agent' } });
    expect(directory().value).toBe('/srv/mine');
  });

  it("shows the server's refusal, forgets the refused directory and stops offering it", async () => {
    const typo = '/home/dev/syndatis-agenr';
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

    fireEvent.click(screen.getByRole('button', { name: '/home/dev/syndatis-agent' }));
    fireEvent.click(screen.getByTestId('mobile-start'));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith('sess_new'));
    expect(localStorage.getItem(DIR_KEY)).toBe('/home/dev/syndatis-agent');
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
  it('is the last one used, else the Orchestrator, never the internal validator', async () => {
    const { defaultPersonaId } = await import('../../src/mobile/MobileLauncher');
    const ps = [{ id: 'adhoc-workflow-runner' }, { id: 'coder-plus-plus' }, { id: 'orchestrator' }];
    expect(defaultPersonaId(ps, null)).toBe('orchestrator');
    expect(defaultPersonaId(ps, 'coder-plus-plus')).toBe('coder-plus-plus');
    expect(defaultPersonaId(ps, 'gone')).toBe('orchestrator');
    expect(defaultPersonaId([{ id: 'adhoc-workflow-runner' }, { id: 'planner' }])).toBe('planner');
    expect(defaultPersonaId([])).toBe('');
  });
});
