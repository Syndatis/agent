/**
 * @vitest-environment jsdom
 *
 * A saved connection's key reaches the form only as the server's placeholder:
 * the key box starts empty, a save sends a key only when one was typed, and
 * the model list for a saved connection names the connection. A registry
 * editor whose form holds unsaved edits asks before the backdrop or Escape
 * throws them away; a clean one closes at once.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React, { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getConnections: vi.fn(async (): Promise<unknown[]> => []),
  getDefaultConnectionId: vi.fn(async () => null),
  getDefaultNativeConnection: vi.fn(async (): Promise<unknown> => null),
  saveConnection: vi.fn(async (c: unknown) => c),
  updateConnection: vi.fn(async (_id: string, c: unknown) => c),
  deleteConnection: vi.fn(async () => undefined),
  setConnectionActive: vi.fn(async () => undefined),
  testConnection: vi.fn(async (_c: unknown) => ({ success: true, response: 'hi' })),
  fetchModels: vi.fn(async (_source: string, _opts?: unknown): Promise<unknown[]> => []),
  getMcpServers: vi.fn(async (): Promise<unknown[]> => []),
  saveMcpServer: vi.fn(async (c: unknown) => c),
  updateMcpServer: vi.fn(async (_n: string, c: unknown) => c),
  getPersonas: vi.fn(async (): Promise<unknown[]> => []),
  savePersona: vi.fn(async (p: unknown) => p),
  updatePersona: vi.fn(async (_id: string, p: unknown) => p),
  getNativePlugins: vi.fn(async () => []),
  listWorkflows: vi.fn(async () => []),
  getPersonaPrompt: vi.fn(async () => ''),
}));

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  ...api,
}));

import ConnectionEditor from '../../src/components/ConnectionEditor';
import MCPServerEditor from '../../src/components/MCPServerEditor';
import ModalBackdrop from '../../src/components/ModalBackdrop';
import PersonaEditorWrapper from '../../src/components/PersonaEditorWrapper';
import { useDiscardGuard } from '../../src/hooks/useDiscardGuard';

const PLACEHOLDER = '********stored-key:c1';
const saved = {
  id: 'c1', name: 'Hosted', provider: 'openai', model: 'gpt-x', apiKey: PLACEHOLDER, timeout: 30000,
  retryPolicy: { maxRetries: 3, initialDelay: 1000, maxDelay: 10000, backoffMultiplier: 2, useJitter: true },
};

beforeEach(() => {
  api.getConnections.mockResolvedValue([saved]);
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

const type = (id: string, value: string) => fireEvent.change(document.getElementById(id)!, { target: { value } });
const field = (id: string) => document.getElementById(id) as HTMLInputElement;

async function click(name: string | RegExp): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

async function openSaved(): Promise<void> {
  render(<ConnectionEditor />);
  fireEvent.click(await screen.findByTitle('Edit connection'));
  await screen.findByText('Edit Connection');
}

describe('the key of a saved connection', () => {
  it('shows an empty box that says a key is stored, and a save leaves the key out', async () => {
    await openSaved();
    expect(field('apiKey').value).toBe('');
    expect(field('apiKey').placeholder).toMatch(/Key stored/);
    expect(screen.getByText(/A key is stored with this connection/)).toBeTruthy();
    await click('Save Connection');
    await waitFor(() => expect(api.updateConnection).toHaveBeenCalled());
    const [, sent] = api.updateConnection.mock.calls[0] as [string, Record<string, unknown>];
    expect('apiKey' in sent).toBe(false);
  });

  it('sends what was typed, not the placeholder with it appended', async () => {
    await openSaved();
    type('apiKey', 'sk-new');
    expect(field('apiKey').value).toBe('sk-new');
    await click('Save Connection');
    await waitFor(() => expect(api.updateConnection).toHaveBeenCalled());
    expect(api.updateConnection.mock.calls[0][1]).toMatchObject({ apiKey: 'sk-new' });
  });

  it('lists models by the connection id, and by a typed key once there is one', async () => {
    await openSaved();
    await waitFor(() => expect(api.fetchModels).toHaveBeenCalledWith('openai', expect.objectContaining({ connectionId: 'c1' })));
    expect(api.fetchModels.mock.calls[0][1]).not.toHaveProperty('providerApiKey');
    type('apiKey', 'sk-typed');
    await waitFor(() => expect(api.fetchModels).toHaveBeenLastCalledWith('openai', expect.objectContaining({ providerApiKey: 'sk-typed' })), { timeout: 2000 });
  });

  it('tests with the placeholder, which the server reads as the stored key', async () => {
    await openSaved();
    await click('Test Connection');
    await waitFor(() => expect(api.testConnection).toHaveBeenCalled());
    expect(api.testConnection.mock.calls[0][0]).toMatchObject({ apiKey: PLACEHOLDER });
  });
});

/** The editor in a modal, wired the way App.tsx wires it. */
function Modal({ editor }: { editor: 'connections' | 'personas' | 'mcp' }) {
  const [open, setOpen] = useState(true);
  const { setDirty, confirmDiscard } = useDiscardGuard('Discard?');
  const close = () => {
    if (confirmDiscard()) setOpen(false);
  };
  if (!open) return <div>closed</div>;
  return (
    <ModalBackdrop onDismiss={close}>
      <div data-testid="modal">
        {editor === 'connections' && <ConnectionEditor onClose={close} onDirtyChange={setDirty} />}
        {editor === 'personas' && <PersonaEditorWrapper onClose={close} onDirtyChange={setDirty} />}
        {editor === 'mcp' && <MCPServerEditor onClose={close} onDirtyChange={setDirty} />}
      </div>
    </ModalBackdrop>
  );
}

