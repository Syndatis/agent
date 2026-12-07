/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('../../src/lib/api', () => ({
  getConnections: async () => [
    { id: 'native', name: 'Native', provider: 'openai', model: 'test' },
    { id: 'local', name: 'Local', provider: 'openai-compatible', model: 'qwen' },
    { id: 'cc', name: 'My Claude', provider: 'claude-code', model: 'opus' },
    { id: 'cx', name: 'My Codex', provider: 'codex' },
    { id: 'agy', name: 'My Antigravity', provider: 'antigravity' },
    { id: 'studio', name: 'My Studio', provider: 'mistral-agents' },
    { id: 'off', name: 'Switched off', provider: 'openai', model: 'old', active: false },
    { id: 'tts', name: 'Voice', provider: 'openai-tts' },
  ],
  listProjects: async () => [{ id: 'general', name: 'General', tasks: [{ id: 'general:default', name: 'Default' }] }],
  getSelfImprovementInfo: async () => ({ directory: '/repo' }),
  getExecutorModels: async () => ({ models: [{ id: 'chosen', name: 'Chosen', efforts: ['high'] }], efforts: ['high'] }),
  startSelfImprovement: vi.fn(async () => ({ sessionId: 'run' })),
}));
import SelfImprovementForm, { defaultImprovementProject, improvementFormError, improvementWorkerConnections } from '../../src/components/SelfImprovementForm';
import { startSelfImprovement } from '../../src/lib/api';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

test('validates targeted goals and a required native connection', () => {
  const base = { mode: 'targeted' as const, connectionId: 'native', projectId: 'general', taskId: 'general:default' };
  expect(improvementFormError(base)).toBe('Targeted mode requires improvement goals.');
  expect(improvementFormError({ ...base, goals: 'Improve it', connectionId: '' })).toBe('Choose a native connection.');
});

test('rejects more than two workers and a worker with no connection', () => {
  const base = { mode: 'general' as const, connectionId: 'native', projectId: 'general', taskId: 'general:default' };
  expect(improvementFormError({ ...base, workers: [{ connectionId: 'a' }, { connectionId: 'b' }, { connectionId: 'c' }] })).toBe('Choose at most 2 workers.');
  expect(improvementFormError({ ...base, workers: [{ connectionId: '' }] })).toBe('Choose a connection for every worker.');
  expect(improvementFormError({ ...base, workers: [{ connectionId: 'a' }, { connectionId: 'b' }] })).toBeUndefined();
});

test('workers are native, Claude Code or Codex connections that are active; Antigravity, Mistral Agents and speech ones are left out', () => {
  const rows = [
    { id: 'a', provider: 'openai' }, { id: 'b', provider: 'claude-code' }, { id: 'c', provider: 'codex' },
    { id: 'd', provider: 'antigravity' }, { id: 'e', provider: 'mistral-agents' }, { id: 'f', provider: 'openai-tts' },
    { id: 'g', provider: 'openai', active: false }, { id: 'h', provider: 'codex', active: false },
  ] as const;
  expect(improvementWorkerConnections(rows).map((c) => c.id)).toEqual(['a', 'b', 'c']);
});

test('no worker is chosen initially, and only chosen workers enter the request', async () => {
  const created = vi.fn();
  render(<SelfImprovementForm onCreated={created} onClose={() => {}} />);
  await screen.findAllByRole('option', { name: 'Native · test' });
  // The native stages need an executor: a CLI connection is not offered for them.
  expect([...(screen.getByLabelText('Native connection') as HTMLSelectElement).options].map((o) => o.value)).not.toContain('cc');
  const first = screen.getByLabelText('Worker 1 (optional)') as HTMLSelectElement;
  const second = screen.getByLabelText('Worker 2 (optional)') as HTMLSelectElement;
  expect(first.value).toBe('');
  expect(second.disabled).toBe(true);
  // A worker takes a native, Claude Code or Codex connection, and no Antigravity, Mistral Agents, inactive or speech one.
  expect([...first.options].map((o) => o.value)).toEqual(['', 'native', 'local', 'cc', 'cx']);
  fireEvent.change(screen.getByLabelText('Native connection'), { target: { value: 'native' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start self-improvement' }));
  await waitFor(() => expect(created).toHaveBeenCalledWith('run'));
  expect(startSelfImprovement).toHaveBeenLastCalledWith({ mode: 'general', goals: '', connectionId: 'native', projectId: 'general', taskId: 'general:default' });
});

test('two workers go out in order; a coding worker carries its model and effort, a native one only its connection', async () => {
  const created = vi.fn();
  render(<SelfImprovementForm onCreated={created} onClose={() => {}} />);
  await screen.findAllByRole('option', { name: 'Native · test' });
  fireEvent.change(screen.getByLabelText('Native connection'), { target: { value: 'native' } });
  fireEvent.change(screen.getByLabelText('Worker 1 (optional)'), { target: { value: 'local' } });
  expect((screen.getByLabelText('Worker 2 (optional)') as HTMLSelectElement).disabled).toBe(false);
  // A native worker has no model picker of its own.
  expect(screen.queryByLabelText('Model')).toBeNull();
  fireEvent.change(screen.getByLabelText('Worker 2 (optional)'), { target: { value: 'cx' } });
  await screen.findByRole('option', { name: 'Chosen' });
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'chosen' } });
  fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'high' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start self-improvement' }));
  await waitFor(() => expect(created).toHaveBeenCalledWith('run'));
  expect(startSelfImprovement).toHaveBeenLastCalledWith({
    mode: 'general', goals: '', connectionId: 'native', projectId: 'general', taskId: 'general:default',
    workers: [{ connectionId: 'local' }, { connectionId: 'cx', model: 'chosen', effort: 'high' }],
  });
});

test('clearing the first worker clears the second, which has nothing left to review', async () => {
  render(<SelfImprovementForm onCreated={() => {}} onClose={() => {}} />);
  await screen.findAllByRole('option', { name: 'Native · test' });
  fireEvent.change(screen.getByLabelText('Worker 1 (optional)'), { target: { value: 'cc' } });
  fireEvent.change(screen.getByLabelText('Worker 2 (optional)'), { target: { value: 'local' } });
  fireEvent.change(screen.getByLabelText('Worker 1 (optional)'), { target: { value: '' } });
  const second = screen.getByLabelText('Worker 2 (optional)') as HTMLSelectElement;
  expect(second.value).toBe('');
  expect(second.disabled).toBe(true);
});

test('displays resolver errors returned by the server', async () => {
  vi.mocked(startSelfImprovement).mockRejectedValueOnce(new Error("model does not take effort 'tiny'"));
  render(<SelfImprovementForm onCreated={() => {}} onClose={() => {}} />);
  await screen.findAllByRole('option', { name: 'Native · test' });
  fireEvent.change(screen.getByLabelText('Native connection'), { target: { value: 'native' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start self-improvement' }));
  expect(await screen.findByRole('alert')).toHaveProperty('textContent', "model does not take effort 'tiny'");
});

test('files the run under the project tied to the repository, else General', () => {
  const project = (id: string, defaultDirectory?: string) =>
    ({ id, name: id, defaultDirectory, archived: false, builtin: false, createdAt: '', updatedAt: '', tasks: [] });
  const registry = [project('general'), project('other', '/elsewhere'), project('mine', '/work/agent/')];
  expect(defaultImprovementProject(registry, '/work/agent')?.id).toBe('mine');
  expect(defaultImprovementProject(registry, '/work/unknown')?.id).toBe('general');
  expect(defaultImprovementProject([project('solo')], '/work/agent')?.id).toBe('solo');
});
