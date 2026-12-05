/**
 * What the settings pages and pickers ask about the Mistral Agents SDK
 * (services/agent/mistral-agents.ts): the command that starts the bridge, its
 * environment, the API key a run uses, the status and the model list.
 */
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ConnectionService } from '@syndatis-agent/core/services';

import {
  findMistralAgentsKey, mistralAgentsAuth, mistralAgentsBridgePath, mistralAgentsCommand, mistralAgentsEnv, mistralAgentsModels,
  parseCommandLine, resolveMistralAgentsKey,
} from '../../../src/services/agent/mistral-agents.js';
import { getAgentAuth, invalidateAgentAuth } from '../../../src/services/agent/status.js';
import { getExecutorModels } from '../../../src/services/ExecutorModels.js';
import { ModelService } from '../../../src/services/ModelService.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mistral-agents-status-'));
  vi.stubEnv('MISTRAL_API_KEY', '');
  vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', '');
  vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  invalidateAgentAuth('mistral-agents');
  rmSync(dir, { recursive: true, force: true });
});

const connection = (apiKey: string, extra: Record<string, unknown> = {}) => ({ id: 'ma', provider: 'mistral-agents', apiKey, ...extra }) as never;

describe('the command that starts the bridge', () => {
  it('runs the shipped script under uv with the pinned SDK and Python, ignoring any project file above the directory', () => {
    const command = mistralAgentsCommand();
    expect(command).toMatchObject({ command: 'uv', custom: false });
    expect(command.args).toEqual(['run', '--no-project', '--python', '3.12', '--with', 'mistralai-agents==1.1.0', mistralAgentsBridgePath()]);
    expect(existsSync(mistralAgentsBridgePath())).toBe(true);
  });

  it('is replaced as a whole by SYNDATIS_MISTRAL_AGENTS_CMD, and uv by SYNDATIS_UV_BIN', () => {
    vi.stubEnv('SYNDATIS_UV_BIN', '/opt/uv/bin/uv');
    expect(mistralAgentsCommand().command).toBe('/opt/uv/bin/uv');
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', '/venv/bin/python "/my dir/bridge.py" --flag');
    expect(mistralAgentsCommand()).toEqual({ command: '/venv/bin/python', args: ['/my dir/bridge.py', '--flag'], custom: true });
  });

  it('splits a command line the way a shell would for quotes and escapes', () => {
    expect(parseCommandLine(`a "b c" 'd e' f\\ g  h`)).toEqual(['a', 'b c', 'd e', 'f g', 'h']);
    expect(parseCommandLine('  ')).toEqual([]);
    expect(parseCommandLine('x ""')).toEqual(['x', '']);
  });

  it("gives the bridge the server's environment without its secrets or another vendor's keys, and the SDK's telemetry off unless the user turned it on", () => {
    vi.stubEnv('SESSION_SECRET', 's');
    vi.stubEnv('SIDECAR_AUTH_TOKEN', 't');
    vi.stubEnv('SYNDATIS_KB_MCP_TOKEN', 'k');
    vi.stubEnv('KEEP_ME', 'yes');
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai');
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-ant');
    vi.stubEnv('GITHUB_TOKEN', 'ghp_x');
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'aws');
    // The bridge resolves its dependency tree from the index on first run, so
    // what it can read is kept to the key the run is given.
    expect(process.env.OPENAI_API_KEY).toBe('sk-openai');
    const env = mistralAgentsEnv({ EXTRA: '1', MISTRAL_API_KEY: 'sk-mistral' });
    expect(env).toMatchObject({ KEEP_ME: 'yes', EXTRA: '1', MISTRAL_API_KEY: 'sk-mistral', AGENTS_SDK_TELEMETRY_ENABLED: '0', PYTHONUNBUFFERED: '1' });
    expect(env.SESSION_SECRET).toBeUndefined();
    expect(env.SIDECAR_AUTH_TOKEN).toBeUndefined();
    expect(env.SYNDATIS_KB_MCP_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GITHUB_TOKEN).toBeUndefined();
    expect(env.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    vi.stubEnv('AGENTS_SDK_TELEMETRY_ENABLED', '1');
    expect(mistralAgentsEnv().AGENTS_SDK_TELEMETRY_ENABLED).toBe('1');
  });
});

