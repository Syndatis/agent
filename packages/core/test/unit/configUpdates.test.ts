/**
 * Updates to stored connections and personas: a field sent as null is
 * removed, a field left out is kept, the id is the one in the path, and a
 * persona's prompt file is only replaced once the update is known to be valid.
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

import type { LLMExecutor } from '../../src/classes/LLMExecutor.js';
import { ConnectionService } from '../../src/services/ConnectionService.js';
import { FileService } from '../../src/services/FileService.js';
import { PersonaService, type PersonaConfig } from '../../src/services/PersonaService.js';
import type { ConnectionConfig } from '../../src/types/connection.js';

const prompts = () => path.join(home.path, '.synagent', 'prompts');
const promptOnDisk = (file: string) => fs.readFileSync(path.join(prompts(), file), 'utf8');

/** A persona as core's install script provisions it: default connection, shipped prompt file. */
async function installShipped(id = 'reviewer', prompt = 'Review the change.'): Promise<PersonaConfig> {
  const persona: PersonaConfig = { id, name: 'Reviewer', connectionId: '', promptFile: `${id}.txt`, mcpServers: [] };
  fs.mkdirSync(prompts(), { recursive: true });
  fs.writeFileSync(path.join(prompts(), `${id}.txt`), prompt);
  fs.mkdirSync(FileService.getPersonasDir(), { recursive: true });
  fs.writeFileSync(path.join(FileService.getPersonasDir(), `${id}.json`), JSON.stringify(persona));
  return persona;
}

beforeEach(() => {
  home.path = fs.mkdtempSync(path.join(os.tmpdir(), 'config-updates-'));
  vi.stubEnv('SYNDATIS_SKIP_CAPABILITY_PROBE', '1');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home.path, { recursive: true, force: true });
});

describe('connection updates', () => {
  const stored: ConnectionConfig = {
    id: 'local',
    name: 'Local',
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:9/v1',
    apiKey: 'k',
    model: 'm',
    contextWindow: 65536,
    metadata: { headers: { 'x-tenant': 'acme' } },
  };

  it('removes a field sent as null and keeps the ones left out', async () => {
    await FileService.saveConnectionConfig(stored.id, stored);
    const updated = await ConnectionService.updateConnection('local', { contextWindow: null, metadata: null, name: 'Renamed' });
    expect(updated).toMatchObject({ name: 'Renamed', model: 'm', baseUrl: stored.baseUrl });
    expect(updated).not.toHaveProperty('contextWindow');
    expect(updated).not.toHaveProperty('metadata');
    const onDisk = await ConnectionService.getConnection('local');
    expect(onDisk).not.toHaveProperty('contextWindow');
    expect(onDisk?.name).toBe('Renamed');
  });

  it('keeps the id it is saved under, whatever the body says', async () => {
    await FileService.saveConnectionConfig(stored.id, stored);
    const updated = await ConnectionService.updateConnection('local', { id: 'other', name: 'Moved' });
    expect(updated?.id).toBe('local');
    expect((await ConnectionService.getConnection('local'))?.id).toBe('local');
    expect(await ConnectionService.getConnection('other')).toBeNull();
  });

  it('names the JSON error of a bad import', async () => {
    await expect(ConnectionService.importConnection('{"id": "x",}')).rejects.toThrow(/Invalid JSON format in connection data: .*JSON/);
  });

  it('gives a connection named with no ASCII letters an id that can be saved', async () => {
    const id = ConnectionService.generateConnectionId('Модель');
    expect(id).toMatch(/^connection-[0-9a-f]{6}$/);
    await ConnectionService.createConnection({ ...stored, id, name: 'Модель' });
    expect((await ConnectionService.getConnection(id))?.name).toBe('Модель');
  });
});

