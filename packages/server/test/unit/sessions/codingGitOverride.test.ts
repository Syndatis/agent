import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createSubagentsPlugin } from '@syndatis-agent/core/plugins/builtin/subagents/index';
import { setWorkspaceRegistry, WorkspaceRegistry } from '@syndatis-agent/core/services';

import { ChatHistoryStore } from '../../../src/services/ChatHistoryStore.js';
import { SessionManager } from '../../../src/sessions/SessionManager.js';

test.each([undefined, false, true])('preserves operator override %s through session creation and storage', async (skipGitRepoCheck) => {
  const dir = mkdtempSync(join(tmpdir(), 'coding-override-'));
  setWorkspaceRegistry(new WorkspaceRegistry(join(dir, 'workspace.json')));
  const store = new ChatHistoryStore(join(dir, 'chat.db'));
  await store.initialize();
  const manager = new SessionManager({} as never, store);
  try {
    const id = await manager.createCodingSession({ provider: 'codex', projectDirectory: dir, skipGitRepoCheck });
    expect(manager.getSession(id)?.getHead().metadata?.skipGitRepoCheck).toBe(skipGitRepoCheck);
    expect((await store.getHistory(id)).agentConfig?.skipGitRepoCheck).toBe(skipGitRepoCheck);
    await manager.getSession(id)!.shutdown();
  } finally {
    await store.close();
    setWorkspaceRegistry(null);
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the model-facing coding delegation has no repository-check override', () => {
  const tool = createSubagentsPlugin().tools.find((t) => t.name === 'run_coding_agent')!;
  // `todo` names the TODO element the delegation carries out; still nothing about the repository check.
  expect(tool.parameters?.map((p) => p.name)).toEqual(['provider', 'instruction', 'access', 'title', 'todo', 'directory', 'model', 'effort']);
});
