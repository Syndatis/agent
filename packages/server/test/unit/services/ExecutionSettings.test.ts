import { open } from 'sqlite';
import sqlite3 from 'sqlite3';

import { executionSettings, validateCodingSettings } from '../../../src/services/execution-settings.js';
import { SessionStore } from '../../../src/services/SessionStore.js';

test('rejects malformed settings and unsupported Claude efforts', () => {
  expect(() => executionSettings({ model: 42 } as never)).toThrow('Model');
  expect(() => executionSettings({ effort: 'high"\ninject=true' })).toThrow('effort');
  expect(() => validateCodingSettings('claude-code', { effort: 'ultra' })).toThrow('Claude');
  expect(validateCodingSettings('codex', { effort: 'ultra' })).toEqual({ effort: 'ultra' });
});

test('workflow execution settings survive a later metadata write', async () => {
  const db = await open({ filename: ':memory:', driver: sqlite3.Database });
  try {
    const store = new SessionStore(db);
    await store.initialize();
    const row = { executionId: 'execution', workflowPath: 'test', params: '{}', status: 'running' as const, startTime: new Date().toISOString() };
    await store.upsertWorkflow({ ...row, executionSettings: JSON.stringify({ model: 'chosen', effort: 'high' }) });
    await store.upsertWorkflow({ ...row, status: 'completed' });
    expect((await store.getWorkflow('execution'))?.executionSettings).toBe('{"model":"chosen","effort":"high"}');
  } finally { await db.close(); }
});

test('a saved null model or effort is none chosen, not an invalid one', () => {
  expect(executionSettings({ model: null, effort: null } as never)).toEqual({});
});