describe('the API key', () => {
  it("is the run's connection's, else the environment's, and never another connection's", async () => {
    vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue(connection('sk-connection-key-0001'));
    expect(await resolveMistralAgentsKey('ma')).toEqual({ key: 'sk-connection-key-0001', source: 'connection' });
    expect(await resolveMistralAgentsKey()).toBeUndefined();
    vi.stubEnv('MISTRAL_API_KEY', 'sk-environment-key-0002');
    expect(await resolveMistralAgentsKey()).toEqual({ key: 'sk-environment-key-0002', source: 'environment' });
    vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue(connection(''));
    expect(await resolveMistralAgentsKey('ma')).toEqual({ key: 'sk-environment-key-0002', source: 'environment' });
    vi.spyOn(ConnectionService, 'getConnection').mockRejectedValue(new Error('unreadable'));
    expect((await resolveMistralAgentsKey('ma'))?.source).toBe('environment');
  });

  it("never takes a key from a connection of another provider, whatever id is asked for", async () => {
    const openai = connection('sk-openai-saved-key-0099', { provider: 'openai' });
    vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue(openai);
    // No Mistral Agents connection and no environment key: nothing, not the OpenAI key.
    expect(await resolveMistralAgentsKey('openai-connection')).toBeUndefined();
    // With one, that one's key is used, never the named connection's.
    vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([openai, connection('sk-agents-0005')]);
    expect(await resolveMistralAgentsKey('openai-connection')).toEqual({ key: 'sk-agents-0005', source: 'connection' });
    // An inactive Mistral Agents connection does not supply a key either.
    vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue(connection('sk-inactive-0004', { active: false }));
    vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([]);
    vi.stubEnv('MISTRAL_API_KEY', 'sk-environment-key-0002');
    expect(await resolveMistralAgentsKey('ma')).toEqual({ key: 'sk-environment-key-0002', source: 'environment' });
  });

  it("serves a run that names no connection (a one-off chat) from the first active Mistral Agents connection, then the environment", async () => {
    vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([
      connection('sk-openai-0099', { provider: 'openai' }), connection('sk-inactive-0004', { active: false }), connection('sk-agents-0005'),
    ]);
    vi.stubEnv('MISTRAL_API_KEY', 'sk-environment-key-0002');
    expect(await resolveMistralAgentsKey()).toEqual({ key: 'sk-agents-0005', source: 'connection' });
    vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([]);
    expect(await resolveMistralAgentsKey()).toEqual({ key: 'sk-environment-key-0002', source: 'environment' });
  });

  it('refuses a key a header cannot carry', async () => {
    vi.stubEnv('MISTRAL_API_KEY', 'sk-with a space');
    expect(await resolveMistralAgentsKey()).toBeUndefined();
    vi.stubEnv('MISTRAL_API_KEY', 'sk-with-newline\nrest');
    expect(await resolveMistralAgentsKey()).toBeUndefined();
  });

  it('is found for the status page in the first active Mistral Agents connection, skipping other providers and inactive ones', async () => {
    vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([
      connection('sk-mistral-chat-0003', { provider: 'mistral' }), connection('sk-inactive-0004', { active: false }), connection('sk-agents-0005'),
    ]);
    expect(await findMistralAgentsKey()).toEqual({ key: 'sk-agents-0005', source: 'connection' });
  });
});

