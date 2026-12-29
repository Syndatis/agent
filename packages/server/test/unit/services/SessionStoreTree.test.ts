import { open } from 'sqlite';
import sqlite3 from 'sqlite3';

import { SessionStore } from '../../../src/services/SessionStore.js';

/**
 * A workflow run launched by a chat records the chat that spawned it so the
 * sessions list can nest the run under it. Like projectId/taskId, a later
 * status/snapshot refresh (which carries no scope) must not erase it.
 */
describe('SessionStore — parent_session_id (session tree)', () => {
  const base = {
    executionId: 'exec-1',
    workflowPath: 'wf.json',
    params: '{}',
    status: 'running' as const,
    startTime: new Date().toISOString(),
  };

  test('a run upserted with a parent returns it from getWorkflow and listRecentWorkflows', async () => {
    const db = await open({ filename: ':memory:', driver: sqlite3.Database });
    try {
      const store = new SessionStore(db);
      await store.initialize();
      await store.upsertWorkflow({ ...base, parentSessionId: 'chat-host' });

      expect((await store.getWorkflow('exec-1'))?.parentSessionId).toBe('chat-host');
      const recent = await store.listRecentWorkflows(10);
      expect(recent.find((r) => r.executionId === 'exec-1')?.parentSessionId).toBe('chat-host');
    } finally {
      await db.close();
    }
  });

  test('a later upsert without a parent does NOT erase it', async () => {
    const db = await open({ filename: ':memory:', driver: sqlite3.Database });
    try {
      const store = new SessionStore(db);
      await store.initialize();
      await store.upsertWorkflow({ ...base, parentSessionId: 'chat-host' });
      // A status/snapshot refresh from the run itself carries no parent.
      await store.upsertWorkflow({ ...base, status: 'completed' });

      expect((await store.getWorkflow('exec-1'))?.parentSessionId).toBe('chat-host');
    } finally {
      await db.close();
    }
  });

  test('a run with no parent reads as a root (null)', async () => {
    const db = await open({ filename: ':memory:', driver: sqlite3.Database });
    try {
      const store = new SessionStore(db);
      await store.initialize();
      await store.upsertWorkflow({ ...base });
      expect((await store.getWorkflow('exec-1'))?.parentSessionId ?? null).toBeNull();
    } finally {
      await db.close();
    }
  });

  test('the session id a run started under finds it again, also after a status refresh', async () => {
    const db = await open({ filename: ':memory:', driver: sqlite3.Database });
    try {
      const store = new SessionStore(db);
      await store.initialize();
      await store.upsertWorkflow({ ...base });
      await store.setWorkflowSession('exec-1', 'sess_run');
      await store.upsertWorkflow({ ...base, status: 'completed' });
      expect(await store.executionOfSession('sess_run')).toBe('exec-1');
      expect(await store.executionOfSession('sess_other')).toBeNull();
    } finally {
      await db.close();
    }
  });
});

test('a stored workflow run can be renamed and re-filed', async () => {
  const db = await open({ filename: ':memory:', driver: sqlite3.Database });
  try {
    const store = new SessionStore(db);
    await store.initialize();
    await store.upsertWorkflow({ executionId: 'exec_test_1', workflowPath: 'wf', params: '{}', status: 'completed', startTime: new Date().toISOString(), projectId: 'proj-a', taskId: 'proj-a:default' });
    await store.updateWorkflowStatus('exec_test_1', { title: 'Renamed' });
    await store.updateWorkflowStatus('exec_test_1', { projectId: 'proj-b', taskId: 'proj-b:task-1' });
    const row = await store.getWorkflow('exec_test_1');
    expect(row).toMatchObject({ title: 'Renamed', projectId: 'proj-b', taskId: 'proj-b:task-1', status: 'completed' });
  } finally { await db.close(); }
});
