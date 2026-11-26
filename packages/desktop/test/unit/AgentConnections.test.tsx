/**
 * @vitest-environment jsdom
 *
 * Claude Code and Codex as connections: the list shows whether the CLI is
 * signed in and its plan usage, signs it in again, and the form asks only for
 * what a CLI takes.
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
    expect(await providerOptions()).toEqual(['Claude Code (subscription)', 'Codex (subscription)']);
    expect(screen.getByText(/A CLI connection stays a CLI connection/)).toBeTruthy();
    cli.unmount();
    render(<ConnectionForm connection={{ id: 't', name: 'Text', provider: 'openai', apiKey: 'k', model: 'm', metadata: {} }} onSave={vi.fn()} onCancel={vi.fn()} />);
    const text = await providerOptions();
    expect(text).toContain('OpenAI Compatible (LM Studio, Ollama, OpenRouter, Chutes, …)');
    expect(text).not.toContain('Claude Code (subscription)'); expect(text).not.toContain('Codex (subscription)');
    expect(screen.getByText(/A text connection cannot become a CLI connection/)).toBeTruthy();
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
