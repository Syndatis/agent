import chalk from 'chalk';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { deletionReport, pickDoomed } from '../../src/commands/projects';
import type { ServerClient } from '../../src/lib/server-client';

beforeAll(() => {
  chalk.level = 0;
});

const project = (id: string, name: string, tasks: Array<{ id: string; name: string }> = []) => ({
  id, name, archived: false, builtin: false, createdAt: '', updatedAt: '',
  tasks: tasks.map((t) => ({ ...t, projectId: id, archived: false, builtin: false, createdAt: '', updatedAt: '' })),
});

describe('projects delete', () => {
  it('prints every count the server reports', () => {
    const text = deletionReport('project', 'Game', {
      deleted: { projectIds: ['game'], taskIds: [] },
      knowledgeDeleted: 3, rulesDeleted: 1, artifactsDeleted: 2, todosDeleted: 4,
      todosKept: [{ list: 'session:sess_test_1' }], sessionsReassigned: 5,
      movedTo: { projectId: 'general', taskId: 'general:default' }, attempts: 2, countsIncomplete: true,
    });
    for (const line of ['finished on attempt 2', 'Knowledge entries destroyed: 3', 'Project rules deleted: 1', 'Artifacts deleted: 2',
      'TODO lists removed: 4', 'session:sess_test_1', 'Sessions moved: 5 → general / general:default', 'removed more than these counts show']) {
      expect(text).toContain(line);
    }
  });

  it('finds a deletion that stopped after the registry step, by id or name', async () => {
    const client = {
      listProjects: vi.fn(async () => [project('general', 'General')]),
      listPendingDeletions: vi.fn(async () => [{ kind: 'project', id: 'game', name: 'My Game', attempts: 1 }]),
    } as unknown as ServerClient;
    await expect(pickDoomed(client, 'my game', undefined)).resolves.toMatchObject({ id: 'game' });
    await expect(pickDoomed(client, 'game', undefined)).resolves.toMatchObject({ name: 'My Game' });
    await expect(pickDoomed(client, 'other', undefined)).rejects.toThrow();
  });

  it('takes a project or task the registry still names', async () => {
    const client = {
      listProjects: vi.fn(async () => [project('game', 'Game', [{ id: 'game:combat', name: 'Combat' }])]),
      listPendingDeletions: vi.fn(async () => []),
    } as unknown as ServerClient;
    await expect(pickDoomed(client, 'Game', 'combat')).resolves.toMatchObject({ id: 'game:combat' });
    expect(client.listPendingDeletions).not.toHaveBeenCalled();
  });
});
