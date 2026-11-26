import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => ({ path: '' }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, homedir: () => home.path };
});

import { FileService } from '../../src/services/FileService.js';
import { PersonaService } from '../../src/services/PersonaService.js';

describe('configuration file services', () => {
  beforeEach(() => {
    home.path = fs.mkdtempSync(path.join(os.tmpdir(), 'config-services-'));
  });

  afterEach(() => {
    fs.rmSync(home.path, { recursive: true, force: true });
  });

  it('persists, lists, loads, and deletes private connection files', async () => {
    const config = {
      id: 'local-one',
      name: 'Local One',
      provider: 'openai-compatible' as const,
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'model-a',
    };

    await FileService.saveConnectionConfig(config.id, config);

    expect(await FileService.loadConnectionConfig(config.id)).toEqual(config);
    expect(await FileService.listConnectionFiles()).toEqual(['local-one']);
    const file = FileService.getConnectionFilePath(config.id);
    if (process.platform !== 'win32') {
      expect(fs.statSync(FileService.getSynagentDir()).mode & 0o777).toBe(0o700);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
    await expect(FileService.deleteConnectionConfig(config.id)).resolves.toBe(true);
    await expect(FileService.loadConnectionConfig(config.id)).resolves.toBeNull();
  });

  it('rejects registry traversal before touching the filesystem', async () => {
    await expect(FileService.saveConnectionConfig('../escape', {
      id: '../escape',
      name: 'Escape',
      provider: 'openai-compatible',
    })).rejects.toThrow(/invalid|outside|identifier/i);
    expect(fs.existsSync(path.join(home.path, 'escape.json'))).toBe(false);
  });

  it('round-trips a persona prompt through the runtime prompt directory', async () => {
    const created = await PersonaService.createPersonaWithPromptFile({
      id: 'writer',
      name: 'Writer',
      provider: 'openai-compatible',
      baseUrl: 'http://127.0.0.1:1234/v1',
      model: 'model-a',
      systemPrompt: 'Write precise release notes.',
    });

    expect(created.promptFile).toMatch(/\.txt$/);
    expect(created.systemPrompt).toBeUndefined();
    await expect(PersonaService.getPersonaSystemPrompt('writer'))
      .resolves.toBe('Write precise release notes.');
    const promptPath = path.join(home.path, '.synagent', 'prompts', created.promptFile!);
    expect(fs.readFileSync(promptPath, 'utf8')).toBe('Write precise release notes.');
    if (process.platform !== 'win32') {
      expect(fs.statSync(promptPath).mode & 0o777).toBe(0o600);
    }
  });

  it('does not let prompt filenames escape the prompt directory', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(PersonaService.loadPromptFromFile('../../secret.txt')).resolves.toBeNull();
    await expect(PersonaService.deletePromptFile('../../secret.txt')).resolves.toBe(false);
    expect(error).toHaveBeenCalled();
  });
});
