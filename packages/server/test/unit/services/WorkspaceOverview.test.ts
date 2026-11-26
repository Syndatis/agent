import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { getWorkspaceRegistry, setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { createCoordinatorTools } from '../../../src/services/coordinator-tools.js';
import { WorkspaceOverview } from '../../../src/services/WorkspaceOverview.js';

let dir: string;
let store: ChatHistoryStore;
beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'workspace-overview-'));
  setWorkspaceRegistry(new WorkspaceRegistry(join(dir, 'workspace.json')));
  getWorkspaceRegistry().ensureDefaults();
  store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
});
afterEach(async () => { await store.close(); setWorkspaceRegistry(null); rmSync(dir, { recursive: true, force: true }); });

test('merges persisted history with current sessions and keeps task status independent of run status', async () => {
  const registry = getWorkspaceRegistry();
  const project = registry.createProject({ name: 'Example' });
  const task = registry.createTask({ name: 'Feature', projectId: project.id });
  registry.updateTask(task.id, { status: 'blocked', statusNote: 'Awaiting review', nextStep: 'Review the patch' });
  await store.write({ sessionId: 'old', agentConfig: { externalProvider: 'codex' }, projectId: project.id, taskId: task.id, activityStatus: 'running', messages: [{ role: 'assistant', content: 'Tests passed.' }] });
  const live = { id: 'old', type: 'chat', status: 'completed', updatedAt: new Date().toISOString(), metadata: { externalProvider: 'codex', projectId: project.id, taskId: task.id } };
  // The list carries heads only; the summary comes from the live session.
  const manager = { listSessions: () => [live], getSession: () => ({ lastAssistantText: () => 'Patch ready for review.' }) };
  const service = new WorkspaceOverview(manager as never, store);
  const data = await service.get(project.id, task.id);
  expect(data.sessions).toHaveLength(1);
  expect(data.sessions[0]).toMatchObject({ status: 'completed', summary: 'Patch ready for review.', kind: 'codex' });
  expect(data.projects.find((p) => p.id === project.id)?.tasks.find((t) => t.id === task.id)?.status).toBe('blocked');
  manager.listSessions = () => [];
  expect((await service.get()).sessions[0].status).toBe('interrupted');
  expect((await service.get('general')).sessions).toHaveLength(0);
});

test('coordinator launch returns immediately, preserves scope, and does not inherit write access', async () => {
  const sendMessage = vi.fn().mockResolvedValue(undefined);
  const manager = { createCodingSession: vi.fn().mockResolvedValue('coding-1'), getSession: () => ({ status: 'running', sendMessage }) };
  const tool = createCoordinatorTools(manager as never).find((t) => t.name === 'workspace_launch')!;
  const result = await tool.executor({ kind: 'codex', prompt: 'Review the changes', projectDirectory: dir, projectId: 'general', taskId: 'general:default' });
  expect(manager.createCodingSession).toHaveBeenCalledWith(expect.objectContaining({ provider: 'codex', access: 'read-only', projectId: 'general', taskId: 'general:default' }));
  expect(sendMessage).toHaveBeenCalledWith('Review the changes');
  expect(result).toMatchObject({ endsTurn: true });
});

test('coordinator rejects mismatched scope and invalid status without changing the registry', async () => {
  const other = getWorkspaceRegistry().createProject({ name: 'Other' });
  const tools = createCoordinatorTools({} as never);
  const update = tools.find((t) => t.name === 'workspace_update')!;
  expect(await update.executor({ projectId: 'general', taskId: `${other.id}:default`, status: 'done', statusNote: 'Done' })).toContain('does not belong');
  expect(await update.executor({ projectId: 'general', status: 'invented', statusNote: 'Done' })).toContain('status must');
  expect(getWorkspaceRegistry().getProject('general')?.status).toBeUndefined();
});

test('a workflow run started this boot is listed once, under its session, with what its stored row knows', async () => {
  const project = getWorkspaceRegistry().createProject({ name: 'Review' });
  const now = new Date().toISOString();
  const live = { id: 'sess_wf', type: 'workflow', status: 'running', createdAt: now, updatedAt: now, metadata: { executionId: 'exec_1', workflowPath: 'adversarial-review' } };
  const manager = { listSessions: () => [live], getSession: () => ({ lastAssistantText: () => undefined }) };
  const workflows = { listRecentWorkflows: async () => [{
    executionId: 'exec_1', workflowPath: 'adversarial-review', title: 'Review the parser', status: 'running',
    startTime: now, updatedAt: now, projectId: project.id, taskId: `${project.id}:default`, parentSessionId: 'sess_chat',
  }] };
  const data = await new WorkspaceOverview(manager as never, store, workflows as never).get();
  expect(data.sessions.map((s) => `${s.id}:${s.status}`)).toEqual(['sess_wf:running']);
  expect(data.sessions[0]).toMatchObject({ kind: 'workflow', title: 'Review the parser', projectId: project.id, parentSessionId: 'sess_chat' });
});
