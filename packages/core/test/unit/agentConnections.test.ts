import { afterEach, expect, test, vi } from 'vitest';

import { withoutCliDuplicates } from '../../src/lib/cli-native-tools.js';
import { AgentConnectionError, ConnectionService } from '../../src/services/ConnectionService.js';
import { isAgentProvider, isLLMProvider, isTextConnection, usableTextConnections, type ConnectionConfig } from '../../src/types/connection.js';

const agent: ConnectionConfig = { id: 'cli', name: 'CLI', provider: 'codex' };
const text: ConnectionConfig = { id: 'text', name: 'Text', provider: 'openai' };
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

test('agent providers are chat providers and refuse executor construction and testing', async () => {
  expect(isAgentProvider('codex')).toBe(true);
  expect(isAgentProvider('claude-code')).toBe(true);
  expect(isAgentProvider(undefined)).toBe(false);
  expect(isLLMProvider('claude-code')).toBe(true);
  expect([agent, text, { provider: 'openai-tts' }, null].map((c) => isTextConnection(c as never))).toEqual([false, true, false, false]);
  expect(await ConnectionService.validateConnection(agent)).toEqual({ isValid: true, errors: [] });
  expect((await ConnectionService.validateConnection({ ...agent, reasoningEffort: 3 })).isValid).toBe(false);
  await expect(ConnectionService.createExecutor(agent)).rejects.toBeInstanceOf(AgentConnectionError);
  await expect(ConnectionService.testConnection(agent)).rejects.toBeInstanceOf(AgentConnectionError);
  expect(await ConnectionService.probeModalities(agent)).toMatchObject({ image: false, audio: false, source: 'manual' });
});

test('the pickers offer active text connections only', () => {
  const off: ConnectionConfig = { ...text, id: 'off', active: false };
  expect(usableTextConnections([agent, text, off]).map((c) => c.id)).toEqual(['text']);
});

test('executor defaults prefer active text, then environment, then first active text, or none', async () => {
  vi.spyOn(ConnectionService, 'getDefaultNativeConnectionId').mockReturnValue(undefined);
  vi.spyOn(ConnectionService, 'getStarredConnectionId').mockReturnValue(agent.id);
  vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id) => id === agent.id ? agent : id === text.id ? text : null);
  const listing = vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([agent, { ...text, active: false }]);
  vi.stubEnv('DEFAULT_CONNECTION_ID', text.id);
  expect(await ConnectionService.getDefaultExecutorConnectionId()).toBe(text.id);
  vi.stubEnv('DEFAULT_CONNECTION_ID', 'missing');
  expect(await ConnectionService.getDefaultExecutorConnectionId()).toBeUndefined();
  listing.mockResolvedValue([agent, text]);
  expect(await ConnectionService.getDefaultExecutorConnectionId()).toBe(text.id);
  vi.mocked(ConnectionService.getStarredConnectionId).mockReturnValue(text.id);
  expect(await ConnectionService.getDefaultExecutorConnectionId()).toBe(text.id);
});

test('a chosen native default wins over a starred CLI default and the first text connection on disk', async () => {
  // With the star on a CLI connection, one-shot requests used to go to the
  // first active text connection on disk, which may be out of credit.
  const outOfCredit: ConnectionConfig = { id: 'a-mistral', name: 'Mistral', provider: 'mistral' };
  const chosen: ConnectionConfig = { id: 'z-chosen', name: 'Chosen', provider: 'openai-compatible' };
  const all = [agent, outOfCredit, chosen];
  vi.spyOn(ConnectionService, 'getStarredConnectionId').mockReturnValue(agent.id);
  vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id) => all.find((c) => c.id === id) ?? null);
  vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue(all);
  const native = vi.spyOn(ConnectionService, 'getDefaultNativeConnectionId').mockReturnValue(undefined);

  expect(await ConnectionService.resolveDefaultNative()).toEqual({ chosenId: null, effectiveId: outOfCredit.id, source: 'first-active' });

  native.mockReturnValue(chosen.id);
  expect(await ConnectionService.resolveDefaultNative()).toEqual({ chosenId: chosen.id, effectiveId: chosen.id, source: 'native' });
  expect(await ConnectionService.getDefaultExecutorConnectionId()).toBe(chosen.id);

  // Deactivated, the chosen one is skipped but still reported as chosen.
  chosen.active = false;
  expect(await ConnectionService.resolveDefaultNative()).toEqual({ chosenId: chosen.id, effectiveId: outOfCredit.id, source: 'first-active' });
  chosen.active = true;

  // A text star is the fallback when nothing is chosen.
  native.mockReturnValue(undefined);
  vi.mocked(ConnectionService.getStarredConnectionId).mockReturnValue(chosen.id);
  expect(await ConnectionService.resolveDefaultNative()).toEqual({ chosenId: null, effectiveId: chosen.id, source: 'starred' });
});

test('a default set only in the environment is reported as the environment, not the star', async () => {
  vi.spyOn(ConnectionService, 'getDefaultNativeConnectionId').mockReturnValue(undefined);
  vi.spyOn(ConnectionService, 'getStarredConnectionId').mockReturnValue(undefined);
  vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id) => (id === text.id ? text : null));
  vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([text]);
  vi.stubEnv('DEFAULT_CONNECTION_ID', text.id);
  expect(await ConnectionService.resolveDefaultNative()).toEqual({ chosenId: null, effectiveId: text.id, source: 'environment' });
});

test('the native default must be an existing text connection', async () => {
  vi.spyOn(ConnectionService, 'getConnection').mockImplementation(async (id) =>
    id === agent.id ? agent : id === 'tts' ? { id: 'tts', name: 'TTS', provider: 'openai-tts' } : null);
  await expect(ConnectionService.setDefaultNativeConnectionId(agent.id)).rejects.toMatchObject({ status: 400, message: expect.stringContaining('Codex CLI') });
  await expect(ConnectionService.setDefaultNativeConnectionId('tts')).rejects.toMatchObject({ status: 400 });
  await expect(ConnectionService.setDefaultNativeConnectionId('missing')).rejects.toMatchObject({ status: 400 });
});

test('filters the tools both CLIs provide themselves but keeps shared knowledge and TODO', () => {
  const tools = ['fs_read', 'shell_exec', 'task_list', 'todo_list', 'kb_query', 'deliverable_publish'].map((name) => ({ name }));
  expect(withoutCliDuplicates(tools).map((t) => t.name)).toEqual(['todo_list', 'kb_query', 'deliverable_publish']);
});
