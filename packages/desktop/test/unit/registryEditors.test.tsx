/**
 * @vitest-environment jsdom
 *
 * The connection, MCP server and persona editors: a refused save is shown in
 * the form, an edit goes to the item it was opened under, a cleared field is
 * sent as null so the server removes it, and the text boxes keep what is typed.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React, { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getConnections: vi.fn(async (): Promise<unknown[]> => []),
  getDefaultConnectionId: vi.fn(async () => null),
  getDefaultNativeConnection: vi.fn(async (): Promise<unknown> => null),
  saveConnection: vi.fn(async (c: unknown) => c),
  updateConnection: vi.fn(async (_id: string, c: unknown) => c),
  deleteConnection: vi.fn(async () => undefined),
  setConnectionActive: vi.fn(async () => undefined),
  fetchModels: vi.fn(async (): Promise<unknown[]> => []),
  getMcpServers: vi.fn(async (): Promise<unknown[]> => []),
  saveMcpServer: vi.fn(async (c: unknown) => c),
  updateMcpServer: vi.fn(async (_n: string, c: unknown) => c),
  getPersonas: vi.fn(async (): Promise<unknown[]> => []),
  savePersona: vi.fn(async (p: unknown) => p),
  updatePersona: vi.fn(async (_id: string, p: unknown) => p),
  getNativePlugins: vi.fn(async () => []),
  listWorkflows: vi.fn(async () => []),
  getPersonaPrompt: vi.fn(async () => ''),
  generateSystemPrompt: vi.fn(async () => 'GENERATED PROMPT'),
}));

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  ...api,
}));

import { baseUrlAfterProviderChange } from '../../src/components/connection-providers';
import ConnectionEditor from '../../src/components/ConnectionEditor';
import ConnectionForm from '../../src/components/ConnectionForm';
import { DelimitedInput, formatCommaList, parseCommaList } from '../../src/components/DelimitedInput';
import { formatArgs, parseArgs, parseEnvLines } from '../../src/components/mcp-args';
import MCPServerEditor from '../../src/components/MCPServerEditor';
import MCPServerForm from '../../src/components/MCPServerForm';
import PersonaEditorWrapper from '../../src/components/PersonaEditorWrapper';
import PersonaForm from '../../src/components/PersonaForm';
import SystemPromptGenerator from '../../src/components/SystemPromptGenerator';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

async function choose(triggerId: string, optionLabel: string): Promise<void> {
  fireEvent.click(document.getElementById(triggerId)!);
  const option = await screen.findByRole('option', { name: optionLabel });
  await act(async () => {
    fireEvent.mouseDown(option);
  });
}

const type = (id: string, value: string) => fireEvent.change(document.getElementById(id)!, { target: { value } });
const field = (id: string) => document.getElementById(id) as HTMLInputElement;

const OPENAI_COMPATIBLE = 'OpenAI Compatible (LM Studio, Ollama, OpenRouter, Chutes, …)';

/** An OpenAI-compatible connection at one of the form's presets. */
async function choosePreset(label: string, url: string): Promise<void> {
  await choose('provider', OPENAI_COMPATIBLE);
  await choose('baseUrlPreset', `${label} · ${url}`);
}

async function click(name: string | RegExp): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