describe('status', () => {
  it('says what is missing, never the key', async () => {
    vi.stubEnv('SYNDATIS_UV_BIN', join(dir, 'no-such-uv'));
    const auth = await mistralAgentsAuth();
    expect(auth).toMatchObject({ provider: 'mistral-agents', authenticated: false, binary: { found: false, error: expect.stringContaining('uv is not on PATH') } });
    expect(auth.error).toContain('uv is not on PATH');
  });

  it('is authenticated by a key from the environment or a connection, and names which, with a custom command that exists', async () => {
    const script = join(dir, 'bridge.sh');
    writeFileSync(script, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', script);
    vi.stubEnv('MISTRAL_API_KEY', 'sk-environment-key-0002');
    const fromEnvironment = await mistralAgentsAuth();
    expect(fromEnvironment).toMatchObject({ authenticated: true, binary: { found: true, path: script }, account: { apiKeySource: 'environment' } });
    expect(fromEnvironment.error).toBeUndefined();
    vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([connection('sk-agents-0005')]);
    expect((await mistralAgentsAuth()).account).toEqual({ apiKeySource: 'connection' });
    expect(JSON.stringify(await mistralAgentsAuth())).not.toMatch(/sk-/);
  });

  it('asks for a key when uv works but none is on hand', async () => {
    const script = join(dir, 'bridge.sh');
    writeFileSync(script, '#!/bin/sh\n', { mode: 0o755 });
    vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', script);
    expect(await mistralAgentsAuth()).toMatchObject({ authenticated: false, binary: { found: true }, error: expect.stringContaining('No Mistral API key') });
  });

  it("reads uv's version", async () => {
    const uv = join(dir, 'uv');
    writeFileSync(uv, '#!/bin/sh\necho "uv 9.8.7 (abc 2026-01-01)"\n', { mode: 0o755 });
    vi.stubEnv('SYNDATIS_UV_BIN', uv);
    expect((await mistralAgentsAuth()).binary).toEqual({ found: true, path: uv, version: '9.8.7' });
  });

  it('is what the status route returns for this agent', async () => {
    vi.stubEnv('SYNDATIS_UV_BIN', join(dir, 'no-such-uv'));
    expect(await getAgentAuth('mistral-agents')).toMatchObject({ provider: 'mistral-agents', authenticated: false });
  });

  describe('a key typed into the form and not saved yet', () => {
    const bridge = () => {
      const script = join(dir, 'bridge.sh');
      writeFileSync(script, '#!/bin/sh\n', { mode: 0o755 });
      vi.stubEnv('SYNDATIS_MISTRAL_AGENTS_CMD', script);
    };

    it('counts, although nothing is on file', async () => {
      bridge();
      const auth = await mistralAgentsAuth('sk-typed-0009');
      expect(auth).toMatchObject({ authenticated: true, account: { apiKeySource: 'connection' } });
      expect(auth.error).toBeUndefined();
      expect(JSON.stringify(auth)).not.toContain('sk-typed');
    });

    it('is refused with its own reason when it holds a space or a line break, even when another key is on file', async () => {
      bridge();
      vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([connection('sk-agents-0005')]);
      expect(await mistralAgentsAuth('sk-typed\n0009')).toMatchObject({ authenticated: false, error: expect.stringContaining('Paste it again') });
    });

    it('is checked on its own through the status service, never from the last answer for the provider', async () => {
      bridge();
      expect(await getAgentAuth('mistral-agents')).toMatchObject({ authenticated: false });
      expect(await getAgentAuth('mistral-agents', { apiKey: 'sk-typed-0009' })).toMatchObject({ authenticated: true });
      // What the typed key said is about that key: the provider's own answer stays what it was.
      expect(await getAgentAuth('mistral-agents')).toMatchObject({ authenticated: false });
    });

    it('a fresh check reads the connections again instead of the answer from before they were saved', async () => {
      bridge();
      const before = await getAgentAuth('mistral-agents');
      expect(before.authenticated).toBe(false);
      vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([connection('sk-agents-0005')]);
      expect(await getAgentAuth('mistral-agents')).toBe(before);
      expect(await getAgentAuth('mistral-agents', { fresh: true })).toMatchObject({ authenticated: true });
    });
  });
});

describe('models', () => {
  it('lists common models and says why when there is no key', async () => {
    const catalog = await mistralAgentsModels();
    expect(catalog.models.map((m) => m.id)).toContain('mistral-large-4');
    expect(catalog.models[0].efforts).toContain('high');
    expect(catalog.warning).toContain('No Mistral API key');
  });

  it("lists the account's models when a key is on hand, and a model that does not reason takes no effort", async () => {
    vi.stubEnv('MISTRAL_API_KEY', 'sk-environment-key-0002');
    const list = vi.spyOn(ModelService, 'listMistralModels').mockResolvedValue([{ id: 'mistral-large-4', reasoning: true }, { id: 'mistral-large-2512', reasoning: false }, { id: 'codestral' }]);
    const catalog = await mistralAgentsModels();
    expect(list).toHaveBeenCalledWith('sk-environment-key-0002');
    expect(catalog.models).toEqual([
      { id: 'mistral-large-4', name: 'mistral-large-4', efforts: catalog.efforts },
      { id: 'mistral-large-2512', name: 'mistral-large-2512', efforts: [] },
      { id: 'codestral', name: 'codestral', efforts: catalog.efforts },
    ]);
    expect(catalog.warning).toBeUndefined();
  });

  it("never sends another provider's saved key to Mistral when the picker asks with that connection's id", async () => {
    vi.spyOn(ConnectionService, 'getConnection').mockResolvedValue(connection('sk-openai-saved-key-0099', { provider: 'openai' }));
    const list = vi.spyOn(ModelService, 'listMistralModels').mockResolvedValue([{ id: 'mistral-large-4' }]);
    const without = await mistralAgentsModels('openai-connection');
    expect(list).not.toHaveBeenCalled();
    expect(without.warning).toContain('No Mistral API key');
    vi.spyOn(ConnectionService, 'listConnections').mockResolvedValue([connection('sk-agents-0005')]);
    await mistralAgentsModels('openai-connection');
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith('sk-agents-0005');
  });

  it('falls back to the common models when the listing fails', async () => {
    vi.stubEnv('MISTRAL_API_KEY', 'sk-environment-key-0002');
    vi.spyOn(ModelService, 'listMistralModels').mockRejectedValue(new Error('offline'));
    const catalog = await mistralAgentsModels();
    expect(catalog.models.map((m) => m.id)).toContain('mistral-large-4');
    expect(catalog.warning).toContain('Could not fetch the Mistral model list');
  });

  it('is what the model picker route returns for this agent, with the default model marked', async () => {
    const catalog = await getExecutorModels('mistral-agents');
    expect(catalog.defaultModel).toBe('mistral-large-4');
    expect(catalog.models.length).toBeGreaterThan(0);
  });
});
