import { beforeEach, describe, expect, it, vi } from 'vitest';

const { getConnection, listConnections, createExecutor, prompt } = vi.hoisted(() => ({
  getConnection: vi.fn(),
  listConnections: vi.fn(),
  createExecutor: vi.fn(),
  prompt: vi.fn(),
}));

vi.mock('@syndatis-agent/core/services/ConnectionService', () => ({
  ConnectionService: { getConnection, listConnections, createExecutor },
}));
vi.mock('inquirer', () => ({ default: { prompt } }));

import { selectConnection, selectExecutor } from '../../src/lib/connection-picker';

const first = { id: 'one', name: 'One', provider: 'openai', model: 'm1' };
const second = { id: 'two', name: 'Two', provider: 'anthropic', model: 'm2' };

describe('connection picker', () => {
  beforeEach(() => vi.clearAllMocks());

  it('resolves an explicit id without listing or prompting', async () => {
    getConnection.mockResolvedValue(first);
    await expect(selectConnection({ connectionId: 'one' })).resolves.toBe(first);
    expect(listConnections).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
  });

  it('auto-picks the only connection consistently', async () => {
    listConnections.mockResolvedValue([first]);
    await expect(selectConnection()).resolves.toBe(first);
    expect(prompt).not.toHaveBeenCalled();
  });

  it('uses one picker shape and balances terminal hooks', async () => {
    listConnections.mockResolvedValue([first, second]);
    prompt.mockResolvedValue({ selectedConnection: 'two' });
    const beforePrompt = vi.fn();
    const afterPrompt = vi.fn();

    await expect(selectConnection({ beforePrompt, afterPrompt })).resolves.toBe(second);
    expect(beforePrompt).toHaveBeenCalledOnce();
    expect(afterPrompt).toHaveBeenCalledOnce();
    expect(prompt.mock.calls[0][0]).toMatchObject({
      type: 'select',
      name: 'selectedConnection',
    });
  });

  it('reports empty and unknown registries without exiting the process', async () => {
    getConnection.mockResolvedValue(null);
    await expect(selectConnection({ connectionId: 'missing' })).rejects.toThrow(
      "Connection 'missing' not found",
    );
    listConnections.mockResolvedValue([]);
    await expect(selectConnection()).rejects.toThrow('No active connections configured');
    // A deactivated connection is not offered, so only deactivated ones is none at all.
    listConnections.mockResolvedValue([{ id: 'off', name: 'Off', provider: 'openai', active: false }]);
    await expect(selectConnection()).rejects.toThrow('No active connections configured');
  });

  it('creates an executor from the selected connection', async () => {
    listConnections.mockResolvedValue([first]);
    const executor = { execute: vi.fn() };
    createExecutor.mockResolvedValue(executor);
    await expect(selectExecutor()).resolves.toBe(executor);
    expect(createExecutor).toHaveBeenCalledWith(first);
  });
});
