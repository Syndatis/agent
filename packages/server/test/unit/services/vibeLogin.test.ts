import { homedir } from 'node:os';
import { join } from 'node:path';

import { activeAgentLogin, cancelAgentLogin, getAgentLogin, startAgentLogin, stopAgentLogins } from '../../../src/services/agent/login.js';
import { vibeMissingMessage } from '../../../src/services/agent/vibe.js';
import { fakeVibe } from '../../fixtures/vibe-test.js';

const provider = 'mistral-agents';
const missingLink = 'Mistral Vibe returned no usable sign-in link.';
let fake: ReturnType<typeof fakeVibe>;

beforeEach(() => { fake = fakeVibe(); });
afterEach(async () => {
  vi.useRealTimers();
  await stopAgentLogins();
  let authentications: Array<Record<string, unknown>> = [];
  try {
    authentications = fake.requests().filter(({ method }) => method === 'authenticate').map(({ params }) => params);
  } catch { /* a test whose binary never started writes no log */ }
  fake.close();
  // Sign-in only ever sends the delegated flow: the non-delegated `browser-auth` opens a
  // browser on the server host, and either method carries its `action` in request `_meta`.
  for (const params of authentications) expect(params).toMatchObject({
    methodId: 'browser-auth-delegated', _meta: { action: expect.stringMatching(/^(start|complete)$/) },
  });
});

it.each(['0', '1'])('publishes the delegated browser or device login (%s) and waits for completion', async (device) => {
  vi.stubEnv('FAKE_AUTH_DEVICE', device);
  const started = await startAgentLogin(provider);
  expect(started).toMatchObject({ provider, state: 'waiting', url: 'https://mistral.example/sign-in' });
  if (device === '1') expect(started).toMatchObject({ code: 'CODE-123', message: 'Sign in on the Mistral page and enter the code shown.' });
  else { expect(started.code).toBeUndefined(); expect(started.message).toBeUndefined(); }
  expect(activeAgentLogin(provider)?.id).toBe(started.id);
  await vi.waitFor(() => expect(getAgentLogin(started.id)?.state).toBe('succeeded'));
  const [init, start, complete] = fake.requests();
  expect(init).toEqual({ method: 'initialize', params: {
    protocolVersion: 1, clientCapabilities: { _meta: { 'browser-auth-delegated': true } },
    clientInfo: { name: 'syndatis-agent', title: 'Syndatis Agent', version: '1.0.0' },
  } });
  expect(start).toEqual({ method: 'authenticate', params: { methodId: 'browser-auth-delegated', _meta: { action: 'start' } } });
  expect(complete).toEqual({ method: 'authenticate', params: { methodId: 'browser-auth-delegated', _meta: { action: 'complete', attemptId: 'attempt-1' } } });
  expect(activeAgentLogin(provider)).toBeUndefined();
  await vi.waitFor(() => expect(() => process.kill(fake.pids()[0], 0)).toThrow('ESRCH'));
});

it('starts Vibe with no arguments, the isolated Vibe home and without server secrets or API keys', async () => {
  vi.stubEnv('MISTRAL_API_KEY', 'sk-test');
  vi.stubEnv('SESSION_SECRET', 'test-secret');
  const login = await startAgentLogin(provider);
  await vi.waitFor(() => expect(getAgentLogin(login.id)?.state).toBe('succeeded'));
  const rows = fake.logged();
  expect(rows.some(({ envNames }) => envNames)).toBe(true);
  expect(rows.find(({ cwd }) => cwd)?.cwd).toBe(homedir());
  expect(rows.find(({ vibeOidcFlow }) => vibeOidcFlow !== undefined)?.vibeOidcFlow).toBe('device');
  for (const row of rows) {
    if (row.argv) expect(row.argv).toEqual([]);
    if (row.envNames) {
      expect(row.envNames).not.toContain('MISTRAL_API_KEY');
      expect(row.envNames).not.toContain('SESSION_SECRET');
    }
  }
});

