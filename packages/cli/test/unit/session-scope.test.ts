import { describe, expect, it, vi } from 'vitest';

import {
  buildChatParams,
  buildWorkflowParams,
  type SessionCommandOptions,
} from '../../src/commands/session';
import type { ProjectWithTasks, ServerClient } from '../../src/lib/server-client';

const projects: ProjectWithTasks[] = [
  {
    id: 'my-rpg-engine',
    name: 'My RPG Engine',
    archived: false,
    builtin: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    tasks: [
      {
        id: 'my-rpg-engine:combat',
        projectId: 'my-rpg-engine',
        name: 'Combat',
        archived: false,
        builtin: false,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  },
];

function fakeClient(overrides: Partial<Record<keyof ServerClient, unknown>> = {}) {
  const listProjects = vi.fn().mockResolvedValue(projects);
  const client = {
    listProjects,
    listPersonas: vi.fn().mockResolvedValue([]),
    getPersona: vi.fn(),
    listConnections: vi.fn().mockResolvedValue([]),
    getDefaultConnectionId: vi.fn().mockResolvedValue(undefined),
    listWorkflows: vi.fn().mockResolvedValue([{ id: 'code-researcher', config: { name: 'Research' } }]),
    ...overrides,
  };
  return { client: client as unknown as ServerClient, listProjects };
}

/** Headless keeps the pickers out of the way; only the scope is under test. */
const base: SessionCommandOptions = { headless: true };

describe('session scope flags', () => {
  it('puts the resolved ids on a chat payload', async () => {
    const { client } = fakeClient();
    const params = await buildChatParams(client, {
      ...base,
      project: 'my rpg engine',
      task: 'Combat',
    });
    expect(params).toMatchObject({
      type: 'chat',
      projectId: 'my-rpg-engine',
      taskId: 'my-rpg-engine:combat',
    });
  });

  it('puts the resolved ids on a workflow payload', async () => {
    const { client } = fakeClient();
    const params = await buildWorkflowParams(client, {
      ...base,
      workflow: 'code-researcher',
      task: 'my-rpg-engine:combat',
    });
    expect(params).toMatchObject({
      type: 'workflow',
      workflowId: 'code-researcher',
      projectId: 'my-rpg-engine',
      taskId: 'my-rpg-engine:combat',
    });
  });

  it('keeps the directory and the project apart', async () => {
    const { client } = fakeClient();
    const params = await buildChatParams(client, {
      ...base,
      project: 'my-rpg-engine',
      projectFolder: '/work/checkout',
    });
    expect(params).toMatchObject({
      projectDirectory: '/work/checkout',
      projectId: 'my-rpg-engine',
    });
    expect(params).not.toHaveProperty('taskId');
  });

  it('sends no ids and asks the registry nothing when the flags are absent', async () => {
    const { client, listProjects } = fakeClient();
    const params = await buildChatParams(client, base);
    expect(params).not.toHaveProperty('projectId');
    expect(params).not.toHaveProperty('taskId');
    expect(listProjects).not.toHaveBeenCalled();
  });

  it('sends a persona chat as the persona id alone, for the server to fill in', async () => {
    const findPersona = vi.fn();
    const { client } = fakeClient({ findPersona });
    const params = await buildChatParams(client, { ...base, persona: 'coder', projectFolder: '/work/checkout' });
    expect(params).toEqual({ type: 'chat', personaId: 'coder', connectionId: undefined, projectDirectory: '/work/checkout' });
    expect(findPersona).not.toHaveBeenCalled();
    // An explicit connection still wins over the persona's own.
    expect(await buildChatParams(client, { ...base, persona: 'coder', connection: 'local' })).toMatchObject({ personaId: 'coder', connectionId: 'local' });
  });

  it('fails loudly on a name the registry does not have', async () => {
    const { client } = fakeClient();
    await expect(buildChatParams(client, { ...base, project: 'nope' })).rejects.toThrow(
      /unknown project 'nope'\. Available projects: My RPG Engine \(my-rpg-engine\)/,
    );
  });
});
