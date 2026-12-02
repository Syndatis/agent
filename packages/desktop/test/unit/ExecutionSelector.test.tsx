/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';

import ExecutionSelector from '../../src/components/ExecutionSelector';
import { getExecutorModels } from '../../src/lib/api';

vi.mock('../../src/lib/api', () => ({ getExecutorModels: vi.fn() }));
afterEach(() => { cleanup(); vi.clearAllMocks(); });

test('shows the configured default and its effort choices, and permits a model override', async () => {
  vi.mocked(getExecutorModels).mockResolvedValue({
    defaultModel: 'opus[1m]', efforts: ['low', 'medium', 'high', 'max'],
    models: [{ id: 'opus[1m]', name: 'Opus', efforts: ['low', 'high'] }, { id: 'sonnet', name: 'Sonnet', efforts: ['low', 'medium'] }],
  });
  const change = vi.fn();
  const props = { executor: 'claude-code' as const, connections: [], connectionId: '', onConnectionChange: () => {}, onChange: change };
  const view = render(<ExecutionSelector {...props} settings={{}} />);
  await screen.findByRole('option', { name: 'Default · Opus' });
  expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('');
  expect(screen.queryByRole('option', { name: 'Max' })).toBeNull();
  expect(screen.getByRole('option', { name: 'High' })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'sonnet' } });
  expect(change).toHaveBeenCalledWith({ model: 'sonnet' });
  view.rerender(<ExecutionSelector {...props} settings={{ model: 'sonnet' }} />);
  expect((screen.getByLabelText('Model') as HTMLSelectElement).value).toBe('sonnet');
  expect(screen.queryByRole('option', { name: 'High' })).toBeNull();
  expect(screen.getByRole('option', { name: 'Medium' })).toBeTruthy();
});

test('offers every coding agent as an executor, by its own name', async () => {
  vi.mocked(getExecutorModels).mockResolvedValue({ efforts: [], models: [] });
  render(<ExecutionSelector executor="antigravity" connections={[]} connectionId="" onConnectionChange={() => {}} settings={{}} onChange={() => {}} onExecutorChange={() => {}} />);
  const executors = [...(screen.getByLabelText('Executor') as HTMLSelectElement).options].map((o) => [o.value, o.textContent]);
  expect(executors).toEqual([['syndatis', 'Syndatis'], ['claude-code', 'Claude Code (CC)'], ['codex', 'Codex'], ['antigravity', 'Antigravity'], ['mistral-agents', 'Mistral Agents']]);
  await waitFor(() => expect(getExecutorModels).toHaveBeenCalledWith('antigravity', undefined));
});

test('shows Sol as the Codex default with its reported default effort', async () => {
  vi.mocked(getExecutorModels).mockResolvedValue({ defaultModel: 'gpt-6-sol', efforts: [], models: [{ id: 'gpt-6-sol', name: 'GPT-6-Sol', efforts: ['low', 'medium'], defaultEffort: 'medium' }] });
  render(<ExecutionSelector executor="codex" connections={[]} connectionId="" onConnectionChange={() => {}} settings={{}} onChange={() => {}} />);
  await screen.findByRole('option', { name: 'Default · GPT-6-Sol' });
  expect(screen.getByRole('option', { name: 'Model default · medium' })).toBeTruthy();
});