describe('modality probes', () => {
  function fakeExecutor(reply: (attachments: unknown) => Promise<{ content: string }>): LLMExecutor {
    return {
      execute: vi.fn((_prompt: string, attachments: unknown) => reply(attachments)),
      interrupt: vi.fn(),
    } as unknown as LLMExecutor;
  }

  it('build each probe on its own executor, without the verdict being re-probed', async () => {
    const built: ConnectionConfig[] = [];
    const executors: LLMExecutor[] = [];
    vi.spyOn(ConnectionService, 'createExecutor').mockImplementation(async (config) => {
      built.push(config);
      const executor = fakeExecutor(async (attachments) => {
        if ((attachments as { images?: unknown[] }).images) throw Object.assign(new Error('400 image input is not supported'), { status: 400 });
        return { content: 'OK' };
      });
      executors.push(executor);
      return executor;
    });
    const config: ConnectionConfig = { id: 'c', name: 'C', provider: 'openai', apiKey: 'k', model: 'm', modalities: { image: false, audio: false, probedAt: 'then', source: 'probe' } };

    const modalities = await ConnectionService.probeModalities(config);

    expect(modalities).toMatchObject({ image: false, audio: true, source: 'probe' });
    expect(built).toHaveLength(2);
    expect(built.every((c) => c.modalities === undefined)).toBe(true);
    expect(executors[0]).not.toBe(executors[1]);
    expect(vi.mocked(executors[1].execute).mock.calls[0][1]).toEqual({ audio: [expect.objectContaining({ mimeType: 'audio/wav' })] });
  });

  it('interrupts a probe that times out and reports it as unknown', async () => {
    vi.useFakeTimers();
    try {
      const executor = fakeExecutor(() => new Promise(() => undefined));
      vi.spyOn(ConnectionService, 'createExecutor').mockResolvedValue(executor);
      const pending = ConnectionService.probeModalities({ id: 'c', name: 'C', provider: 'anthropic', apiKey: 'k', model: 'm' });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(await pending).toMatchObject({ image: undefined, audio: false });
      expect(executor.interrupt).toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('persona updates', () => {
  it('a shipped persona with an empty connectionId duplicates, imports and updates', async () => {
    await installShipped();

    const copy = await PersonaService.duplicatePersona('reviewer');
    expect(copy?.connectionId).toBe('');
    expect(copy?.promptFile).toMatch(/-prompt-[0-9a-f]{6}\.txt$/);
    expect(copy?.promptFile).not.toBe('reviewer.txt');
    expect(promptOnDisk(copy!.promptFile!)).toBe('Review the change.');

    const exported = await PersonaService.exportPersona('reviewer');
    const imported = await PersonaService.importPersona(exported);
    expect(imported.id).not.toBe('reviewer');

    expect(await PersonaService.updatePersona('reviewer', { description: 'Reviews', connectionId: '' })).toMatchObject({ description: 'Reviews' });
  });

  it('never deletes a shipped prompt file, and keeps the file when the prompt is unchanged', async () => {
    await installShipped();

    const same = await PersonaService.updatePersonaWithPromptFile('reviewer', { name: 'Reviewer', systemPrompt: 'Review the change.' });
    expect(same?.promptFile).toBe('reviewer.txt');

    const edited = await PersonaService.updatePersonaWithPromptFile('reviewer', { systemPrompt: 'Review it twice.' });
    expect(edited?.promptFile).toMatch(/-prompt-[0-9a-f]{6}\.txt$/);
    expect(promptOnDisk(edited!.promptFile!)).toBe('Review it twice.');
    expect(promptOnDisk('reviewer.txt')).toBe('Review the change.');
  });

  it('writes nothing when the update is invalid', async () => {
    await installShipped();
    const before = fs.readdirSync(prompts()).sort();

    await expect(PersonaService.updatePersonaWithPromptFile('reviewer', { connectionId: 'missing', systemPrompt: 'New prompt.' }))
      .rejects.toThrow(/Referenced connection 'missing' does not exist/);

    expect(fs.readdirSync(prompts()).sort()).toEqual(before);
    expect((await PersonaService.getPersona('reviewer'))?.promptFile).toBe('reviewer.txt');
    expect(await PersonaService.getPersonaSystemPrompt('reviewer')).toBe('Review the change.');
  });

  it('keeps a prompt file another persona still uses', async () => {
    const writer = await PersonaService.createPersonaWithPromptFile({ id: 'writer', name: 'Writer', systemPrompt: 'Write.' });
    const shared = writer.promptFile!;
    fs.writeFileSync(path.join(FileService.getPersonasDir(), 'twin.json'), JSON.stringify({ id: 'twin', name: 'Twin', promptFile: shared }));

    await PersonaService.updatePersonaWithPromptFile('writer', { systemPrompt: 'Write better.' });
    expect(promptOnDisk(shared)).toBe('Write.');
    expect(await PersonaService.getPersonaSystemPrompt('twin')).toBe('Write.');

    // Once nobody uses the file it goes with the next change.
    const moved = await PersonaService.updatePersonaWithPromptFile('writer', { systemPrompt: 'Write best.' });
    await PersonaService.updatePersonaWithPromptFile('twin', { systemPrompt: 'Twin prompt.' });
    expect(fs.existsSync(path.join(prompts(), shared))).toBe(false);
    expect(promptOnDisk(moved!.promptFile!)).toBe('Write best.');
  });

  it('removes a field sent as null, an empty prompt clears both, and the path id wins', async () => {
    await PersonaService.createPersonaWithPromptFile({ id: 'writer', name: 'Writer', description: 'Old', systemPrompt: 'Write.' });
    const updated = await PersonaService.updatePersonaWithPromptFile('writer', { id: 'elsewhere', description: null, systemPrompt: '' });
    expect(updated?.id).toBe('writer');
    expect(updated).not.toHaveProperty('description');
    expect(updated).not.toHaveProperty('promptFile');
    expect(updated).not.toHaveProperty('systemPrompt');
    expect(await PersonaService.getPersona('elsewhere')).toBeNull();
    expect(fs.readdirSync(prompts())).toEqual([]);
  });

  it('switches from an inline connection to a connection id when the old fields are sent as null', async () => {
    await FileService.saveConnectionConfig('local', { id: 'local', name: 'Local', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234/v1', model: 'm' });
    await PersonaService.createPersona({ id: 'inline', name: 'Inline', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234/v1', model: 'm' });
    await expect(PersonaService.updatePersona('inline', { connectionId: 'local' })).rejects.toThrow(/Cannot use both connectionId and legacy/);
    const moved = await PersonaService.updatePersona('inline', { connectionId: 'local', provider: null, baseUrl: null, model: null });
    expect(moved).toMatchObject({ id: 'inline', connectionId: 'local' });
    expect(moved).not.toHaveProperty('provider');
  });

  it('gives a persona named with no ASCII letters an id that can be saved', async () => {
    const id = PersonaService.generatePersonaId('Рецензент');
    expect(id).toMatch(/^persona-[0-9a-f]{6}$/);
    const created = await PersonaService.createPersonaWithPromptFile({ id, name: 'Рецензент', systemPrompt: 'Проверь.' });
    expect(created.promptFile).toMatch(/^prompt-[0-9a-f]{6}\.txt$/);
    await expect(PersonaService.validatePersona({ id: '-abc123', name: 'X' })).resolves.toMatchObject({ isValid: false });
  });
});

describe('ids made on create', () => {
  it('a connection or persona sent with a name and no id gets an id from its name', async () => {
    const connection = await ConnectionService.createConnection(
      { name: 'Local Model', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234/v1', model: 'm' } as ConnectionConfig);
    expect(connection.id).toMatch(/^local-model-[0-9a-f]{6}$/);
    expect(await ConnectionService.getConnection(connection.id)).toMatchObject({ name: 'Local Model' });
    const persona = await PersonaService.createPersonaWithPromptFile({ name: 'Code Writer', systemPrompt: 'Write.' } as PersonaConfig);
    expect(persona.id).toMatch(/^code-writer-[0-9a-f]{6}$/);
    expect((await PersonaService.getPersona(persona.id))?.name).toBe('Code Writer');
  });
});
