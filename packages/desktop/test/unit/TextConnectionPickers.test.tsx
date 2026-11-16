/**
 * @vitest-environment jsdom
 *
 * Pickers for work that needs an executor (a persona, a workflow's states, its
 * default and its test run) do not offer a CLI connection (Claude Code, Codex):
 * the server answers one with a refusal.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, expect, test, vi } from 'vitest';

const connections = [
  { id: 'text', name: 'Text', provider: 'openai', model: 'm' },
  { id: 'cc', name: 'My Claude', provider: 'claude-code', model: 'opus' },
  { id: 'off', name: 'Switched off', provider: 'openai', model: 'm', active: false },
];

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  getConnections: vi.fn(async () => connections),
  listWorkflows: vi.fn(async () => []),
}));

import PersonaForm from '../../src/components/PersonaForm';
import WorkflowEditor from '../../src/components/WorkflowEditor';

afterEach(cleanup);

async function optionsOf(triggerId: string): Promise<string[]> {
  fireEvent.click(document.getElementById(triggerId)!);
  return (await screen.findAllByRole('option')).map((o) => o.textContent ?? '');
}

test('the persona form offers text connections, and still shows a CLI one a persona is already pinned to', async () => {
  const props = { connections: connections as never, onSave: vi.fn(), onCancel: vi.fn() };
  const fresh = render(<PersonaForm {...props} />);
  expect(await optionsOf('connectionId')).toEqual(['Text (openai)', 'Switched off (openai) — inactive']);
  fresh.unmount();
  render(<PersonaForm {...props} persona={{ id: 'p', name: 'P', description: '', connectionId: 'cc', mcpServers: [] } as never} />);
  expect(await optionsOf('connectionId')).toContain('My Claude (claude-code) — CLI, cannot run a persona');
});

test('the workflow editor offers active text connections only, and starts on one', async () => {
  render(<WorkflowEditor onClose={vi.fn()} />);
  await waitFor(() => expect(document.getElementById('workflow-editor-connection')?.textContent).toContain('Text'));
  expect(await optionsOf('workflow-editor-connection')).toEqual(['Text (openai)']);
});
