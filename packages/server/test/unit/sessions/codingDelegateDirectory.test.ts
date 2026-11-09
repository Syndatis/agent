/**
 * Where a delegated Claude Code / Codex run starts. The server's own working
 * directory is never a candidate: that fallback put every delegate from a chat
 * without a directory into this repository, whatever its project.
 */
vi.mock('@syndatis-agent/core/services', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@syndatis-agent/core/services')>()),
  getWorkspaceRegistry: () => ({
    getProject: (id: string) => ({ lemonade: { id, defaultDirectory: '/home/dev/lemonade' }, 'llama-cpp': { id } } as Record<string, unknown>)[id],
  }),
}));

import { codingDelegateDirectory, codingDelegateLabel } from '../../../src/sessions/SessionManager.js';

test('the directory the call asked for, then the chat\'s own, then the project default', () => {
  const scope = { projectId: 'lemonade' };
  expect(codingDelegateDirectory({ directory: '/w/tree', projectDirectory: '/chat', scope })).toBe('/w/tree');
  expect(codingDelegateDirectory({ projectDirectory: '/chat', scope })).toBe('/chat');
  expect(codingDelegateDirectory({ scope })).toBe('/home/dev/lemonade');
});

test('with none of them there is no directory, rather than the server\'s own', () => {
  expect(codingDelegateDirectory({ scope: { projectId: 'llama-cpp' } })).toBeUndefined();
  expect(codingDelegateDirectory({})).toBeUndefined();
});

test('the run\'s box names what it runs on, and that read-only Claude Code has no shell', () => {
  expect(codingDelegateLabel('claude-code', 'opus', 'high', 'read-only')).toBe('Claude Code · opus · high · read-only, no shell');
  expect(codingDelegateLabel('claude-code', undefined, undefined, 'workspace-write')).toBe('Claude Code');
  expect(codingDelegateLabel('codex', 'gpt-6.1-sol', 'xhigh', 'read-only')).toBe('Codex · gpt-6.1-sol · xhigh · read-only');
  expect(codingDelegateLabel('codex', undefined, undefined, 'workspace-write')).toBe('Codex');
});