describe('a refused save is shown in the form', () => {
  it('connection', async () => {
    api.saveConnection.mockRejectedValueOnce(new Error('Server said no'));
    render(<ConnectionEditor />);
    await click('+ New Connection');
    type('name', 'Local');
    await choosePreset('LM Studio', 'http://127.0.0.1:1234/v1');
    type('model', 'qwen');
    await click('Save Connection');
    expect(await screen.findByText('Server said no')).toBeTruthy();
    expect(field('name').value).toBe('Local');
  });

  it('MCP server', async () => {
    api.saveMcpServer.mockRejectedValueOnce(new Error("MCP server 'x' already exists"));
    render(<MCPServerEditor />);
    await click('+ New MCP Server');
    type('name', 'x');
    type('command', 'node');
    await click('Save Server');
    expect(await screen.findByText("MCP server 'x' already exists")).toBeTruthy();
  });

  it('persona', async () => {
    api.getConnections.mockResolvedValue([{ id: 'c1', name: 'C', provider: 'openai', model: 'm' }]);
    api.getPersonas.mockResolvedValue([{ id: 'p1', name: 'Helper', description: '', systemPrompt: 'Be kind', connectionId: 'c1', mcpServers: [] }]);
    api.updatePersona.mockRejectedValueOnce(new Error("Referenced connection 'c1' does not exist"));
    render(<PersonaEditorWrapper onClose={vi.fn()} />);
    fireEvent.click(await screen.findByTitle('Edit persona'));
    await waitFor(() => expect((document.getElementById('systemPrompt') as HTMLTextAreaElement).value).toBe('Be kind'));
    await click('Save Persona');
    expect(await screen.findByText("Referenced connection 'c1' does not exist")).toBeTruthy();
  });
});

describe('the MCP editor updates the server it opened', () => {
  it('sends a rename to the old name, and a new server with a taken name to create', async () => {
    api.getMcpServers.mockResolvedValue([{ name: 'foo', type: 'stdio', command: 'node', args: [] }]);
    render(<MCPServerEditor />);
    fireEvent.click(await screen.findByTitle('Edit server'));
    type('name', 'bar');
    await click('Save Server');
    await waitFor(() => expect(api.updateMcpServer).toHaveBeenCalledWith('foo', expect.objectContaining({ name: 'bar' })));
    expect(api.saveMcpServer).not.toHaveBeenCalled();

    await click('+ New MCP Server');
    type('name', 'foo');
    type('command', 'python');
    await click('Save Server');
    await waitFor(() => expect(api.saveMcpServer).toHaveBeenCalledWith(expect.objectContaining({ name: 'foo', command: 'python' })));
    expect(api.updateMcpServer).toHaveBeenCalledTimes(1);
  });
});

describe('a cleared field is sent as null on an edit', () => {
  it('connection: window, parallelism and output cap', async () => {
    const onSave = vi.fn(async (_c: unknown) => {});
    const stored = {
      id: 'local', name: 'Local', provider: 'openai-compatible' as const, baseUrl: 'http://localhost:1234/v1', model: 'qwen',
      contextWindow: 131072, maxParallel: 4, maxCompletionTokens: 8192,
    };
    render(<ConnectionForm connection={stored} onSave={onSave} onCancel={vi.fn()} />);
    await waitFor(() => expect(field('contextWindow').value).toBe('131072'));
    type('contextWindow', '');
    type('maxParallel', '1');
    type('maxCompletionTokens', '');
    await click('Save Connection');
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ contextWindow: null, maxParallel: null, maxCompletionTokens: null });
  });

  it('connection: a new one sends no nulls', async () => {
    const onSave = vi.fn(async (_c: unknown) => {});
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);
    type('name', 'Local');
    await choosePreset('LM Studio', 'http://127.0.0.1:1234/v1');
    type('model', 'qwen');
    await click('Save Connection');
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(Object.values(onSave.mock.calls[0][0] as object)).not.toContain(null);
  });

  it('persona: the tool handler', async () => {
    const onSave = vi.fn(async (_p: unknown) => {});
    const persona = { id: 'p1', name: 'P', description: '', systemPrompt: 'x', connectionId: 'c1', mcpServers: [], toolHandler: 'json' };
    render(
      <PersonaForm
        persona={persona as never}
        connections={[{ id: 'c1', name: 'C', provider: 'openai', model: 'm' }] as never}
        availableToolHandlers={['json']}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    );
    await waitFor(() => expect(document.getElementById('toolHandler')!.textContent).toContain('json'));
    await choose('toolHandler', 'No tool handler (default)');
    await click('Save Persona');
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toHaveProperty('toolHandler', null);
  });
});

