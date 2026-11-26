import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve } from 'node:path';

import BaseLLMExecutor from '@syndatis-agent/core/classes/BaseLLMExecutor';
import type { Response } from '@syndatis-agent/core/classes/LLMExecutor';
import { FileService } from '@syndatis-agent/core/services';
import { defaultSettings, RISK_DIMENSIONS, type RiskScores } from '@syndatis-agent/permissions';

import { SSEStreamInstrumentation } from '../../../src/instrumentation/SSEStreamInstrumentation.js';
import { NativePermissions, nativePermissions } from '../../../src/services/NativePermissions.js';
import { ChatSession } from '../../../src/sessions/ChatSession.js';

class ToolChat extends BaseLLMExecutor {
  async executeStreaming(): Promise<Response> {
    return { content: String(await this.executeTool({ name: 'shell_exec', arguments: { command: 'rm data' } })) };
  }
}
let dir: string;
beforeEach(async () => {
  const root = resolve('../../.synagent/scratch/native-permissions/chat-tests');
  await mkdir(root, { recursive: true }); dir = await mkdtemp(root + '/case-');
  vi.spyOn(FileService, 'getSynagentDir').mockReturnValue(dir);
});
afterEach(async () => { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });
async function chat(rulesOnly = false) {
  const scores = { ...Object.fromEntries([...RISK_DIMENSIONS, 'needsMoreContext'].map(key => [key, 0])), accidentalRemoval: 0.9 } as RiskScores;
  const permissions = new NativePermissions(dir + '/permissions.json', vi.fn(async () => scores));
  const settings = defaultSettings(); settings.mode = rulesOnly ? 'rules' : 'rules-and-decision'; settings.activePackId = rulesOnly ? 'no-shell' : 'unrestricted';
  await permissions.saveSettings(settings);
  vi.spyOn(nativePermissions, 'authorize').mockImplementation(permissions.authorize.bind(permissions));
  vi.spyOn(nativePermissions, 'snapshot').mockImplementation(permissions.snapshot.bind(permissions));
  vi.spyOn(nativePermissions, 'subscribe').mockImplementation(permissions.subscribe.bind(permissions));
  vi.spyOn(nativePermissions, 'decide').mockImplementation(permissions.decide.bind(permissions));
  const executor = new ToolChat(); const execute = vi.fn(async () => 'command executed');
  executor.addTool({ name: 'shell_exec', description: 'Run a command', parameters: [], executor: execute });
  const sse = new SSEStreamInstrumentation(); const session = new ChatSession('native-test', executor, sse, { title: 'Permission test' });
  return { permissions, session, execute, sse };
}

test('native ChatSession waits before dispatch and resumes only the approved call', async () => {
  const { permissions, session, execute, sse } = await chat();
  const run = session.sendMessage('Inspect the files.');
  await vi.waitFor(() => expect(permissions.snapshot().pending).toHaveLength(1));
  expect(session.status).toBe('waiting-input'); expect(execute).not.toHaveBeenCalled();
  const row = permissions.snapshot().pending[0]; expect(row.sessionTitle).toBe('Permission test');
  const input = session.getPendingInput();
  expect(input?.type).toBe('human_input_required');
  expect((input?.data as any).kind).toBe('tool-permission');
  expect(session.provideInput(`permission:allow:${row.id}`)).toBe(true);
  await run;
  expect(session.getPendingInput()).toBeUndefined();
  expect(session.provideInput(`permission:allow:${row.id}`)).toBe(false);
  expect(execute).toHaveBeenCalledExactlyOnceWith({ command: 'rm data' }); expect(session.status).toBe('idle');
  expect(sse.getRecentEvents(100).some(event => event.type === 'executor_notice' && String((event.data as any).message).includes('Allowed once'))).toBe(true);
});

test('native ChatSession rule denials return a result without running the command', async () => {
  const { session, execute, permissions } = await chat(true);
  await session.sendMessage('Inspect the files.');
  expect(execute).not.toHaveBeenCalled(); expect(permissions.snapshot().pending).toEqual([]);
  expect(session.getMessages().at(-1)?.content).toContain('[permissions]');
});

test('stopping native ChatSession cancels its popup request and never dispatches the command', async () => {
  const { permissions, session, execute } = await chat();
  const run = session.sendMessage('Inspect the files.'); const rejected = expect(run).rejects.toThrow();
  await vi.waitFor(() => expect(permissions.snapshot().pending).toHaveLength(1));
  const id = permissions.snapshot().pending[0].id;
  session.interrupt('stop'); await rejected;
  expect(execute).not.toHaveBeenCalled(); expect(permissions.snapshot().pending).toEqual([]); expect(permissions.decide(id, true)).toBe(false);
});
