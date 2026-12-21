import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { reapChild } from '@syndatis-agent/core/lib/child-reaper';

import { CodexAppServer } from '../../../src/services/agent/codex-app-server.js';
import { activeAgentLogin, cancelAgentLogin, getAgentLogin, startAgentLogin, stopAgentLogins } from '../../../src/services/agent/login.js';
import { claudeAuthJson } from '../../../src/services/agent/status.js';

vi.mock('node:child_process', async (importOriginal) => ({ ...await importOriginal<typeof import('node:child_process')>(), spawn: vi.fn() }));
vi.mock('@syndatis-agent/core/lib/child-reaper', () => ({ reapChild: vi.fn(async () => {}), withParentDeathSignal: (command: string, args: string[]) => ({ command, args }) }));
vi.mock('../../../src/services/agent/status.js', () => ({ claudeAuthJson: vi.fn(), invalidateAgentAuth: vi.fn() }));
vi.mock('../../../src/services/agent/usage.js', () => ({ invalidateAgentUsage: vi.fn() }));
vi.mock('../../../src/services/agent/codex-app-server.js', () => ({ CodexAppServer: vi.fn() }));
let notify: (method: string, params: unknown) => void;
let child: EventEmitter & { stdout: PassThrough; stderr: PassThrough };
let close: ReturnType<typeof vi.fn>;
const ids: string[] = [];
beforeEach(() => {
  vi.useFakeTimers();
  child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
  vi.mocked(spawn).mockReturnValue(child as never);
  vi.mocked(claudeAuthJson).mockResolvedValue({ loggedIn: false });
  close = vi.fn(async () => {});
  vi.mocked(CodexAppServer).mockImplementation(function () { return { close, request: async () => ({ type: 'chatgpt', authUrl: 'https://example.invalid/login' }), onNotification: (callback: typeof notify) => { notify = callback; } } as never; });
});
afterEach(async () => { for (const id of ids.splice(0)) await cancelAgentLogin(id); vi.useRealTimers(); vi.clearAllMocks(); });
const start = async (provider: 'codex' | 'claude-code') => { const login = await startAgentLogin(provider); ids.push(login.id); return login; };

test('Codex exposes browser URL, completes and reaps its child', async () => {
  const login = await start('codex');
  expect(login).toMatchObject({ state: 'waiting', url: 'https://example.invalid/login' });
  notify('account/login/completed', { success: true });
  await vi.waitFor(() => expect(getAgentLogin(login.id)?.state).toBe('succeeded'));
  expect(close).toHaveBeenCalledOnce();
});
test('Codex failures use a fixed error; replacement cancels the old login', async () => {
  const first = await start('codex'); const second = await start('codex');
  expect(getAgentLogin(first.id)?.state).toBe('cancelled');
  notify('account/login/completed', { success: false, error: 'untrusted provider output' });
  expect(getAgentLogin(second.id)).toMatchObject({ state: 'failed', error: 'Codex sign-in failed.' });
});
test.each(['codex', 'claude-code'] as const)('%s timeout and cancellation close the child', async (provider) => {
  const login = await start(provider);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(getAgentLogin(login.id)?.state).toBe('failed');
  const next = await start(provider);
  expect((await cancelAgentLogin(next.id))?.state).toBe('cancelled');
  expect(provider === 'codex' ? close : reapChild).toHaveBeenCalled();
});
test('Claude finds a split URL and detects a new login', async () => {
  const login = await start('claude-code');
  child.stdout.write('Open https://exam'); child.stdout.write('ple.invalid/login\n');
  vi.mocked(claudeAuthJson).mockResolvedValue({ loggedIn: true });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(getAgentLogin(login.id)).toMatchObject({ state: 'succeeded', url: 'https://example.invalid/login' });
  expect(reapChild).toHaveBeenCalledWith(child);
});
test('Claude existing credentials do not prematurely finish re-authentication; no URL shows terminal guidance', async () => {
  vi.mocked(claudeAuthJson).mockResolvedValue({ loggedIn: true });
  const login = await start('claude-code');
  await vi.advanceTimersByTimeAsync(15_000);
  expect(getAgentLogin(login.id)).toMatchObject({ state: 'waiting', message: expect.stringContaining('claude auth login') });
  child.emit('close', 0);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(getAgentLogin(login.id)?.state).toBe('succeeded');
});
test('Claude non-zero exit fails without exposing output', async () => {
  const login = await start('claude-code'); child.stderr.write('untrusted provider output'); child.emit('close', 1);
  expect(getAgentLogin(login.id)).toMatchObject({ state: 'failed', error: expect.not.stringContaining('untrusted') });
});
test('without a status read before the sign-in, the account already signed in is not taken for the new one', async () => {
  vi.mocked(claudeAuthJson).mockRejectedValueOnce(new Error('status timed out'));
  vi.mocked(claudeAuthJson).mockResolvedValue({ loggedIn: true, email: 'old' });
  const login = await start('claude-code');
  await vi.advanceTimersByTimeAsync(6_000);
  expect(getAgentLogin(login.id)?.state).toBe('waiting');
  vi.mocked(claudeAuthJson).mockResolvedValue({ loggedIn: true, email: 'new' });
  await vi.advanceTimersByTimeAsync(2_000);
  expect(getAgentLogin(login.id)?.state).toBe('succeeded');
});
test('without a status read before the sign-in, a finished login process still completes it', async () => {
  vi.mocked(claudeAuthJson).mockRejectedValueOnce(new Error('status timed out'));
  vi.mocked(claudeAuthJson).mockResolvedValue({ loggedIn: true, email: 'same' });
  const login = await start('claude-code');
  await vi.advanceTimersByTimeAsync(4_000);
  expect(getAgentLogin(login.id)?.state).toBe('waiting');
  child.emit('close', 0);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(getAgentLogin(login.id)?.state).toBe('succeeded');
});
test('the sign-in under way is named per provider, and a shutdown stops them all', async () => {
  expect(activeAgentLogin('codex')).toBeUndefined();
  const codex = await start('codex'); const claude = await start('claude-code');
  expect(activeAgentLogin('codex')).toMatchObject({ id: codex.id, state: 'waiting', url: 'https://example.invalid/login' });
  expect(activeAgentLogin('claude-code')?.id).toBe(claude.id);
  await stopAgentLogins();
  expect(getAgentLogin(codex.id)?.state).toBe('cancelled');
  expect(getAgentLogin(claude.id)?.state).toBe('cancelled');
  expect(activeAgentLogin('codex')).toBeUndefined();
  expect(close).toHaveBeenCalled(); expect(reapChild).toHaveBeenCalledWith(child);
});
