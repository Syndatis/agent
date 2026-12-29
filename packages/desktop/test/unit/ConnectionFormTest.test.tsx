/** @vitest-environment jsdom */
import type { ConnectionConfig } from '@syndatis-agent/core/types/connection';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../src/lib/api', () => ({ fetchModels: vi.fn(async () => []) }));

import ConnectionForm from '../../src/components/ConnectionForm';

afterEach(cleanup);

describe('ConnectionForm test requests', () => {
  it('omits unset fields when testing a saved Mistral connection and clears them on save', async () => {
    const connection: ConnectionConfig = {
      id: 'mistral-1', name: 'Mistral', provider: 'mistral',
      apiKey: '********stored-key:mistral-1', model: 'mistral-large-4',
    };
    const onTest = vi.fn(async (_config: ConnectionConfig) => ({ success: true }));
    const onSave = vi.fn(async (_config: ConnectionConfig) => {});
    render(<ConnectionForm connection={connection} onTest={onTest} onSave={onSave} onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    await waitFor(() => expect(onTest).toHaveBeenCalledWith(connection));
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await waitFor(() => expect(onSave).toHaveBeenCalledWith({
      id: connection.id, name: connection.name, provider: connection.provider, model: connection.model,
      stallTimeout: null, contextWindow: null, maxCompletionTokens: null, maxParallel: null, wireApi: null, reasoningEffort: null, fallbackConnectionId: null,
    }));
  });

  it('keeps configured optional fields when testing an OpenAI connection', async () => {
    const connection: ConnectionConfig = {
      id: 'openai-1', name: 'OpenAI', provider: 'openai', apiKey: '********stored-key:openai-1',
      model: 'gpt-5', wireApi: 'responses', reasoningEffort: 'high',
      timeout: 30000, contextWindow: 64000, maxCompletionTokens: 4096, maxParallel: 2,
    };
    const onTest = vi.fn(async (_config: ConnectionConfig) => ({ success: true }));
    render(<ConnectionForm connection={connection} onTest={onTest} onSave={vi.fn()} onCancel={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Test Connection' }));
    await waitFor(() => expect(onTest).toHaveBeenCalledWith(connection));
  });

  it('offers the other text connections as a fallback, saves the choice, and clears it', async () => {
    const connection: ConnectionConfig = { id: 'a', name: 'Main', provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', model: 'm' };
    const others: ConnectionConfig[] = [
      { ...connection, id: 'b', name: 'Spare' },
      { ...connection, id: 'c', name: 'Asleep', active: false },
      { id: 'cli', name: 'Claude', provider: 'claude-code' },
    ];
    const onSave = vi.fn(async (_config: ConnectionConfig) => {});
    const form = (current: ConnectionConfig) => <ConnectionForm connection={current} connections={[current, ...others]} onSave={onSave} onCancel={vi.fn()} />;
    const { rerender } = render(form(connection));
    const field = () => screen.getByLabelText('Fallback connection (optional)');
    fireEvent.click(field());
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual(['None', 'Spare', 'Asleep (inactive)']);
    fireEvent.mouseDown(screen.getByRole('option', { name: 'Spare' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ fallbackConnectionId: 'b' })));

    rerender(form({ ...connection, fallbackConnectionId: 'gone' }));
    expect(field().textContent).toContain('gone (not found)');
    fireEvent.click(field());
    fireEvent.mouseDown(screen.getByRole('option', { name: 'None' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await waitFor(() => expect(onSave).toHaveBeenLastCalledWith(expect.objectContaining({ fallbackConnectionId: null })));
  });
});