const escape = () => act(() => {
  fireEvent.keyDown(document, { key: 'Escape' });
});
const backdropClick = () => act(() => {
  const backdrop = document.querySelector('.modal-backdrop')!;
  fireEvent.mouseDown(backdrop);
  fireEvent.click(backdrop);
});

describe('unsaved edits are not thrown away without asking', () => {
  it('a clean connection form closes on Escape without a question', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    render(<Modal editor="connections" />);
    fireEvent.click(await screen.findByTitle('Edit connection'));
    await screen.findByText('Edit Connection');
    escape();
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByText('closed')).toBeTruthy();
  });

  it('a dirty connection form asks; declining keeps the edits, agreeing closes', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<Modal editor="connections" />);
    fireEvent.click(await screen.findByTitle('Edit connection'));
    await screen.findByText('Edit Connection');
    type('name', 'Renamed');
    escape();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(field('name').value).toBe('Renamed');
    backdropClick();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(screen.getByText('closed')).toBeTruthy();
  });

  it('a typed key alone counts as an edit', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<Modal editor="connections" />);
    fireEvent.click(await screen.findByTitle('Edit connection'));
    await screen.findByText('Edit Connection');
    type('apiKey', 'sk-new');
    escape();
    expect(confirm).toHaveBeenCalled();
    expect(screen.getByTestId('modal')).toBeTruthy();
  });

  it('after Cancel back to the list, the editor closes without a question', async () => {
    const confirm = vi.spyOn(window, 'confirm');
    render(<Modal editor="connections" />);
    fireEvent.click(await screen.findByTitle('Edit connection'));
    await screen.findByText('Edit Connection');
    type('name', 'Renamed');
    await click('Cancel');
    escape();
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByText('closed')).toBeTruthy();
  });

  it('a dirty persona form asks; a prompt read from its file is not an edit', async () => {
    api.getPersonas.mockResolvedValue([{ id: 'p1', name: 'Helper', description: '', promptFile: 'p1.txt', connectionId: 'c1', mcpServers: [] }]);
    api.getPersonaPrompt.mockResolvedValue('From the file');
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<Modal editor="personas" />);
    fireEvent.click(await screen.findByTitle('Edit persona'));
    await waitFor(() => expect((document.getElementById('systemPrompt') as HTMLTextAreaElement).value).toBe('From the file'));
    escape();
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByText('closed')).toBeTruthy();
    cleanup();

    render(<Modal editor="personas" />);
    fireEvent.click(await screen.findByTitle('Edit persona'));
    await waitFor(() => expect((document.getElementById('systemPrompt') as HTMLTextAreaElement).value).toBe('From the file'));
    type('name', 'Other');
    escape();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('modal')).toBeTruthy();
  });

  it('a dirty MCP form asks, a clean one does not', async () => {
    api.getMcpServers.mockResolvedValue([{ name: 'foo', type: 'stdio', command: 'node', args: ['server.js'], env: { TOKEN: 'secret' } }]);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<Modal editor="mcp" />);
    fireEvent.click(await screen.findByTitle('Edit server'));
    await screen.findByText('Edit MCP Server');
    escape();
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByText('closed')).toBeTruthy();
    cleanup();

    render(<Modal editor="mcp" />);
    fireEvent.click(await screen.findByTitle('Edit server'));
    await screen.findByText('Edit MCP Server');
    type('command', 'python');
    escape();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('modal')).toBeTruthy();
  });
});
