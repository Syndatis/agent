/**
 * A connection can be deactivated without deleting it: one that ran out of
 * credit had to be deleted and recreated. Nothing new runs on it, and a
 * persona pinned to it runs on the default connection instead.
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

import { personaConnection } from '../../src/agents/persona-subagent.js';
import { ConnectionInactiveError, ConnectionKindChangeError, ConnectionService } from '../../src/services/ConnectionService.js';
import { FileService } from '../../src/services/FileService.js';
import { PersonaService } from '../../src/services/PersonaService.js';
import { isConnectionActive, type ConnectionConfig } from '../../src/types/connection.js';

const connection = (id: string, over: Partial<ConnectionConfig> = {}): ConnectionConfig =>
  ({ id, name: id === 'go' ? 'Go plan' : 'Free tier', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'm', ...over });

beforeEach(async () => {
  home.path = fs.mkdtempSync(path.join(os.tmpdir(), 'connection-active-'));
  await FileService.saveConnectionConfig('go', connection('go'));
  await FileService.saveConnectionConfig('free', connection('free'));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home.path, { recursive: true, force: true });
});

describe('updating a connection', () => {
  it('refuses a change between a CLI and a text provider, and leaves the file as it was', async () => {
    await FileService.saveConnectionConfig('cli', { id: 'cli', name: 'Claude', provider: 'claude-code', model: 'opus', reasoningEffort: 'max' });
    await expect(ConnectionService.updateConnection('go', { provider: 'claude-code' })).rejects.toBeInstanceOf(ConnectionKindChangeError);
    await expect(ConnectionService.updateConnection('cli', { provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1' }))
      .rejects.toMatchObject({ status: 400, message: 'A connection cannot change between a CLI and a text provider; create a new connection.' });
    expect((await ConnectionService.getConnection('go'))?.provider).toBe('openai-compatible');
    expect((await ConnectionService.getConnection('cli'))?.provider).toBe('claude-code');
    // Within a kind the provider still changes.
    expect((await ConnectionService.updateConnection('cli', { provider: 'codex' }))?.provider).toBe('codex');
  });

  it('null unsets a model or an effort; a CLI connection whose model changes drops an effort nobody named', async () => {
    await FileService.saveConnectionConfig('cli', { id: 'cli', name: 'Claude', provider: 'claude-code', model: 'opus', reasoningEffort: 'max' });
    const moved = await ConnectionService.updateConnection('cli', { model: 'haiku' });
    expect(moved).toMatchObject({ model: 'haiku' }); expect(moved).not.toHaveProperty('reasoningEffort');
    await ConnectionService.updateConnection('cli', { reasoningEffort: 'high' });
    expect(await ConnectionService.updateConnection('cli', { name: 'Renamed', model: 'haiku' })).toMatchObject({ model: 'haiku', reasoningEffort: 'high' });
    const cleared = await ConnectionService.updateConnection('cli', { model: null, reasoningEffort: null } as never);
    expect(cleared).not.toHaveProperty('model'); expect(cleared).not.toHaveProperty('reasoningEffort');
    const onDisk = await ConnectionService.getConnection('cli');
    expect(onDisk).not.toHaveProperty('model'); expect(onDisk).not.toHaveProperty('reasoningEffort');
  });
});

describe('deactivating a connection', () => {
  it('keeps it, flagged, and activating it again clears the flag', async () => {
    expect(isConnectionActive(await ConnectionService.getConnection('go'))).toBe(true);
    await ConnectionService.setConnectionActive('go', false);
    const off = await ConnectionService.getConnection('go');
    expect(off).toMatchObject({ id: 'go', model: 'm', active: false });
    expect(isConnectionActive(off)).toBe(false);
    await ConnectionService.setConnectionActive('go', true);
    expect(await ConnectionService.getConnection('go')).not.toHaveProperty('active');
    expect(await ConnectionService.setConnectionActive('gone', false)).toBeNull();
  });

  it('refuses to run anything new on it, unless asked to (a chat on it is still opened)', async () => {
    await ConnectionService.setConnectionActive('go', false);
    const off = (await ConnectionService.getConnection('go'))!;
    await expect(ConnectionService.createExecutor(off)).rejects.toThrow(ConnectionInactiveError);
    await expect(ConnectionService.createExecutor(off)).rejects.toThrow(/'Go plan' is deactivated/);
    await expect(ConnectionService.createExecutor(off, { allowInactive: true })).resolves.toBeTruthy();
  });

  it('a persona pinned to it runs on the active default instead', async () => {
    vi.spyOn(PersonaService, 'getPersona').mockResolvedValue({ id: 'coder', name: 'Coder', connectionId: 'go' } as never);
    vi.spyOn(ConnectionService, 'getStarredConnectionId').mockReturnValue('free');
    expect((await personaConnection('coder'))?.id).toBe('go');
    await ConnectionService.setConnectionActive('go', false);
    expect((await personaConnection('coder'))?.id).toBe('free');
    // With the default deactivated too there is nothing to fall back to: it stays on its own, and refuses.
    await ConnectionService.setConnectionActive('free', false);
    expect((await personaConnection('coder'))?.id).toBe('go');
  });

  it('a persona pinned to a CLI connection runs on the text default too', async () => {
    await FileService.saveConnectionConfig('cli', { id: 'cli', name: 'Claude', provider: 'claude-code' });
    vi.spyOn(PersonaService, 'getPersona').mockResolvedValue({ id: 'coder', name: 'Coder', connectionId: 'cli' } as never);
    vi.spyOn(ConnectionService, 'getStarredConnectionId').mockReturnValue('free');
    expect((await personaConnection('coder'))?.id).toBe('free');
  });
});