describe('the connection form', () => {
  it('fills a preset server\'s /v1 address and clears it when the provider has no address field', async () => {
    const onSave = vi.fn(async (_c: unknown) => {});
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);
    type('name', 'X');
    await choosePreset('LM Studio', 'http://127.0.0.1:1234/v1');
    expect(field('baseUrl').value).toBe('http://127.0.0.1:1234/v1');
    await choose('baseUrlPreset', 'Ollama · http://127.0.0.1:11434/v1');
    expect(field('baseUrl').value).toBe('http://127.0.0.1:11434/v1');
    await choose('provider', 'OpenAI');
    expect(document.getElementById('baseUrl')).toBeNull();
    type('apiKey', 'sk-test');
    type('model', 'gpt-5');
    await click('Save Connection');
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).not.toHaveProperty('baseUrl');
  });

  it('keeps a typed address across providers that show the field, and drops a preset one', () => {
    expect(baseUrlAfterProviderChange('http://gpu-box:1234/v1', 'openai-compatible', 'anthropic')).toBe('http://gpu-box:1234/v1');
    expect(baseUrlAfterProviderChange('http://127.0.0.1:1234/v1', 'openai-compatible', 'anthropic')).toBe('');
    expect(baseUrlAfterProviderChange('http://gpu-box:1234/v1', 'openai-compatible', 'mistral')).toBe('');
  });

  it('asks an LM Studio server for its models at the typed address', async () => {
    render(<ConnectionForm connection={{ id: 'l', name: 'L', provider: 'openai-compatible', baseUrl: 'http://gpu-box:1234/v1', model: 'm' }} onSave={vi.fn()} onCancel={vi.fn()} />);
    await waitFor(() => expect(api.fetchModels).toHaveBeenCalledWith('openai-compatible', expect.objectContaining({ baseUrl: 'http://gpu-box:1234/v1' })));
  });

  it('shows a connection saved as lmstudio as OpenAI Compatible at the LM Studio preset, and saves it that way', async () => {
    const onSave = vi.fn(async (_c: unknown) => {});
    const old = { id: 'l', name: 'L', provider: 'lmstudio', model: 'qwen' } as unknown as React.ComponentProps<typeof ConnectionForm>['connection'];
    render(<ConnectionForm connection={old} onSave={onSave} onCancel={vi.fn()} />);
    expect(document.getElementById('provider')!.textContent).toContain('OpenAI Compatible');
    expect(document.getElementById('baseUrlPreset')!.textContent).toContain('LM Studio');
    expect(field('baseUrl').value).toBe('http://127.0.0.1:1234/v1');
    await click('Save Connection');
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ provider: 'openai-compatible', baseUrl: 'http://127.0.0.1:1234/v1' });
  });

  it('asks for a key only for a server that needs one', async () => {
    const onSave = vi.fn(async (_c: unknown) => {});
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);
    type('name', 'Router');
    await choosePreset('OpenRouter', 'https://openrouter.ai/api/v1');
    type('model', 'x/y');
    await click('Save Connection');
    expect(await screen.findByText('OpenRouter requires an API key')).toBeTruthy();
    expect(onSave).not.toHaveBeenCalled();
    await choose('baseUrlPreset', 'Other: type its base URL');
    expect(field('baseUrl').value).toBe('');
    type('baseUrl', 'http://gpu-box:8080/v1');
    await click('Save Connection');
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ provider: 'openai-compatible', baseUrl: 'http://gpu-box:8080/v1' });
    expect(onSave.mock.calls[0][0]).not.toHaveProperty('apiKey');
  });

  it('drops a model list that answers after a newer request started', async () => {
    let answerOld!: (v: unknown[]) => void;
    api.fetchModels
      .mockImplementationOnce(() => new Promise((resolve) => { answerOld = resolve; }))
      .mockResolvedValueOnce([{ id: 'mistral-large-4' }]);
    const stored = { id: 'm', name: 'M', provider: 'openai' as const, apiKey: 'k', model: '' };
    const { rerender } = render(<ConnectionForm connection={stored} onSave={vi.fn()} onCancel={vi.fn()} />);
    await waitFor(() => expect(api.fetchModels).toHaveBeenCalledTimes(1));
    rerender(<ConnectionForm connection={{ ...stored, provider: 'mistral' }} onSave={vi.fn()} onCancel={vi.fn()} />);
    await waitFor(() => expect(api.fetchModels).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(document.getElementById('model')?.tagName).toBe('BUTTON'));
    await act(async () => answerOld([{ id: 'gpt-5' }]));
    fireEvent.click(document.getElementById('model')!);
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['mistral-large-4']);
  });

  it('saves 0 retries and a 0 ms first delay', async () => {
    const onSave = vi.fn(async (_c: unknown) => {});
    render(<ConnectionForm connection={{ id: 'o', name: 'O', provider: 'openai', apiKey: 'k', model: 'gpt-5', retryPolicy: { maxRetries: 3, initialDelay: 1000, maxDelay: 10000, backoffMultiplier: 2 } }} onSave={onSave} onCancel={vi.fn()} />);
    type('maxRetries', '0');
    type('initialDelay', '0');
    expect(field('maxRetries').value).toBe('0');
    await click('Save Connection');
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toMatchObject({ retryPolicy: { maxRetries: 0, initialDelay: 0 } });
  });
});