it('keeps an explicit VIBE_CLI_OIDC_FLOW override when starting sign-in', async () => {
  vi.stubEnv('VIBE_CLI_OIDC_FLOW', 'browser');
  const login = await startAgentLogin(provider);
  await vi.waitFor(() => expect(getAgentLogin(login.id)?.state).toBe('succeeded'));
  expect(fake.logged().find(({ vibeOidcFlow }) => vibeOidcFlow !== undefined)?.vibeOidcFlow).toBe('browser');
});

it('clears the device-flow waiting message when sign-in fails', async () => {
  vi.stubEnv('FAKE_AUTH_DEVICE', '1');
  vi.stubEnv('FAKE_AUTH_EXPIRED', '1');
  const login = await startAgentLogin(provider);
  expect(login.message).toBe('Sign in on the Mistral page and enter the code shown.');
  await vi.waitFor(() => expect(getAgentLogin(login.id)?.state).toBe('failed'));
  expect(getAgentLogin(login.id)?.message).toBeUndefined();
});

it('cancels a blocking complete and reaps the child', async () => {
  vi.stubEnv('FAKE_AUTH_COMPLETE_MS', '60000');
  const login = await startAgentLogin(provider);
  await vi.waitFor(() => expect(fake.requests()).toHaveLength(3));
  expect(await cancelAgentLogin(login.id)).toMatchObject({ state: 'cancelled' });
  expect(getAgentLogin(login.id)?.state).toBe('cancelled');
  expect(() => process.kill(fake.pids()[0], 0)).toThrow('ESRCH');
});

it('times out a blocking complete and reaps the child', async () => {
  vi.stubEnv('FAKE_AUTH_COMPLETE_MS', '60000');
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const login = await startAgentLogin(provider);
  await vi.advanceTimersByTimeAsync(300_000);
  expect(getAgentLogin(login.id)).toMatchObject({ state: 'failed', error: 'Sign-in timed out. Start again.' });
  // Wait on the same close promise even though the timeout already changed state.
  await cancelAgentLogin(login.id);
  expect(() => process.kill(fake.pids()[0], 0)).toThrow('ESRCH');
});

it('reports -32602 with a fixed message', async () => {
  vi.stubEnv('FAKE_AUTH_EXPIRED', '1');
  const login = await startAgentLogin(provider);
  await vi.waitFor(() => expect(getAgentLogin(login.id)).toMatchObject({
    state: 'failed', error: 'Mistral sign-in expired or was rejected. Start it again.',
  }));
  await cancelAgentLogin(login.id);
  expect(() => process.kill(fake.pids()[0], 0)).toThrow('ESRCH');
});

it('reports any other failed complete with a fixed message, not the provider detail', async () => {
  vi.stubEnv('FAKE_AUTH_COMPLETE_ERROR', '-32603');
  const login = await startAgentLogin(provider);
  await vi.waitFor(() => expect(getAgentLogin(login.id)?.state).toBe('failed'));
  expect(getAgentLogin(login.id)).toMatchObject({ state: 'failed', error: 'Mistral sign-in failed. Start it again.' });
  expect(getAgentLogin(login.id)?.error).not.toContain('provider detail');
  await cancelAgentLogin(login.id);
  expect(() => process.kill(fake.pids()[0], 0)).toThrow('ESRCH');
});

it('refuses a sign-in URL outside HTTP and HTTPS before sending complete', async () => {
  vi.stubEnv('FAKE_AUTH_URL', 'file:///path');
  expect(await startAgentLogin(provider)).toMatchObject({ state: 'failed', error: missingLink });
  expect(fake.requests()).toHaveLength(2);
  expect(() => process.kill(fake.pids()[0], 0)).toThrow('ESRCH');
});

it.each([
  ['plain HTTP to a public host', 'http://console.mistral.ai/sign-in'],
  ['a URL carrying a user name', 'https://console.mistral.ai@evil.example/sign-in'],
  ['a URL carrying a password', 'https://user:secret@console.mistral.ai/sign-in'],
  ['an overlong link', `https://mistral.example/${'x'.repeat(4096)}`],
])('refuses a sign-in link with %s before sending complete', async (_case, url) => {
  vi.stubEnv('FAKE_AUTH_URL', url);
  expect(await startAgentLogin(provider)).toMatchObject({ state: 'failed', error: missingLink });
  expect(fake.requests().map(({ method }) => method)).toEqual(['initialize', 'authenticate']);
  expect(() => process.kill(fake.pids()[0], 0)).toThrow('ESRCH');
});

