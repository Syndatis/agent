/**
 * The `lmstudio`, `ollama`, `openrouter` and `chutes` provider types are
 * retired: each is an `openai-compatible` connection at a base URL. Files,
 * personas and agent configs written before still name them, and must keep
 * working: they read as openai-compatible at the address they ran against,
 * and a save writes them that way.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => ({ path: '' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => home.path };
});

import { MCPClientWrapper } from '../../src/classes/MCPClientWrapper.js';
import OpenAILLMExecutor, { PLACEHOLDER_API_KEY } from '../../src/classes/OpenAILLMExecutor.js';
import { PersonaExecutorFactory } from '../../src/classes/PersonaExecutorFactory.js';
import { reasoningEfforts } from '../../src/lib/reasoning-effort.js';
import { ConnectionService } from '../../src/services/ConnectionService.js';
import { FileService } from '../../src/services/FileService.js';
import { PersonaService } from '../../src/services/PersonaService.js';
import { currentProviderName, openAICompatiblePreset, withCurrentProvider, type ConnectionConfig } from '../../src/types/connection.js';

const LM_STUDIO = 'http://127.0.0.1:1234/v1';
const OLLAMA = 'http://127.0.0.1:11434/v1';
const OPENROUTER = 'https://openrouter.ai/api/v1';
const CHUTES = 'https://llm.chutes.ai/v1';

/** A file as an older version wrote it, bypassing the services. */
function writeRaw(dir: string, id: string, record: Record<string, unknown>): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.json`);
  fs.writeFileSync(file, JSON.stringify(record));
  return file;
}

const readRaw = (file: string) => JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

/** The address and key an OpenAI executor's client was built with. */
function clientOf(executor: unknown): { baseURL: string; apiKey: string } {
  return (executor as { openai: { baseURL: string; apiKey: string } }).openai;
}

beforeEach(() => {
  home.path = fs.mkdtempSync(path.join(os.tmpdir(), 'retired-providers-'));
  vi.stubEnv('SYNDATIS_SKIP_CAPABILITY_PROBE', '1');
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(home.path, { recursive: true, force: true });
});

describe('withCurrentProvider', () => {
  it('reads LM Studio and Ollama at their own address unless the connection names one', () => {
    expect(withCurrentProvider({ provider: 'lmstudio' })).toEqual({ provider: 'openai-compatible', baseUrl: LM_STUDIO });
    expect(withCurrentProvider({ provider: 'ollama', baseUrl: '  ' })).toEqual({ provider: 'openai-compatible', baseUrl: OLLAMA });
    expect(withCurrentProvider({ provider: 'lmstudio', baseUrl: 'http://gpu-box:1234/v1' }))
      .toEqual({ provider: 'openai-compatible', baseUrl: 'http://gpu-box:1234/v1' });
  });

  it('puts OpenRouter and Chutes at their fixed address, which is what their executor used whatever the file said', () => {
    expect(withCurrentProvider({ provider: 'openrouter', baseUrl: 'http://stale.example/v1' }))
      .toEqual({ provider: 'openai-compatible', baseUrl: OPENROUTER });
    expect(withCurrentProvider({ provider: 'chutes' })).toEqual({ provider: 'openai-compatible', baseUrl: CHUTES });
  });

  it('keeps every other field, matches the old name in any case, and returns anything else as it is', () => {
    const old = { id: 'l', name: 'L', provider: 'LMStudio', apiKey: 'k', model: 'qwen', contextWindow: 32768 };
    expect(withCurrentProvider(old)).toEqual({ ...old, provider: 'openai-compatible', baseUrl: LM_STUDIO });
    const current = { provider: 'anthropic', baseUrl: 'https://proxy.example/v1' };
    expect(withCurrentProvider(current)).toBe(current);
    const none: { name: string; provider?: string } = { name: 'no provider' };
    expect(withCurrentProvider(none)).toBe(none);
  });

  it('names the current provider and recognises a preset address', () => {
    expect(['lmstudio', 'ollama', 'openrouter', 'chutes'].map(currentProviderName)).toEqual(Array(4).fill('openai-compatible'));
    expect(currentProviderName('mistral')).toBe('mistral');
    expect(openAICompatiblePreset('http://127.0.0.1:11434/v1/')?.label).toBe('Ollama');
    expect(openAICompatiblePreset('http://gpu-box:11434/v1')).toBeUndefined();
  });

  it('gives a chat saved with an old provider name the effort levels of openai-compatible', () => {
    for (const provider of ['lmstudio', 'ollama', 'openrouter', 'chutes']) {
      expect(reasoningEfforts(provider), provider).toEqual(reasoningEfforts('openai-compatible'));
    }
  });
});

describe('connection files', () => {
  it('reads an old file as openai-compatible, leaves it on disk until a save, and saves the current form', async () => {
    const dir = FileService.getConnectionsDir();
    const local = writeRaw(dir, 'local', { id: 'local', name: 'Local', provider: 'lmstudio', model: 'qwen' });
    writeRaw(dir, 'router', { id: 'router', name: 'Router', provider: 'openrouter', apiKey: 'sk-or', model: 'x/y' });

    expect(await ConnectionService.getConnection('local')).toMatchObject({ provider: 'openai-compatible', baseUrl: LM_STUDIO, model: 'qwen' });
    expect((await ConnectionService.listConnections()).map((c) => [c.id, c.provider, c.baseUrl]).sort()).toEqual([
      ['local', 'openai-compatible', LM_STUDIO],
      ['router', 'openai-compatible', OPENROUTER],
    ]);
    expect(readRaw(local).provider).toBe('lmstudio');

    // A keyless LM Studio connection is valid: an openai-compatible server may take no key.
    await ConnectionService.updateConnection('local', { name: 'Local box' });
    expect(readRaw(local)).toMatchObject({ provider: 'openai-compatible', baseUrl: LM_STUDIO, name: 'Local box' });
    expect(readRaw(local)).not.toHaveProperty('apiKey');
  });

  it('a create or import from an older client is saved as openai-compatible', async () => {
    const created = await ConnectionService.createConnection({ id: 'c1', name: 'Chutes', provider: 'chutes', apiKey: 'k', model: 'm' } as unknown as ConnectionConfig);
    expect(created).toMatchObject({ provider: 'openai-compatible', baseUrl: CHUTES });
    expect(readRaw(FileService.getConnectionFilePath('c1'))).toMatchObject({ provider: 'openai-compatible', baseUrl: CHUTES });

    const imported = await ConnectionService.importConnection(JSON.stringify({ id: 'o1', name: 'Ollama', provider: 'ollama', model: 'llama3' }));
    expect(imported).toMatchObject({ id: 'o1', provider: 'openai-compatible', baseUrl: OLLAMA });
  });
});

describe('executors', () => {
  it('builds an old Ollama config on the OpenAI executor at its address, with a placeholder key and never OPENAI_API_KEY', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-secret');
    const executor = await ConnectionService.createExecutor({ id: 'o', name: 'O', provider: 'ollama', model: 'llama3' } as unknown as ConnectionConfig);
    expect(executor).toBeInstanceOf(OpenAILLMExecutor);
    expect(clientOf(executor)).toMatchObject({ baseURL: OLLAMA, apiKey: PLACEHOLDER_API_KEY });
  });

  it('an openai-compatible connection sends its own key when it has one', async () => {
    const executor = await ConnectionService.createExecutor({ id: 'r', name: 'R', provider: 'openai-compatible', baseUrl: OPENROUTER, apiKey: 'sk-or', model: 'x/y' });
    expect(clientOf(executor)).toMatchObject({ baseURL: OPENROUTER, apiKey: 'sk-or' });
  });

  it('an agent config (llm_config.json) naming lmstudio runs at LM Studio, not api.openai.com', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-openai-secret');
    const executor = await PersonaExecutorFactory.createExecutor(
      { provider: 'lmstudio', model: 'qwen', selectedServerNames: [], systemPrompt: '' },
      new MCPClientWrapper([]),
    );
    expect(clientOf(executor)).toMatchObject({ baseURL: LM_STUDIO, apiKey: PLACEHOLDER_API_KEY });
  });
});

describe('personas with an inline connection', () => {
  it('read an old provider as openai-compatible and save it that way', async () => {
    const file = writeRaw(FileService.getPersonasDir(), 'inline', { id: 'inline', name: 'Inline', provider: 'openrouter', apiKey: 'k', model: 'x/y' });
    expect(await PersonaService.getPersona('inline')).toMatchObject({ provider: 'openai-compatible', baseUrl: OPENROUTER });
    expect((await PersonaService.listPersonas()).find((p) => p.id === 'inline')).toMatchObject({ provider: 'openai-compatible' });
    await PersonaService.updatePersona('inline', { description: 'Routed' });
    expect(readRaw(file)).toMatchObject({ provider: 'openai-compatible', baseUrl: OPENROUTER, description: 'Routed' });
  });

  it('a persona created with an old provider is stored as openai-compatible', async () => {
    const created = await PersonaService.createPersona({ id: 'local', name: 'Local', provider: 'ollama', model: 'llama3' });
    expect(created).toMatchObject({ provider: 'openai-compatible', baseUrl: OLLAMA });
    expect(readRaw(path.join(FileService.getPersonasDir(), 'local.json'))).toMatchObject({ provider: 'openai-compatible', baseUrl: OLLAMA });
  });
});