describe('the connection list', () => {
  it('stays usable after a failed action, with the error over it', async () => {
    api.getConnections.mockResolvedValue([{ id: 'go', name: 'Go plan', provider: 'openai-compatible', model: 'm' }]);
    api.setConnectionActive.mockRejectedValueOnce(new Error('Server restarting'));
    render(<ConnectionEditor />);
    await screen.findByRole('button', { name: 'Deactivate' });
    await click('Deactivate');
    expect(await screen.findByText('Server restarting')).toBeTruthy();
    expect(screen.getByRole('button', { name: '+ New Connection' })).toBeTruthy();
    expect(screen.getAllByTestId('connection-card')).toHaveLength(1);
    await click('Dismiss');
    expect(screen.queryByText('Server restarting')).toBeNull();
  });
});

describe('text boxes keep what is typed', () => {
  function CommaHarness() {
    const [items, setItems] = useState<string[]>(['a']);
    return <DelimitedInput id="list" value={items} onChange={setItems} parse={parseCommaList} format={formatCommaList} />;
  }

  it('a comma list keeps a trailing comma and space', () => {
    render(<CommaHarness />);
    type('list', 'a,');
    expect(field('list').value).toBe('a,');
    type('list', 'a, ');
    expect(field('list').value).toBe('a, ');
    type('list', 'a, b');
    expect(field('list').value).toBe('a, b');
  });

  it("the persona form's file types", () => {
    render(<PersonaForm connections={[]} onSave={vi.fn()} onCancel={vi.fn()} />);
    type('allowedFileTypes', '.txt,');
    expect(field('allowedFileTypes').value).toBe('.txt,');
  });
});

