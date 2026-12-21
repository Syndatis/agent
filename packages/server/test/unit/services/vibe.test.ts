import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

import { acpInitializeParams, spawnAcpAgent } from '../../../src/services/agent/acp-peer.js';
import { resetVibeProbe, vibeAuth, vibeEnv, vibeInitializeParams, vibeModels } from '../../../src/services/agent/vibe.js';
import { FAKE_VIBE, fakeVibe } from '../../fixtures/vibe-test.js';

let fake: ReturnType<typeof fakeVibe>;

beforeEach(() => {
  fake = fakeVibe();
  resetVibeProbe();
});
afterEach(() => fake.close());

it('advertises delegated auth only when the client asks for it', async () => {
  for (const [params, expected] of [[acpInitializeParams(), false], [vibeInitializeParams(), true]] as const) {
    const agent = spawnAcpAgent({ command: FAKE_VIBE, args: [], name: 'fake Vibe', missing: 'missing fake', env: vibeEnv(), secrets: [] });
    try {
      const result = await agent.peer.request('initialize', params);
      expect(result.authMethods.some((method: { id: string }) => method.id === 'browser-auth-delegated')).toBe(expected);
    } finally { await agent.stop(); }
  }
});

it('probes a session in the home directory and closes and reaps it without prompting or authenticating', async () => {
  expect(await vibeAuth()).toMatchObject({
    provider: 'mistral-agents', binary: { found: true, path: FAKE_VIBE, version: '3.2.7' }, authenticated: true,
  });
  expect(fake.requests()).toEqual([
    { method: 'initialize', params: acpInitializeParams() },
    { method: 'session/new', params: { cwd: homedir(), mcpServers: [] } },
    { method: 'session/close', params: { sessionId: 'sess-new' } },
  ]);
  expect(fake.pids()).toHaveLength(2);
  for (const pid of fake.pids()) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
});

it('lists aliases and effort settings from the live options and reuses a signed-in probe', async () => {
  const [, catalog] = await Promise.all([vibeAuth(), vibeModels(), vibeModels()]);
  expect(catalog).toEqual({
    models: [
      { id: 'devstral', name: 'Devstral', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      { id: 'small', name: 'devstral-small-latest', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
    ],
    efforts: ['low', 'medium', 'high'],
  });
  await vibeModels();
  expect(fake.requests().filter(({ method }) => method === 'initialize')).toHaveLength(1);
  const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20_001);
  try { await vibeModels(); } finally { now.mockRestore(); }
  expect(fake.requests().filter(({ method }) => method === 'initialize')).toHaveLength(2);
  vi.stubEnv('VIBE_HOME', join(tmpdir(), 'syndatis-fake-vibe-another-home'));
  await vibeModels();
  expect(fake.requests().filter(({ method }) => method === 'initialize')).toHaveLength(3);
});

it('reports -32000 as signed out and does not cache it', async () => {
  vi.stubEnv('FAKE_AUTH_FAIL', '1');
  expect(await vibeAuth()).toMatchObject({ binary: { found: true }, authenticated: false, error: expect.stringContaining('Sign in from') });
  expect(await vibeModels()).toMatchObject({ models: [], warning: expect.stringContaining('Sign in from') });
  expect(fake.requests().map(({ method }) => method)).toEqual(['initialize', 'session/new', 'initialize', 'session/new']);
});

it('warns when the CLI is signed in but offers no model list', async () => {
  vi.stubEnv('FAKE_NO_CONFIG', '1');
  expect(await vibeAuth()).toMatchObject({ authenticated: true });
  expect(await vibeModels()).toEqual({
    models: [], efforts: [],
    warning: 'Mistral Vibe listed no models. Leave the model empty to use the CLI default.',
  });
});

it('leaves the isolated Vibe home and test storage settings in place and withholds server and API secrets', async () => {
  const keys = ['SESSION_SECRET', 'SIDECAR_AUTH_TOKEN', 'SYNDATIS_KB_MCP_TOKEN', 'MISTRAL_API_KEY', 'MISTRAL_CLIENT_API_KEY',
    'VIBE_AUTH_MECHANISM', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'];
  for (const key of keys) vi.stubEnv(key, 'fake-secret');
  expect(vibeEnv()).toMatchObject({ VIBE_TOKEN_STORE: 'file', VIBE_TEST_DISABLE_KEYRING: '1' });
  await vibeAuth();
  const home = process.env.VIBE_HOME!;
  expect(home).not.toBe(join(homedir(), '.vibe'));
  for (const row of fake.logged().filter(({ envNames }) => envNames)) {
    expect(row.vibeHomeInTmp).toBe(true);
    expect(row.vibeHomeHash).toBe(createHash('sha256').update(home).digest('hex'));
    for (const key of keys) expect(row.envNames).not.toContain(key);
  }
});

it('names vibe-acp and the override when an executable cannot start', async () => {
  vi.stubEnv('SYNDATIS_VIBE_BIN', join(fake.dir, 'missing'));
  expect(await vibeAuth()).toMatchObject({
    authenticated: false, binary: { found: false, error: expect.stringMatching(/vibe-acp.*SYNDATIS_VIBE_BIN/) },
  });
});

it('gives up on a version check that does not answer within five seconds', async () => {
  const hang = join(fake.dir, 'vibe-acp');
  writeFileSync(hang, '#!/bin/sh\nexec sleep 30\n', { mode: 0o755 });
  vi.stubEnv('SYNDATIS_VIBE_BIN', hang);
  const started = Date.now();
  const status = await vibeAuth();
  expect(Date.now() - started).toBeLessThan(9_000);
  expect(status).toMatchObject({ authenticated: false, binary: { found: false } });
  expect(status.binary.error).toContain('vibe-acp');
}, 15_000);

it('offers Vibe model aliases, thinking levels and approval modes, minus what the fixture switches remove', async () => {
  const options = async (env: Record<string, string> = {}) => {
    const agent = spawnAcpAgent({ command: FAKE_VIBE, args: [], name: 'fake Vibe', missing: 'missing fake', env: { ...vibeEnv(), ...env }, secrets: [] });
    try {
      await agent.peer.request('initialize', acpInitializeParams());
      const opened = await agent.peer.request('session/new', { cwd: homedir(), mcpServers: [] });
      return opened.configOptions as Array<{ category: string; options?: Array<{ value: string; name?: string; description?: string }> }>;
    } finally { await agent.stop(); }
  };
  type Options = Awaited<ReturnType<typeof options>>;
  const choices = (list: Options, category: string) => list.find((option) => option.category === category)?.options;
  const values = (list: Options, category: string) => choices(list, category)?.map((choice) => choice.value);
  const all = await options();
  expect(all.map((option) => option.category)).toEqual(['model', 'thought_level', 'mode']);
  expect(choices(all, 'model')).toEqual([
    { value: 'devstral', name: 'Devstral', description: 'devstral-latest' },
    { value: 'small', description: 'devstral-small-latest' },
  ]);
  expect(values(all, 'thought_level')).toEqual(['low', 'medium', 'high']);
  expect(values(all, 'mode')).toEqual(['ask', 'accept-edits', 'smart-approve', 'auto-approve']);
  expect(values(await options({ FAKE_NO_ASK: '1' }), 'mode')).toEqual(['accept-edits', 'smart-approve', 'auto-approve']);
  expect(choices(await options({ FAKE_NO_MODE: '1' }), 'mode')).toBeUndefined();
});
