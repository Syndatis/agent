/**
 * @vitest-environment jsdom
 *
 * The coding agents as connections: the list shows whether each is ready and
 * its plan usage, signs it in again where it can, and the form asks only for
 * what that agent takes.
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  getAgentStatus: vi.fn(),
  startAgentLogin: vi.fn(),
  getAgentLogin: vi.fn(),
  cancelAgentLogin: vi.fn(),
  getExecutorModels: vi.fn(),
  fetchModels: vi.fn(),
  switchSessionConnection: vi.fn(),
}));

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  ...api,
}));

import AgentConnectionStatus, { formatReset } from '../../src/components/AgentConnectionStatus';
import AgentSettingsSwitcher from '../../src/components/AgentSettingsSwitcher';
import ConnectionForm from '../../src/components/ConnectionForm';
import ConnectionList from '../../src/components/ConnectionList';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

const signedIn = {
  provider: 'claude-code' as const,
  binary: { found: true, version: '2.1.322' },
  authenticated: true,
  account: { email: 'someone@example.test', plan: 'max' },
  checkedAt: '2026-11-15T10:00:00.000Z',
};
const signedOut = { ...signedIn, authenticated: false, account: undefined, error: 'Run the sign-in to use this CLI.' };
const usage = {
  provider: 'claude-code' as const,
  available: true,
  plan: 'max',
  windows: [
    { label: '5-hour window', percent: 42, resetsAt: '2026-11-15T14:30:00.000Z', severity: 'normal' as const },
    { label: '7-day window', percent: 93.4, resetsAt: '2026-11-20T08:00:00.000Z', scope: 'Opus' },
  ],
  credits: { balance: '12.50', unlimited: false },
  fetchedAt: '2026-11-15T10:00:01.000Z',
};
const catalog = {
  defaultModel: 'fable',
  efforts: ['low', 'medium', 'high'],
  models: [
    { id: 'fable', name: 'Fable', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
    { id: 'haiku', name: 'Haiku', efforts: ['low', 'medium'] },
  ],
};

async function choose(triggerId: string, optionLabel: string): Promise<void> {
  fireEvent.click(document.getElementById(triggerId)!);
  const option = await screen.findByRole('option', { name: optionLabel });
  await act(async () => {
    fireEvent.mouseDown(option);
  });
}

const listProps = { onEdit: vi.fn(), onDelete: vi.fn(), onDuplicate: vi.fn(), onCreateNew: vi.fn() };

describe('ConnectionList with CLI connections', () => {
  it('names the CLI, reads its sign-in state for that row only, and stars it', async () => {
    api.getAgentStatus.mockResolvedValue({ auth: signedIn });
    const onSetDefault = vi.fn();
    render(
      <ConnectionList
        {...listProps}
        connections={[
          { id: 'go', name: 'Go plan', provider: 'openai-compatible', model: 'm', baseUrl: 'https://go.example.test' },
          { id: 'cc', name: 'My Claude', provider: 'claude-code', model: 'fable', reasoningEffort: 'high', metadata: { access: 'workspace-write' } },
        ]}
        defaultConnectionId={null}
        onSetDefault={onSetDefault}
      />,
    );
    const [, cc] = screen.getAllByTestId('connection-card');
    expect(cc.textContent).toContain('Claude Code');
    expect(cc.textContent).toContain('fable · high');
    expect(cc.textContent).not.toContain('No URL configured');
    await waitFor(() => expect(cc.textContent).toContain('Signed in · someone@example.test · max'));
    expect(api.getAgentStatus).toHaveBeenCalledTimes(1);
    expect(api.getAgentStatus).toHaveBeenCalledWith('cc', { usage: false });
    fireEvent.click(cc.querySelector('button[aria-pressed="false"][title*="default for new chats"]')!);
    expect(onSetDefault).toHaveBeenCalledWith('cc');
  });

  it('names Antigravity and Mistral Agents by their own names, with what each runs', async () => {
    api.getAgentStatus.mockImplementation(async (id: string) => ({ auth: { ...signedIn, provider: id === 'ag' ? 'antigravity' : 'mistral-agents' } }));
    render(
      <ConnectionList
        {...listProps}
        connections={[
          { id: 'ag', name: 'Gravity', provider: 'antigravity', metadata: { access: 'read-only' } },
          { id: 'ma', name: 'Agents', provider: 'mistral-agents', model: 'mistral-large-4', metadata: {} },
        ]}
        defaultConnectionId={null}
        onSetDefault={vi.fn()}
      />,
    );
    const [ag, ma] = screen.getAllByTestId('connection-card');
    expect(ag.textContent).toContain('Antigravity');
    expect(ag.textContent).toContain('CLI default model');
    expect(ag.textContent).toContain('read-only');
    expect(ag.querySelector('button[title*="run the Antigravity CLI"]')).toBeTruthy();
    expect(ma.textContent).toContain('Mistral Agents');
    expect(ma.textContent).toContain('mistral-large-4');
    expect(ma.querySelector('button[title*="run the Mistral Agents SDK"]')).toBeTruthy();
    expect(ma.textContent).not.toContain('No URL configured');
    await waitFor(() => expect(api.getAgentStatus).toHaveBeenCalledTimes(2));
  });
});

describe('AgentConnectionStatus', () => {
  it('says when the CLI is not signed in, with the reason', async () => {
    api.getAgentStatus.mockResolvedValue({ auth: signedOut });
    render(<AgentConnectionStatus connectionId="cc" provider="claude-code" />);
    await screen.findByText('Not signed in');
    expect(screen.getByText('Run the sign-in to use this CLI.')).toBeTruthy();
  });

  it('says when the CLI is not installed', async () => {
    api.getAgentStatus.mockResolvedValue({ auth: { ...signedOut, provider: 'codex', binary: { found: false, error: 'codex is not on PATH.' }, error: undefined } });
    render(<AgentConnectionStatus connectionId="cx" provider="codex" />);
    await screen.findByText('Codex CLI not found');
    expect(screen.getByText('codex is not on PATH.')).toBeTruthy();
  });

  it('loads usage on request: a bar per window, with percent, local reset time, plan and credits', async () => {
    api.getAgentStatus.mockImplementation(async (_id: string, opts?: { usage?: boolean }) => (opts?.usage ? { auth: signedIn, usage } : { auth: signedIn }));
    render(<AgentConnectionStatus connectionId="cc" provider="claude-code" />);
    await screen.findByText(/Signed in/);
    expect(screen.queryByTestId('agent-usage')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    const shown = await screen.findByTestId('agent-usage');
    expect(api.getAgentStatus).toHaveBeenLastCalledWith('cc', { usage: true });
    expect(shown.textContent).toContain('Plan: max · Credits: 12.50');
    expect(shown.textContent).toContain(`42% · resets ${formatReset(usage.windows[0].resetsAt)}`);
    expect(shown.textContent).toContain('7-day window · Opus');
    const bars = screen.getAllByRole('progressbar');
    expect(bars.map((b) => b.getAttribute('aria-valuenow'))).toEqual(['42', '93']);
    // No severity from the server: 90% and over reads as critical.
    expect((bars[1].firstChild as HTMLElement).className).toContain('usage_critical');
    expect((bars[0].firstChild as HTMLElement).className).toContain('usage_normal');
    // Once shown, Refresh reads the usage again too.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => expect(api.getAgentStatus).toHaveBeenCalledTimes(3));
    expect(api.getAgentStatus).toHaveBeenLastCalledWith('cc', { usage: true });
  });

  it('says so when the account reports no usage', async () => {
    api.getAgentStatus.mockResolvedValue({ auth: signedIn, usage: { ...usage, available: false, windows: [], credits: undefined, error: 'Usage is reported for subscriptions only.' } });
    render(<AgentConnectionStatus connectionId="cc" provider="claude-code" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Usage' }));
    await screen.findByText('Usage is reported for subscriptions only.');
  });

  it('signs in: shows the link and the code, polls every 2 s, and reads the status again at the end', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const waiting = { id: 'l1', provider: 'codex' as const, state: 'waiting' as const, url: 'https://auth.example.test/device', code: 'ABCD-1234', startedAt: '2026-11-15T10:00:00.000Z' };
    api.getAgentStatus.mockResolvedValueOnce({ auth: { ...signedOut, provider: 'codex' } }).mockResolvedValue({ auth: { ...signedIn, provider: 'codex' } });
    api.startAgentLogin.mockResolvedValue(waiting);
    api.getAgentLogin.mockResolvedValueOnce(waiting).mockResolvedValue({ ...waiting, state: 'succeeded' });
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    render(<AgentConnectionStatus connectionId="cx" provider="codex" />);
    await screen.findByText('Not signed in');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    const link = await screen.findByRole('link', { name: 'https://auth.example.test/device' });
    expect(link.getAttribute('href')).toBe('https://auth.example.test/device');
    expect(screen.getByText('ABCD-1234')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Copy code' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('ABCD-1234'));
    expect((screen.getByRole('button', { name: 'Sign in' }) as HTMLButtonElement).disabled).toBe(true);

    expect(api.getAgentLogin).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(api.getAgentLogin).toHaveBeenCalledWith('cx', 'l1');
    expect(screen.getByText(/Waiting for the sign-in to finish/)).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    await screen.findByText('Signed in.');
    await screen.findByText(/Signed in · someone@example.test/);
    // It ended, so nothing asks again.
    const polls = api.getAgentLogin.mock.calls.length;
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(api.getAgentLogin.mock.calls.length).toBe(polls);
  });

  it('shows the server\'s message when the CLI needs a terminal, cancels, and reports a failure plainly', async () => {
    const waiting = { id: 'l2', provider: 'claude-code' as const, state: 'waiting' as const, message: 'Run `claude auth login` in a terminal on the server.', startedAt: '2026-11-15T10:00:00.000Z' };
    api.getAgentStatus.mockResolvedValue({ auth: signedOut });
    api.startAgentLogin.mockResolvedValue(waiting);
    api.cancelAgentLogin.mockResolvedValue({ ...waiting, state: 'cancelled' });
    const view = render(<AgentConnectionStatus connectionId="cc" provider="claude-code" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    await screen.findByText('Run `claude auth login` in a terminal on the server.');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await screen.findByText('Sign-in cancelled.');
    expect(api.cancelAgentLogin).toHaveBeenCalledWith('cc', 'l2');
    view.unmount();

    api.startAgentLogin.mockResolvedValue({ ...waiting, id: 'l3', state: 'failed', message: undefined, error: 'The CLI exited before signing in.' });
    render(<AgentConnectionStatus connectionId="cc" provider="claude-code" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in' }));
    await screen.findByText('Sign-in failed: The CLI exited before signing in.');
  });

  it('shows a sign-in the server reports as already under way', async () => {
    api.getAgentStatus.mockResolvedValue({ auth: signedOut, login: { id: 'l9', provider: 'claude-code', state: 'waiting', url: 'https://auth.example.test/x', startedAt: '2026-11-15T10:00:00.000Z' } });
    render(<AgentConnectionStatus connectionId="cc" provider="claude-code" />);
    await screen.findByRole('link', { name: 'https://auth.example.test/x' });
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  });

  it('shows Antigravity as signed out with the terminal hint, and offers no sign-in (the CLI holds it) but a Usage button', async () => {
    api.getAgentStatus.mockResolvedValue({ auth: { ...signedOut, provider: 'antigravity', error: undefined } });
    render(<AgentConnectionStatus connectionId="ag" provider="antigravity" />);
    await screen.findByText('Not signed in');
    expect(screen.getByText('Sign in with agy in a terminal on the server.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Refresh' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Usage' })).toBeTruthy();
  });

  it('shows Antigravity’s quota per model group: used percent, reset time for a window that has started, plan and credits', async () => {
    const quota = { provider: 'antigravity', available: true, plan: 'Google AI Pro', credits: { balance: '0', unlimited: false }, fetchedAt: '2026-12-02T18:00:00Z', windows: [
      { label: '5-hour window', percent: 66, resetsAt: '2026-12-02T20:47:15.000Z', scope: 'Gemini Models' },
      { label: 'Weekly window', percent: 0, scope: 'Claude and GPT models' }] };
    api.getAgentStatus.mockImplementation(async (_id: string, opts?: { usage?: boolean }) => (opts?.usage ? { auth: { ...signedIn, provider: 'antigravity' }, usage: quota } : { auth: { ...signedIn, provider: 'antigravity' } }));
    render(<AgentConnectionStatus connectionId="ag" provider="antigravity" />);
    await screen.findByText(/Signed in/);
    fireEvent.click(screen.getByRole('button', { name: 'Usage' }));
    const shown = await screen.findByTestId('agent-usage');
    expect(api.getAgentStatus).toHaveBeenLastCalledWith('ag', { usage: true });
    expect(shown.textContent).toContain('Plan: Google AI Pro · Credits: 0');
    expect(shown.textContent).toContain(`5-hour window · Gemini Models`);
    expect(shown.textContent).toContain(`66% · resets ${formatReset(quota.windows[0].resetsAt)}`);
    expect(shown.textContent).toContain('Weekly window · Claude and GPT models');
    expect(screen.getAllByRole('progressbar').map((b) => b.getAttribute('aria-valuenow'))).toEqual(['66', '0']);
  });

  it('words Mistral Agents by its key and its helper, not by a CLI or a sign-in', async () => {
    api.getAgentStatus.mockResolvedValue({ auth: { ...signedIn, provider: 'mistral-agents', account: undefined } });
    const view = render(<AgentConnectionStatus connectionId="ma" provider="mistral-agents" />);
    await screen.findByText('API key available');
    expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Usage' })).toBeNull();
    view.unmount();

    api.getAgentStatus.mockResolvedValue({ auth: { ...signedOut, provider: 'mistral-agents', error: 'Set MISTRAL_API_KEY or add a key to the connection.' } });
    const keyless = render(<AgentConnectionStatus connectionId="ma" provider="mistral-agents" />);
    await screen.findByText('No API key');
    expect(screen.getByText('Set MISTRAL_API_KEY or add a key to the connection.')).toBeTruthy();
    keyless.unmount();

    api.getAgentStatus.mockResolvedValue({ auth: { ...signedOut, provider: 'mistral-agents', binary: { found: false, error: 'uv is not on PATH.' }, error: undefined } });
    render(<AgentConnectionStatus connectionId="ma" provider="mistral-agents" />);
    await screen.findByText('Mistral Agents helper not available');
    expect(screen.getByText('uv is not on PATH.')).toBeTruthy();
  });
});

describe('ConnectionForm for a CLI connection', () => {
  it('asks only for name, model, effort, directory and access, and saves nothing else', async () => {
    api.getExecutorModels.mockResolvedValue(catalog);
    api.fetchModels.mockResolvedValue([]);
    const onSave = vi.fn(async (_config: unknown) => {});
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Connection Name *'), { target: { value: 'My Claude' } });
    // A text provider first: its address and key must not survive the switch.
    await choose('provider', 'OpenAI Compatible (LM Studio, Ollama, OpenRouter, Chutes, …)');
    fireEvent.change(screen.getByLabelText('API Key (optional)'), { target: { value: 'sk-stale' } });
    await choose('provider', 'Claude Code (subscription)');
    await screen.findByText(/signs in with its own subscription/);
    await waitFor(() => expect(api.getExecutorModels).toHaveBeenCalledWith('claude-code'));
    for (const id of ['apiKey', 'baseUrl', 'wireApi', 'timeout', 'contextWindow', 'maxCompletionTokens', 'maxParallel', 'maxRetries']) {
      expect(document.getElementById(id), id).toBeNull();
    }
    await waitFor(() => expect(document.getElementById('agentModel')!.textContent).toContain('CLI default · Fable'));
    await choose('agentModel', 'Fable');
    await choose('agentEffort', 'Extra high');
    // Haiku has no "xhigh": the effort falls back to the model's default.
    await choose('agentModel', 'Haiku');
    expect(document.getElementById('agentEffort')!.textContent).toContain('Model default');
    await choose('agentEffort', 'Medium');

    fireEvent.change(screen.getByLabelText('Working directory (optional)'), { target: { value: 'relative/path' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await screen.findByText('Enter an absolute path, or leave it empty');
    expect(onSave).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Working directory (optional)'), { target: { value: '/srv/work' } });
    await choose('agentAccess', 'Read only');
    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const saved = onSave.mock.calls[0][0] as Record<string, unknown>;
    expect(saved).toEqual({
      // A new connection goes without an id: the server makes one.
      id: '',
      name: 'My Claude',
      provider: 'claude-code',
      model: 'haiku',
      reasoningEffort: 'medium',
      metadata: { access: 'read-only', directory: '/srv/work' },
    });
  });

  it('edits an existing one in the same reduced form, keeping a custom model and its other metadata', async () => {
    api.getExecutorModels.mockResolvedValue(catalog);
    const onSave = vi.fn(async (_config: unknown) => {});
    render(
      <ConnectionForm
        connection={{ id: 'cx', name: 'Codex', provider: 'codex', model: 'gpt-custom', reasoningEffort: 'high', metadata: { directory: '/old', headers: { a: 'b' } } }}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    );
    await waitFor(() => expect(api.getExecutorModels).toHaveBeenCalledWith('codex'));
    expect((await screen.findByLabelText('Custom model ID') as HTMLInputElement).value).toBe('gpt-custom');
    expect(document.getElementById('apiKey')).toBeNull();
    expect(document.getElementById('timeout')).toBeNull();
    fireEvent.change(screen.getByLabelText('Working directory (optional)'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toEqual({
      id: 'cx',
      name: 'Codex',
      provider: 'codex',
      model: 'gpt-custom',
      reasoningEffort: 'high',
      metadata: { headers: { a: 'b' }, access: 'workspace-write' },
    });
  });
});

describe('ConnectionForm: defaults and the provider kind on an edit', () => {
  it('sends null for "CLI default" and "Model default", which the server reads as unset', async () => {
    api.getExecutorModels.mockResolvedValue(catalog);
    const onSave = vi.fn(async (_config: unknown) => {});
    render(<ConnectionForm connection={{ id: 'cc', name: 'Claude', provider: 'claude-code', model: 'fable', reasoningEffort: 'xhigh', metadata: {} }} onSave={onSave} onCancel={vi.fn()} />);
    await waitFor(() => expect(document.getElementById('agentModel')!.textContent).toContain('Fable'));
    await choose('agentModel', 'CLI default · Fable');
    await choose('agentEffort', 'Model default · high');
    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toEqual({ id: 'cc', name: 'Claude', provider: 'claude-code', model: null, reasoningEffort: null, metadata: { access: 'workspace-write' } });
  });

  it('a new CLI connection with the defaults sends no model or effort at all', async () => {
    api.getExecutorModels.mockResolvedValue(catalog);
    const onSave = vi.fn(async (_config: unknown) => {});
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Connection Name *'), { target: { value: 'Fresh' } });
    await choose('provider', 'Codex (subscription)');
    await waitFor(() => expect(api.getExecutorModels).toHaveBeenCalledWith('codex'));
    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    const saved = onSave.mock.calls[0][0] as Record<string, unknown>;
    expect(saved).not.toHaveProperty('model'); expect(saved).not.toHaveProperty('reasoningEffort');
  });

  it('an existing connection keeps its kind: a CLI one is offered CLIs only, a text one none', async () => {
    api.getExecutorModels.mockResolvedValue(catalog);
    api.fetchModels.mockResolvedValue([]);
    const providerOptions = async () => {
      fireEvent.click(document.getElementById('provider')!);
      const labels = (await screen.findAllByRole('option')).map((o) => o.textContent);
      fireEvent.click(document.getElementById('provider')!);
      return labels;
    };
    const cli = render(<ConnectionForm connection={{ id: 'cc', name: 'Claude', provider: 'claude-code', metadata: {} }} onSave={vi.fn()} onCancel={vi.fn()} />);
    expect(await providerOptions()).toEqual(['Claude Code (subscription)', 'Codex (subscription)', 'Antigravity (subscription)', 'Mistral Agents (Studio)']);
    expect(screen.getByText(/A CLI connection stays a CLI connection/)).toBeTruthy();
    cli.unmount();
    render(<ConnectionForm connection={{ id: 't', name: 'Text', provider: 'openai', apiKey: 'k', model: 'm', metadata: {} }} onSave={vi.fn()} onCancel={vi.fn()} />);
    const text = await providerOptions();
    expect(text).toContain('OpenAI Compatible (LM Studio, Ollama, OpenRouter, Chutes, …)');
    for (const label of ['Claude Code (subscription)', 'Codex (subscription)', 'Antigravity (subscription)', 'Mistral Agents (Studio)']) expect(text).not.toContain(label);
    expect(screen.getByText(/A text connection cannot become a CLI connection/)).toBeTruthy();
  });
});

describe('ConnectionForm for Antigravity and Mistral Agents', () => {
  const agentCatalog = {
    defaultModel: 'mistral-large-4',
    efforts: ['low', 'high'],
    models: [{ id: 'mistral-large-4', name: 'Mistral Large 4', efforts: ['low', 'high'] }],
  };

  it('Antigravity: no key or address, the CLI holds the sign-in, and a note on Google\'s terms', async () => {
    api.getExecutorModels.mockResolvedValue({ models: [], efforts: [] });
    api.fetchModels.mockResolvedValue([]);
    const onSave = vi.fn(async (_config: unknown) => {});
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Connection Name *'), { target: { value: 'Gravity' } });
    await choose('provider', 'Antigravity (subscription)');
    await waitFor(() => expect(api.getExecutorModels).toHaveBeenCalledWith('antigravity'));
    expect(screen.getByText(/keeps its own sign-in/)).toBeTruthy();
    expect(screen.getByText("Antigravity runs under Google's own Antigravity terms.")).toBeTruthy();
    expect(screen.getByText(/turns down edits and commands/)).toBeTruthy();
    for (const id of ['apiKey', 'baseUrl', 'wireApi', 'timeout']) expect(document.getElementById(id), id).toBeNull();
    expect(document.getElementById('agentModel')!.textContent).toContain('CLI default');
    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toEqual({ id: '', name: 'Gravity', provider: 'antigravity', metadata: { access: 'workspace-write' } });
  });

  it('Mistral Agents: an optional API key and a model, saved with the connection, and a note on Mistral\'s terms', async () => {
    api.getExecutorModels.mockResolvedValue(agentCatalog);
    api.fetchModels.mockResolvedValue([]);
    const onSave = vi.fn(async (_config: unknown) => {});
    render(<ConnectionForm onSave={onSave} onCancel={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Connection Name *'), { target: { value: 'Agents' } });
    // A key typed for another provider must not follow the user here.
    await choose('provider', 'OpenAI Compatible (LM Studio, Ollama, OpenRouter, Chutes, …)');
    fireEvent.change(screen.getByLabelText('API Key (optional)'), { target: { value: 'sk-other' } });
    await choose('provider', 'Mistral Agents (Studio)');
    await waitFor(() => expect(api.getExecutorModels).toHaveBeenCalledWith('mistral-agents'));
    expect(screen.getByText("Mistral Agents runs under Mistral's own terms for its API.")).toBeTruthy();
    expect(document.getElementById('baseUrl')).toBeNull();
    expect((screen.getByLabelText('API Key (optional)') as HTMLInputElement).value).toBe('');
    await waitFor(() => expect(document.getElementById('agentModel')!.textContent).toContain('Agent default · Mistral Large 4'));
    fireEvent.change(screen.getByLabelText('API Key (optional)'), { target: { value: 'sk-mistral' } });
    await choose('agentModel', 'Mistral Large 4');
    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).toEqual({
      id: '', name: 'Agents', provider: 'mistral-agents', model: 'mistral-large-4', apiKey: 'sk-mistral', metadata: { access: 'workspace-write' },
    });
  });

  it('Mistral Agents on an edit: a stored key stays unless a new one is typed, and a test sends its placeholder', async () => {
    api.getExecutorModels.mockResolvedValue(agentCatalog);
    const onSave = vi.fn(async (_config: unknown) => {});
    const onTest = vi.fn(async (_config: unknown) => ({ success: true }));
    render(
      <ConnectionForm
        connection={{ id: 'ma', name: 'Agents', provider: 'mistral-agents', apiKey: '********stored-key:ma', model: 'mistral-large-4', metadata: {} }}
        onSave={onSave}
        onTest={onTest}
        onCancel={vi.fn()}
      />,
    );
    await screen.findByText('A key is stored with this connection. Leave the box empty to keep it.');
    fireEvent.click(screen.getByRole('button', { name: 'Check key' }));
    await waitFor(() => expect(onTest).toHaveBeenCalled());
    expect(onTest.mock.calls[0][0]).toHaveProperty('apiKey', '********stored-key:ma');
    fireEvent.click(screen.getByRole('button', { name: 'Save Connection' }));
    await waitFor(() => expect(onSave).toHaveBeenCalled());
    expect(onSave.mock.calls[0][0]).not.toHaveProperty('apiKey');
  });

  it('a CLI connection never shows the key box', async () => {
    api.getExecutorModels.mockResolvedValue(catalog);
    render(<ConnectionForm connection={{ id: 'cx', name: 'Codex', provider: 'codex', metadata: {} }} onSave={vi.fn()} onCancel={vi.fn()} />);
    await waitFor(() => expect(api.getExecutorModels).toHaveBeenCalledWith('codex'));
    expect(document.getElementById('apiKey')).toBeNull();
    expect(screen.queryByText(/under Google's own|under Mistral's own/)).toBeNull();
  });
});

describe('AgentSettingsSwitcher', () => {
  it('goes back to the CLI default model and the model default effort by sending null', async () => {
    api.switchSessionConnection.mockResolvedValue({ ok: true, connectionId: 'cc', model: 'opus', continued: false });
    const onChanged = vi.fn();
    render(<AgentSettingsSwitcher sessionId="s1" provider="claude-code" model="haiku" effort="medium" catalog={catalog} running={false} onChanged={onChanged} />);
    const [model, effort] = screen.getAllByRole('combobox') as HTMLSelectElement[];
    // Both defaults are offered while a model and an effort are set.
    expect([...model.options].map((o) => o.textContent)).toContain('CLI default');
    expect([...effort.options].map((o) => o.textContent)).toContain('Model default');
    fireEvent.change(model, { target: { value: '' } });
    fireEvent.change(effort, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    await waitFor(() => expect(api.switchSessionConnection).toHaveBeenCalledWith('s1', undefined, { model: null, effort: null }));
    // What the server answered is shown, the cleared effort included.
    expect(onChanged).toHaveBeenCalledWith({ model: 'opus', effort: undefined });
  });

  it('an effort-only change names no model, so the server leaves the model alone', async () => {
    api.switchSessionConnection.mockResolvedValue({ ok: true, connectionId: 'cc', model: 'delisted', effort: 'low', continued: false });
    render(<AgentSettingsSwitcher sessionId="s1" provider="claude-code" model="delisted" effort="high" catalog={catalog} running={false} onChanged={vi.fn()} />);
    fireEvent.change(screen.getAllByRole('combobox')[1], { target: { value: 'low' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    await waitFor(() => expect(api.switchSessionConnection).toHaveBeenCalledWith('s1', undefined, { effort: 'low' }));
  });

  it('changes model and effort on the chat\'s own connection and says when it applies', async () => {
    api.switchSessionConnection.mockResolvedValue({ ok: true, connectionId: 'cc', model: 'haiku', effort: 'medium', continued: false });
    const onChanged = vi.fn();
    render(<AgentSettingsSwitcher sessionId="s1" provider="claude-code" model="fable" effort="xhigh" catalog={catalog} running onChanged={onChanged} />);
    expect(screen.getByText(/applies from the next turn/)).toBeTruthy();
    expect(screen.getByText(/turn in progress finishes/)).toBeTruthy();
    const [model, effort] = screen.getAllByRole('combobox') as HTMLSelectElement[];
    expect(model.value).toBe('fable');
    expect(effort.value).toBe('xhigh');
    expect((screen.getByRole('button', { name: 'Change' }) as HTMLButtonElement).disabled).toBe(true);
    // Haiku has no "xhigh": the effort moves to one it has.
    fireEvent.change(model, { target: { value: 'haiku' } });
    expect(effort.value).toBe('low');
    fireEvent.change(effort, { target: { value: 'medium' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalledWith({ model: 'haiku', effort: 'medium' }));
    expect(api.switchSessionConnection).toHaveBeenCalledWith('s1', undefined, { model: 'haiku', effort: 'medium' });
  });

  it('shows the server\'s refusal', async () => {
    api.switchSessionConnection.mockRejectedValue(new Error('Haiku takes low or medium.'));
    render(<AgentSettingsSwitcher sessionId="s1" provider="codex" model="fable" effort="low" catalog={null} running={false} onChanged={vi.fn()} />);
    fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: '__custom' } });
    fireEvent.change(screen.getByLabelText('Custom model ID'), { target: { value: 'gpt-x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Change' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Haiku takes low or medium.');
  });
});