describe('MCP arguments and environment', () => {
  it('keeps an argument with a space as one argument', () => {
    const args = ['--root', '/data/My Models', 'say "hi"', ''];
    expect(parseArgs(formatArgs(args))).toEqual(args);
    expect(parseArgs(`--root "/data/My Models" -v 'a b'`)).toEqual(['--root', '/data/My Models', '-v', 'a b']);
  });

  it('reports an environment line that is not KEY=value', () => {
    expect(parseEnvLines('A=1\nnot a pair\nB = two = 2')).toEqual({ env: { A: '1', B: 'two = 2' }, invalid: ['not a pair'] });
  });

  it('saves the arguments of an edited server unsplit, and refuses a bad env line', async () => {
    const onSave = vi.fn(async (_c: unknown) => {});
    render(<MCPServerForm server={{ name: 's', type: 'stdio', command: 'node', args: ['--root', '/data/My Models'] }} onSave={onSave} onCancel={vi.fn()} />);
    expect((document.getElementById('args') as HTMLTextAreaElement).value).toBe('--root "/data/My Models"');
    type('args', '--root "/data/My Models" --verbose');
    type('env', 'TOKEN');
    await click('Save Server');
    expect(screen.getByText('Not a KEY=value line: TOKEN')).toBeTruthy();
    type('env', 'TOKEN=abc');
    await click('Save Server');
    expect(onSave.mock.calls[0][0]).toMatchObject({ args: ['--root', '/data/My Models', '--verbose'], env: { TOKEN: 'abc' } });
  });

  it('hides env and header values until the box has focus', () => {
    render(<MCPServerForm server={{ name: 's', type: 'stdio', command: 'node', env: { TOKEN: 'secret-value', HOME_DIR: '${HOME}' } }} onSave={vi.fn()} onCancel={vi.fn()} />);
    const env = document.getElementById('env') as HTMLTextAreaElement;
    expect(env.value).toBe('TOKEN=••••••\nHOME_DIR=${HOME}');
    expect(document.body.textContent).not.toContain('secret-value');
    fireEvent.focus(env);
    expect(env.value).toBe('TOKEN=secret-value\nHOME_DIR=${HOME}');
    fireEvent.blur(env);
    expect(env.value).not.toContain('secret-value');
  });
});

describe('the persona prompt generator', () => {
  it('puts the generated prompt into the form and keeps unsaved edits', async () => {
    api.getConnections.mockResolvedValue([{ id: 'c1', name: 'C', provider: 'openai', model: 'm' }]);
    api.getPersonas.mockResolvedValue([{ id: 'p1', name: 'Original', description: '', systemPrompt: 'OLD PROMPT', connectionId: 'c1', mcpServers: [] }]);
    render(<PersonaEditorWrapper onClose={vi.fn()} />);
    fireEvent.click(await screen.findByTitle('Edit persona'));
    await waitFor(() => expect((document.getElementById('systemPrompt') as HTMLTextAreaElement).value).toBe('OLD PROMPT'));
    type('name', 'Edited name');
    await click(/Generate Prompt/);
    await click('Continue Anyway');
    await waitFor(() => expect(document.getElementById('query')).toBeTruthy());
    type('query', 'a researcher');
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: /Generate Prompt/ }).at(-1)!);
    });
    await screen.findByText('Use This Prompt');
    await click('Use This Prompt');
    await waitFor(() => expect((document.getElementById('systemPrompt') as HTMLTextAreaElement).value).toBe('GENERATED PROMPT'));
    expect(field('name').value).toBe('Edited name');
  });

  it('offers only active text connections and starts on the default native one', async () => {
    api.getDefaultNativeConnection.mockResolvedValue({ id: 'b', effectiveId: 'b', source: 'native' });
    const connections = [
      { id: 'cc', name: 'Claude', provider: 'claude-code' },
      { id: 'a', name: 'A', provider: 'openai', model: 'm' },
      { id: 'off', name: 'Off', provider: 'openai', model: 'm', active: false },
      { id: 'b', name: 'B', provider: 'mistral', model: 'm' },
    ];
    render(<SystemPromptGenerator connections={connections as never} selectedMcpServers={[]} onPromptGenerated={vi.fn()} />);
    await waitFor(() => expect(document.getElementById('connection')!.textContent).toContain('B (mistral)'));
    fireEvent.click(document.getElementById('connection')!);
    expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual(['A (openai)', 'B (mistral)']);
  });
});

describe('new ids', () => {
  it('are left to the server', async () => {
    render(<ConnectionEditor />);
    await click('+ New Connection');
    type('name', 'Модель');
    await choosePreset('LM Studio', 'http://127.0.0.1:1234/v1');
    type('model', 'qwen');
    await click('Save Connection');
    await waitFor(() => expect(api.saveConnection).toHaveBeenCalled());
    expect(api.saveConnection.mock.calls[0][0]).toMatchObject({ id: '', name: 'Модель' });
  });
});