it('accepts plain HTTP on the loopback address for a local CLI', async () => {
  vi.stubEnv('FAKE_AUTH_URL', 'http://127.0.0.1:3000/sign-in');
  const login = await startAgentLogin(provider);
  expect(login).toMatchObject({ state: 'waiting', url: 'http://127.0.0.1:3000/sign-in' });
  await vi.waitFor(() => expect(getAgentLogin(login.id)?.state).toBe('succeeded'));
});

it('refuses an overlong user code before sending complete', async () => {
  vi.stubEnv('FAKE_AUTH_DEVICE', '1');
  vi.stubEnv('FAKE_AUTH_USER_CODE', 'C'.repeat(65));
  expect(await startAgentLogin(provider)).toMatchObject({ state: 'failed', error: missingLink });
  expect(fake.requests().map(({ method }) => method)).toEqual(['initialize', 'authenticate']);
  expect(() => process.kill(fake.pids()[0], 0)).toThrow('ESRCH');
});

it.each([['FAKE_AUTH_NO_ATTEMPT', '1'], ['FAKE_AUTH_URL', '']])('refuses a start answer without a usable link (%s) before sending complete', async (name, value) => {
  vi.stubEnv(name, value);
  expect(await startAgentLogin(provider)).toMatchObject({ state: 'failed', error: missingLink });
  expect(fake.requests().map(({ method }) => method)).toEqual(['initialize', 'authenticate']);
  expect(() => process.kill(fake.pids()[0], 0)).toThrow('ESRCH');
});

it('names vibe-acp when the CLI cannot start', async () => {
  vi.stubEnv('SYNDATIS_VIBE_BIN', join(fake.dir, 'missing-vibe'));
  expect(await startAgentLogin(provider)).toMatchObject({ state: 'failed', error: vibeMissingMessage() });
});

it('replaces a sign-in under way as soon as another is requested, without waiting for its start request', async () => {
  vi.stubEnv('FAKE_AUTH_START_MS', '60000');
  const first = startAgentLogin(provider);
  let firstId: string | undefined;
  await vi.waitFor(() => {
    firstId = activeAgentLogin(provider)?.id;
    expect(fake.requests().map(({ method }) => method)).toEqual(['initialize', 'authenticate']);
  });
  // The earlier authenticate start is still unanswered: the new request cancels it now.
  const second = startAgentLogin(provider);
  vi.stubEnv('FAKE_AUTH_START_MS', '0');
  await vi.waitFor(() => expect(getAgentLogin(firstId ?? '')?.state).toBe('cancelled'));
  expect(await first).toMatchObject({ state: 'cancelled' });
  const replaced = await second;
  expect(replaced).toMatchObject({ state: 'waiting', url: 'https://mistral.example/sign-in' });
  await vi.waitFor(() => expect(getAgentLogin(replaced.id)?.state).toBe('succeeded'));
  expect(activeAgentLogin(provider)).toBeUndefined();
  for (const pid of fake.pids()) expect(() => process.kill(pid, 0)).toThrow('ESRCH');
});

it('spawns no child for a start queued behind the login that shutdown cancelled', async () => {
  vi.stubEnv('FAKE_AUTH_START_MS', '60000');
  const first = startAgentLogin(provider);
  const queued = startAgentLogin(provider);
  await vi.waitFor(() => expect(fake.requests().map(({ method }) => method)).toEqual(['initialize', 'authenticate']));
  await stopAgentLogins();
  expect(await first).toMatchObject({ state: 'cancelled' });
  expect(await queued).toMatchObject({ state: 'failed', error: 'The server shut down before sign-in could start.' });
  expect(fake.pids()).toHaveLength(1);
  expect(activeAgentLogin(provider)).toBeUndefined();
});
