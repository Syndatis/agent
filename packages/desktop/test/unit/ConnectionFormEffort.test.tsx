/**
 * @vitest-environment jsdom
 *
 * A connection's reasoning effort is set in its form, and saving a connection
 * keeps an effort set in its file unless the form clears it.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({ fetchModels: vi.fn() }));

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  ...api,
}));

import ConnectionForm from '../../src/components/ConnectionForm';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const mistral = {
  id: 'mistral-1',
  name: 'Mistral',
  provider: 'mistral' as const,
  apiKey: 'key',
  model: 'mistral-large-4',
  reasoningEffort: 'high',
};

async function choose(triggerId: string, optionLabel: string): Promise<void> {
  fireEvent.click(document.getElementById(triggerId)!);
  const option = await screen.findByRole('option', { name: optionLabel });
  await act(async () => {
    fireEvent.mouseDown(option);
  });
}

describe('ConnectionForm effort', () => {
  it('keeps a saved effort and saves a changed one', async () => {
    api.fetchModels.mockResolvedValue([{ id: 'mistral-large-4', reasoning: true }, { id: 'mistral-large-2512', reasoning: false }]);
    const onSave = vi.fn(async () => {});
    render(<ConnectionForm connection={mistral} onSave={onSave} onCancel={vi.fn()} />);
    await waitFor(() => expect(document.getElementById('reasoningEffort')!.textContent).toContain('High'));
    await choose('reasoningEffort', 'Medium');
    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ reasoningEffort: 'medium' })));
  });

  it('offers no effort for a model that does not reason, and clears the stored one', async () => {
    api.fetchModels.mockResolvedValue([{ id: 'mistral-large-4', reasoning: true }, { id: 'mistral-large-2512', reasoning: false }]);
    const onSave = vi.fn(async (_config: unknown) => {});
    render(<ConnectionForm connection={{ ...mistral, model: 'mistral-large-2512' }} onSave={onSave} onCancel={vi.fn()} />);
    await screen.findByText(/does not reason/);
    expect((document.getElementById('reasoningEffort') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    // An edit sends null: the server merges updates, so a key left out would keep 'high'.
    expect(onSave.mock.calls[0][0]).toHaveProperty('reasoningEffort', null);
  });

  it('has no effort field for a provider without effort levels', async () => {
    api.fetchModels.mockResolvedValue([]);
    render(<ConnectionForm connection={{ id: 'x', name: 'X', provider: 'openai-stt' as never }} onSave={vi.fn()} onCancel={vi.fn()} />);
    await screen.findByRole('button', { name: 'Save Connection' });
    expect(document.getElementById('reasoningEffort')).toBeNull();
  });
});
