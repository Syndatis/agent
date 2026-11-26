/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';

vi.mock('../../src/lib/api', () => ({
  getConnections: async () => [{ id: 'native', name: 'Native', provider: 'openai', model: 'test' }, { id: 'cc', name: 'My Claude', provider: 'claude-code', model: 'opus' }],
  listProjects: async () => [{ id: 'general', name: 'General', tasks: [{ id: 'general:default', name: 'Default' }] }],
  getSelfImprovementInfo: async () => ({ directory: '/repo' }),
  getExecutorModels: async () => ({ models: [{ id: 'chosen', name: 'Chosen', efforts: ['high'] }], efforts: ['high'] }),
  startSelfImprovement: vi.fn(async () => ({ sessionId: 'run' })),
}));
import SelfImprovementForm, { defaultImprovementProject, improvementFormError } from '../../src/components/SelfImprovementForm';
import { startSelfImprovement } from '../../src/lib/api';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

test('validates targeted goals and a required native connection', () => {
  const base = { mode: 'targeted' as const, connectionId: 'native', projectId: 'general', taskId: 'general:default' };
  expect(improvementFormError(base)).toBe('Targeted mode requires improvement goals.');
  expect(improvementFormError({ ...base, goals: 'Improve it', connectionId: '' })).toBe('Choose a native connection.');
});

test('both optional providers are off initially; only explicitly selected providers enter the request', async () => {
  const created = vi.fn();
  render(<SelfImprovementForm onCreated={created} onClose={() => {}} />);
  await screen.findByRole('option', { name: 'Native · test' });
  // The native stages need an executor: a CLI connection is not offered for them.
  expect([...(screen.getByLabelText('Native connection') as HTMLSelectElement).options].map((o) => o.value)).not.toContain('cc');
  expect((screen.getByLabelText('Use Claude') as HTMLInputElement).checked).toBe(false);
  expect((screen.getByLabelText('Use Codex') as HTMLInputElement).checked).toBe(false);
  fireEvent.change(screen.getByLabelText('Native connection'), { target: { value: 'native' } });
  fireEvent.click(screen.getByLabelText('Use Codex'));
  await screen.findByRole('option', { name: 'Chosen' });
  fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'chosen' } });
  fireEvent.change(screen.getByLabelText('Effort'), { target: { value: 'high' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start self-improvement' }));
  await waitFor(() => expect(created).toHaveBeenCalledWith('run'));
  expect(startSelfImprovement).toHaveBeenCalledWith({
    mode: 'general', goals: '', connectionId: 'native', projectId: 'general', taskId: 'general:default', codex: { model: 'chosen', effort: 'high' },
  });
});

test('displays resolver errors returned by the server', async () => {
  vi.mocked(startSelfImprovement).mockRejectedValueOnce(new Error("model does not take effort 'tiny'"));
  render(<SelfImprovementForm onCreated={() => {}} onClose={() => {}} />);
  await screen.findByRole('option', { name: 'Native · test' });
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
