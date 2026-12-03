/**
 * What the settings pages ask about `agy` (services/agent/antigravity.ts),
 * against the fake ACP agent: its version, whether it is signed in, the models
 * it offers, and the ACP helpers they use. The live CLI is not exercised here.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import { join, resolve } from 'node:path';

import { supportsParentDeathSignal } from '@syndatis-agent/core/lib/child-reaper';

import { configChoices, findConfigOption, redact } from '../../../src/services/agent/acp-peer.js';
import { antigravityAuth, antigravityBinary, antigravityModels, antigravityUsage, mapAntigravityUsage, parseAgyModels, resetAntigravityProbe } from '../../../src/services/agent/antigravity.js';
import { getAgentUsage, invalidateAgentUsage } from '../../../src/services/agent/usage.js';

const FAKE = resolve(__dirname, '../../fixtures/fake-acp-agent.mjs');
const SCRATCH = resolve(__dirname, '../../../../../.synagent/scratch/coding-providers/antigravity');
let dir: string;
let logFile: string;

beforeAll(() => { supportsParentDeathSignal(); });
beforeEach(() => {
  mkdirSync(SCRATCH, { recursive: true });
  dir = mkdtempSync(join(SCRATCH, 'status-'));
  logFile = join(dir, 'requests.log');
  vi.stubEnv('SYNDATIS_AGY_BIN', FAKE);
  vi.stubEnv('FAKE_LOG', logFile);
  resetAntigravityProbe();
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

const logged = (): Array<{ method?: string; params?: any; argv?: string[] }> => readFileSync(logFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
const methods = () => logged().filter((entry) => entry.method).map((entry) => entry.method);

describe('antigravityBinary', () => {
  it('is agy unless SYNDATIS_AGY_BIN names another', () => {
    vi.stubEnv('SYNDATIS_AGY_BIN', '');
    expect(antigravityBinary()).toBe('agy');
    vi.stubEnv('SYNDATIS_AGY_BIN', '/opt/agy');
    expect(antigravityBinary()).toBe('/opt/agy');
  });
});

describe('antigravityAuth', () => {
  it('reports the version and a signed-in CLI, found by opening and closing one session in the home directory', async () => {
    const status = await antigravityAuth();
    expect(status).toMatchObject({ provider: 'antigravity', binary: { found: true, path: FAKE, version: '1.2.3' }, authenticated: true,
      // The plan is what the agent says in session/new, not read from any credential.
      account: { plan: 'Fake Pro' } });
    expect(status.error).toBeUndefined();
    expect(methods()).toEqual(['initialize', 'session/new', 'session/close']);
    expect(logged().find((entry) => entry.method === 'session/new')!.params).toEqual({ cwd: os.homedir(), mcpServers: [] });
    // The probe is the plain command: no sandbox, no permission flags.
    expect(logged().find((entry) => entry.argv && entry.argv[0] === 'acp')!.argv).toEqual(['acp']);
  });

  it('says to sign in when the CLI asks for authentication', async () => {
    vi.stubEnv('FAKE_AUTH_FAIL', '1');
    const status = await antigravityAuth();
    expect(status).toMatchObject({ binary: { found: true, version: '1.2.3' }, authenticated: false, error: expect.stringContaining('agy acp --login') });
  });

  it('reports a missing binary without starting a probe', async () => {
    vi.stubEnv('SYNDATIS_AGY_BIN', join(dir, 'no-such-agy'));
    const status = await antigravityAuth();
    expect(status).toMatchObject({ binary: { found: false, path: join(dir, 'no-such-agy') }, authenticated: false });
    expect(status.error).toContain('was not found');
  });

  it('reads a version out of whatever the CLI prints, and a CLI that prints none still counts as found', async () => {
    vi.stubEnv('FAKE_VERSION_OUTPUT', '\u001b[1mAntigravity CLI\u001b[0m v0.9.14-beta.2');
    expect((await antigravityAuth()).binary.version).toBe('0.9.14-beta.2');
    resetAntigravityProbe();
    vi.stubEnv('FAKE_VERSION_OUTPUT', '');
    expect((await antigravityAuth()).binary).toMatchObject({ found: true });
  });

  it('asks a signed-in CLI once in 20 s at most, and a CLI that is not signed in each time', async () => {
    await antigravityAuth();
    await antigravityAuth();
    expect(methods().filter((method) => method === 'initialize')).toHaveLength(1);
    resetAntigravityProbe();
    vi.stubEnv('FAKE_AUTH_FAIL', '1');
    await antigravityAuth();
    await antigravityAuth();
    expect(methods().filter((method) => method === 'initialize')).toHaveLength(3);
  });

  it('gives callers that ask together one process', async () => {
    await Promise.all([antigravityAuth(), antigravityModels(), antigravityAuth()]);
    expect(methods().filter((method) => method === 'initialize')).toHaveLength(1);
  });
});

describe('antigravityModels', () => {
  it('lists the models and efforts of the CLI’s own configuration options', async () => {
    const catalog = await antigravityModels();
    expect(catalog).toEqual({
      models: [
        { id: 'agy-flash', name: 'Flash', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
        { id: 'agy-pro', name: 'Pro', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' },
      ],
      efforts: ['low', 'medium', 'high'],
    });
  });

  it('falls back to the output of agy models when the session offers no options', async () => {
    vi.stubEnv('FAKE_NO_CONFIG', '1');
    vi.stubEnv('FAKE_MODELS_OUTPUT', 'Available models\ngemini-3-pro   Gemini 3 Pro\n- gemini-3-flash (default)\n');
    const catalog = await antigravityModels();
    expect(catalog.models.map((model) => [model.id, model.name])).toEqual([['gemini-3-pro', 'Gemini 3 Pro'], ['gemini-3-flash', 'gemini-3-flash']]);
    expect(catalog.warning).toBeUndefined();
  });

  it('is empty with a warning that says why when nothing can be listed', async () => {
    vi.stubEnv('FAKE_AUTH_FAIL', '1');
    const catalog = await antigravityModels();
    expect(catalog.models).toEqual([]);
    expect(catalog.warning).toContain('agy acp --login');
    expect(catalog.warning).toContain('Enter a model ID');
  });

  it('is empty with a plain warning when a signed-in CLI lists nothing', async () => {
    vi.stubEnv('FAKE_NO_CONFIG', '1');
    const catalog = await antigravityModels();
    expect(catalog).toMatchObject({ models: [], warning: expect.stringContaining('listed no models') });
  });
});

describe('parseAgyModels', () => {
  it.each([
    ['one id a line', 'gemini-3-pro\ngemini-3-flash\n', ['gemini-3-pro', 'gemini-3-flash']],
    ['a table with a header and a rule', 'ID   NAME\n---  ----\nagy-pro  Pro\nagy-flash  Flash\n', ['agy-pro', 'agy-flash']],
    ['bullets, colours and a default mark', '\u001b[32m* agy-pro\u001b[0m (default)\n- agy-flash\n', ['agy-pro', 'agy-flash']],
    ['pipes', '| agy-pro | Pro |\n', ['agy-pro']],
    ['agy 1.5.22 output: a progress line, then id and name by tab', 'Fetching available models...\ngemini-4-neon-high\tGemini 4 Neon (High)\nclaude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)\n', ['gemini-4-neon-high', 'claude-sonnet-5-5-low']],
    ['prose', 'No models are available. Sign in first.\nError: not signed in\n', []],
  ])('reads %s', (_label, output, ids) => {
    expect(parseAgyModels(output).map((row) => row.id)).toEqual(ids);
  });

  it('keeps the name beside an id', () => {
    expect(parseAgyModels('agy-pro  Pro (best)\nagy-flash | Flash')).toEqual([{ id: 'agy-pro', name: 'Pro (best)' }, { id: 'agy-flash', name: 'Flash' }]);
  });
});

describe('the ACP configuration helpers', () => {
  it('read flat and grouped choices', () => {
    expect(configChoices({ id: 'm', options: [{ value: 'a', name: 'A' }, { value: 'b' }] })).toEqual([{ value: 'a', name: 'A' }, { value: 'b', name: 'b' }]);
    expect(configChoices({ id: 'm', options: [{ group: 'g', name: 'G', options: [{ value: 'a', name: 'A', description: 'd' }] }, { value: 'b', name: 'B' }] }))
      .toEqual([{ value: 'a', name: 'A', description: 'd' }, { value: 'b', name: 'B' }]);
    expect(configChoices({ id: 'm' })).toEqual([]);
  });

  it('find an option by category, then by what its id or name says, and never take a mode for a model', () => {
    const options = [
      { id: 'mode', name: 'Mode', category: 'mode', type: 'select', options: [] },
      { id: 'reasoning_effort', name: 'Reasoning', type: 'select', options: [] },
      { id: 'llm', name: 'Model', type: 'select', options: [] },
    ];
    expect(findConfigOption(options, 'model')?.id).toBe('llm');
    expect(findConfigOption(options, 'thought_level')?.id).toBe('reasoning_effort');
    expect(findConfigOption([{ id: 'a', category: 'thought_level', type: 'select' }, { id: 'model', type: 'select' }], 'thought_level')?.id).toBe('a');
    expect(findConfigOption([{ id: 'mode_model', category: 'mode', type: 'select' }], 'model')).toBeUndefined();
    expect(findConfigOption([{ id: 'model', type: 'boolean' }], 'model')).toBeUndefined();
    expect(findConfigOption(undefined, 'model')).toBeUndefined();
  });
});

describe('redact', () => {
  it('masks a handed-over token and what looks like a credential', () => {
    expect(redact('sent Bearer abc.def-123 and secret-token-value', ['secret-token-value'])).toBe('sent Bearer [hidden] and [hidden]');
    expect(redact('key AIzaSyA1234567890abcdef and ya29.a0AfH6SMB-xyz')).toBe('key [hidden] and [hidden]');
    expect(redact('plain text')).toBe('plain text');
  });
});

// What `agy -p /usage --output-format json` and `/credits` printed on agy 1.5.22 (Google AI Pro), trimmed of prose.
const USAGE_JSON = JSON.stringify({ conversation_id: '', status: 'SUCCESS', response: 'Gemini Models\tWeekly Limit Remaining\t81%\t2026-12-09T10:47:15Z\n', num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
  command: { name: 'usage', data: { description: 'Within each group, models share a weekly limit and a 5-hour limit.', groups: [
    { name: 'Gemini Models', buckets: [
      { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.8116661310195923, reset_time: '2026-12-09T10:47:15Z' },
      { id: 'gemini-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 0.34132087230682373, reset_time: '2026-12-02T20:47:15Z' }] },
    { name: 'Claude and GPT models', buckets: [
      { id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
      { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }] }] } } });
const CREDITS_JSON = JSON.stringify({ status: 'SUCCESS', num_turns: 0, command: { name: 'credits', data: { remaining_credits: 0, upgrade_uri: 'https://antigravity.google/g1-upgrade' } } });

describe('antigravityUsage: the plan quota, read through agy’s own headless /usage and /credits', () => {
  it('shows what is used (not what is left) per model group and window, and leaves out a reset time that is the epoch', () => {
    const usage = mapAntigravityUsage(JSON.parse(USAGE_JSON), JSON.parse(CREDITS_JSON), 'Google AI Pro');
    expect(usage).toMatchObject({ provider: 'antigravity', available: true, plan: 'Google AI Pro', credits: { balance: '0', unlimited: false } });
    expect(usage.windows).toEqual([
      { label: 'Weekly window', percent: 19, resetsAt: '2026-12-09T10:47:15.000Z', scope: 'Gemini Models' },
      { label: '5-hour window', percent: 66, resetsAt: '2026-12-02T20:47:15.000Z', scope: 'Gemini Models' },
      { label: 'Weekly window', percent: 0, scope: 'Claude and GPT models' },
      { label: '5-hour window', percent: 0, scope: 'Claude and GPT models' },
    ]);
  });

  it('runs the unmodified agy headless, twice, with nothing else: no ACP session and no model turn', async () => {
    vi.stubEnv('FAKE_USAGE_OUTPUT', USAGE_JSON);
    vi.stubEnv('FAKE_CREDITS_OUTPUT', CREDITS_JSON);
    const usage = await antigravityUsage();
    expect(usage.available).toBe(true);
    expect(usage.windows).toHaveLength(4);
    expect(usage.credits).toEqual({ balance: '0', unlimited: false });
    const argvs = logged().filter((entry) => entry.argv).map((entry) => entry.argv);
    expect(argvs).toEqual([['-p', '/usage', '--output-format', 'json'], ['-p', '/credits', '--output-format', 'json']]);
    expect(methods()).toEqual([]);
  });

  it('takes the plan from the last status probe when there is one, and none otherwise', async () => {
    vi.stubEnv('FAKE_USAGE_OUTPUT', USAGE_JSON);
    expect((await antigravityUsage()).plan).toBeUndefined();
    await antigravityAuth();
    expect((await antigravityUsage()).plan).toBe('Fake Pro');
  });

  it('is still a quota report when the credits report fails', async () => {
    vi.stubEnv('FAKE_USAGE_OUTPUT', USAGE_JSON);
    vi.stubEnv('FAKE_CREDITS_OUTPUT', 'not json');
    const usage = await antigravityUsage();
    expect(usage.available).toBe(true);
    expect(usage.credits).toBeUndefined();
  });

  it('says why when agy gives no report (not signed in), reports an error status, or has no quota to show', async () => {
    vi.stubEnv('FAKE_USAGE_OUTPUT', '');
    expect(await antigravityUsage()).toMatchObject({ available: false, windows: [], error: expect.stringContaining('signed in') });
    vi.stubEnv('FAKE_USAGE_OUTPUT', JSON.stringify({ status: 'ERROR', response: 'boom' }));
    expect(await antigravityUsage()).toMatchObject({ available: false, error: expect.stringContaining('error') });
    vi.stubEnv('FAKE_USAGE_OUTPUT', JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [] } } }));
    expect(await antigravityUsage()).toMatchObject({ available: false, error: expect.stringContaining('no plan quota') });
  });

  it('is an unavailable report, never a throw, when the binary is missing', async () => {
    vi.stubEnv('SYNDATIS_AGY_BIN', join(dir, 'no-such-agy'));
    expect(await antigravityUsage()).toMatchObject({ available: false, error: expect.stringContaining('was not found') });
  });

  it('is what the usage service answers for an Antigravity connection, kept five minutes and not asked again on every read', async () => {
    vi.stubEnv('FAKE_USAGE_OUTPUT', USAGE_JSON);
    invalidateAgentUsage('antigravity');
    const first = await getAgentUsage('antigravity');
    expect(first).toMatchObject({ provider: 'antigravity', available: true });
    await getAgentUsage('antigravity');
    expect(logged().filter((entry) => entry.argv?.[1] === '/usage')).toHaveLength(1);
    invalidateAgentUsage('antigravity');
  });

  it('keeps a failed read only briefly, so a signed-out agy is not asked on every request', async () => {
    vi.stubEnv('FAKE_USAGE_OUTPUT', '');
    invalidateAgentUsage('antigravity');
    expect(await getAgentUsage('antigravity')).toMatchObject({ available: false });
    await getAgentUsage('antigravity');
    expect(logged().filter((entry) => entry.argv?.[1] === '/usage')).toHaveLength(1);
    invalidateAgentUsage('antigravity');
  });
});
