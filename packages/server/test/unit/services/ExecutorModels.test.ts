import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { query } from '@anthropic-ai/claude-agent-sdk';

import { getAgentLogin, startAgentLogin } from '../../../src/services/agent/login.js';
import { resetVibeProbe } from '../../../src/services/agent/vibe.js';
import { claudeModels, codexModels, getExecutorModels, invalidateExecutorModels } from '../../../src/services/ExecutorModels.js';
import { fakeVibe } from '../../fixtures/vibe-test.js';

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: vi.fn() }));

let directory: string;
beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'model-catalog-')); });
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); rmSync(directory, { recursive: true, force: true }); });

test('Claude discovers model capabilities without sending a prompt and closes its query', async () => {
  const close = vi.fn();
  vi.mocked(query).mockReturnValue({ supportedModels: async () => [{ value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: ['low', 'high'] }], close } as never);
  expect(await claudeModels()).toEqual([{ id: 'sonnet', name: 'Sonnet', efforts: ['low', 'high'] }]);
  const { prompt, options } = vi.mocked(query).mock.calls[0][0];
  expect(options).toMatchObject({ persistSession: false, strictMcpConfig: true, tools: [], settingSources: [] });
  const iterator = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
  expect(await iterator.next()).toEqual({ done: true, value: undefined });
  expect(close).toHaveBeenCalled();
});

test('Codex reads all model pages with their exact effort levels without starting a task', async () => {
  // `.cjs`: an extensionless script is ESM under a `"type": "module"` package
  // scope, which a TMPDIR inside this checkout puts it in, and `require` fails.
  const executable = join(directory, 'codex.cjs');
  writeFileSync(executable, `#!/usr/bin/env node
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'initialized') return;
  if (message.method === 'initialize') { console.log(JSON.stringify({id:message.id,result:{}})); return; }
  if (message.method !== 'model/list') throw Error('Unexpected task operation');
  const second = !!message.params.cursor;
  console.log(JSON.stringify({id:message.id,result:{data:[{model:second?'second-model':'first-model',displayName:'Available',supportedReasoningEfforts:[{reasoningEffort:'ultra'}],defaultReasoningEffort:'ultra'}],nextCursor:second?null:'page-2'}}));
});
`, { mode: 0o700 });
  vi.stubEnv('SYNDATIS_CODEX_BIN', executable);
  expect(await codexModels()).toEqual(['first-model', 'second-model'].map((id) => ({ id, name: 'Available', efforts: ['ultra'], defaultEffort: 'ultra' })));
  expect((await getExecutorModels('codex')).defaultModel).toBe('gpt-6.2-sol');
});

test('keeps the configured Opus default available when discovery fails', async () => {
  vi.mocked(query).mockImplementation(() => { throw new Error('Offline'); });
  expect(await getExecutorModels('claude-code')).toMatchObject({ defaultModel: 'opus', models: [], warning: expect.any(String) });
});

test('a Mistral model that does not reason is offered no effort', async () => {
  const { ConnectionService } = await import('@syndatis-agent/core/services');
  const { ModelService } = await import('../../../src/services/ModelService.js');
  vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue({ id: 'm1', name: 'Mistral', provider: 'mistral', model: 'mistral-large-latest', apiKey: 'k' } as never);
  vi.spyOn(ModelService, 'listMistralModels').mockResolvedValue([
    { id: 'mistral-large-latest', reasoning: false },
    { id: 'mistral-large-4', reasoning: true },
  ]);
  const catalog = await getExecutorModels('syndatis', 'm1');
  expect(catalog.models.map((m) => [m.id, m.efforts])).toEqual([
    ['mistral-large-latest', []],
    ['mistral-large-4', ['none', 'minimal', 'low', 'medium', 'high', 'xhigh']],
  ]);
});

test('a connection\'s own effort is the default of each model that takes it', async () => {
  const { ConnectionService } = await import('@syndatis-agent/core/services');
  const { ModelService } = await import('../../../src/services/ModelService.js');
  vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue({ id: 'm2', name: 'Mistral', provider: 'mistral', model: 'mistral-large-4', reasoningEffort: 'high', apiKey: 'k' } as never);
  vi.spyOn(ModelService, 'listMistralModels').mockResolvedValue([
    { id: 'mistral-large-4', reasoning: true },
    { id: 'mistral-large-latest', reasoning: false },
  ]);
  const catalog = await getExecutorModels('syndatis', 'm2');
  expect(catalog.models.map((m) => [m.id, m.defaultEffort])).toEqual([
    ['mistral-large-4', 'high'],
    ['mistral-large-latest', undefined],
  ]);
});

test('a finished Vibe sign-in makes the next model fetch probe again instead of the signed-out catalog', async () => {
  const fake = fakeVibe();
  resetVibeProbe(); invalidateExecutorModels('mistral-agents');
  try {
    vi.stubEnv('FAKE_AUTH_FAIL', '1');
    expect(await getExecutorModels('mistral-agents')).toMatchObject({ models: [], warning: expect.stringContaining('Sign in from') });
    vi.stubEnv('FAKE_AUTH_FAIL', '0');
    const login = await startAgentLogin('mistral-agents');
    await vi.waitFor(() => expect(getAgentLogin(login.id)?.state).toBe('succeeded'));
    expect((await getExecutorModels('mistral-agents')).models.map((model) => model.id)).toEqual(['devstral', 'small']);
  } finally { resetVibeProbe(); invalidateExecutorModels('mistral-agents'); fake.close(); }
});
