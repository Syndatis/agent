/**
 * @vitest-environment jsdom
 *
 * The connect screen verifies before it hands off, and says what failed,
 * so a sign-in that fails after Connect never leaves the screen blank.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest'; // eslint-disable-line import-x/order -- deferred imports below follow vi.mock()

const checkSpy = vi.fn(async (_base: string) => ({ ok: true }) as { ok: true } | { ok: false; reason: string });
const loginSpy = vi.fn(async (_key: string) => ({ sessionId: 's' }));
const setUrlSpy = vi.fn((_url: string) => undefined);
const setKeySpy = vi.fn((_key: string) => undefined);

const verifySpy = vi.fn(async (_base: string, _key: string) => undefined);

vi.mock('../../src/lib/api', async (importOriginal) => {
  const { ApiError } = await import('@syndatis-agent/api-client');
  return {
    ...(await importOriginal<typeof import('../../src/lib/api')>()),
    ApiError,
    verifyApiKey: (base: string, key: string) => verifySpy(base, key),
    checkServer: (base: string) => checkSpy(base),
    login: (key: string) => loginSpy(key),
    setServerUrl: (url: string) => setUrlSpy(url),
    setApiKey: (key: string) => setKeySpy(key),
    describeLoginFailure: (err: unknown) =>
      err instanceof ApiError && err.status === 401 ? 'The server rejected this API key.' : String(err),
  };
});

/* eslint-disable import-x/order -- deferred until after vi.mock() above */
import { ApiError } from '@syndatis-agent/api-client';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';

import FirstRunSetup from '../../src/components/FirstRunSetup';
/* eslint-enable import-x/order */

afterEach(() => {
  cleanup();
  checkSpy.mockReset();
  checkSpy.mockResolvedValue({ ok: true });
  loginSpy.mockReset();
  loginSpy.mockResolvedValue({ sessionId: 's' });
  setUrlSpy.mockClear();
  setKeySpy.mockClear();
  localStorage.clear();
});

async function connect(url: string, key = '') {
  fireEvent.change(screen.getByLabelText('Server URL'), { target: { value: url } });
  if (key) fireEvent.change(screen.getByLabelText('API key'), { target: { value: key } });
  await act(async () => {
    fireEvent.click(screen.getByText('Connect'));
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe('FirstRunSetup', () => {
  it('shows the reason the app sent it back with, and the address it had', () => {
    render(<FirstRunSetup defaultUrl="http://192.0.2.10:4040" error="The server rejected this API key." onComplete={() => {}} />);
    expect(screen.getByTestId('first-run-error').textContent).toBe('The server rejected this API key.');
    expect((screen.getByLabelText('Server URL') as HTMLInputElement).value).toBe('http://192.0.2.10:4040');
  });

  it('says when nothing answers at the address, and does not hand off', async () => {
    const done = vi.fn();
    checkSpy.mockResolvedValue({ ok: false, reason: 'Could not reach http://192.0.2.10:4040: Failed to fetch' });
    render(<FirstRunSetup onComplete={done} />);
    await connect('http://192.0.2.10:4040/');
    expect(checkSpy).toHaveBeenCalledWith('http://192.0.2.10:4040');
    expect(screen.getByTestId('first-run-error').textContent).toContain('Could not reach');
    expect(done).not.toHaveBeenCalled();
    expect(setUrlSpy).not.toHaveBeenCalled();
  });

  it('says when the server requires a key and none was given', async () => {
    const done = vi.fn();
    loginSpy.mockRejectedValue(new ApiError('API key is required.', 400));
    render(<FirstRunSetup onComplete={done} />);
    await connect('http://192.0.2.10:4040');
    expect(screen.getByTestId('first-run-error').textContent).toContain('requires an API key');
    expect(done).not.toHaveBeenCalled();
  });

  it('says when the key is rejected', async () => {
    const done = vi.fn();
    loginSpy.mockRejectedValue(new ApiError('Invalid API key.', 401));
    render(<FirstRunSetup onComplete={done} />);
    await connect('http://192.0.2.10:4040', 'wrong');
    expect(screen.getByTestId('first-run-error').textContent).toBe('The server rejected this API key.');
    expect(done).not.toHaveBeenCalled();
    expect(localStorage.getItem('syndatis.apiKey')).toBeNull();
  });

  it('stores the address and key and hands off once both are accepted', async () => {
    const done = vi.fn();
    render(<FirstRunSetup onComplete={done} />);
    await connect('http://192.0.2.10:4040', 'good-key');
    expect(setUrlSpy).toHaveBeenCalledWith('http://192.0.2.10:4040');
    expect(loginSpy).toHaveBeenCalledWith('good-key');
    expect(setKeySpy).toHaveBeenCalledWith('good-key');
    expect(localStorage.getItem('syndatis.apiKey')).toBe('good-key');
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('accepts a server that needs no key', async () => {
    const done = vi.fn();
    render(<FirstRunSetup onComplete={done} />);
    await connect('http://192.0.2.10:4040');
    expect(loginSpy).toHaveBeenCalledWith('');
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('offers the saved servers on the phone and connects to the one chosen', async () => {
    const done = vi.fn();
    const saved = [{ url: 'http://a.example', key: 'a-key', name: 'A' }, { url: 'http://b.example', key: 'b-key', name: 'B' }];
    localStorage.setItem('syndatis.savedServers', JSON.stringify(saved));
    render(<FirstRunSetup savedServers onComplete={done} />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^B/ }));
    });
    expect(verifySpy).toHaveBeenCalledWith('http://b.example', 'b-key');
    expect(setUrlSpy).toHaveBeenCalledWith('http://b.example');
    expect(localStorage.getItem('syndatis.apiKey')).toBe('b-key');
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('saves the server connected to beside the one it could not reach, on the phone only', async () => {
    localStorage.setItem('syndatis.serverUrl', 'http://a.example');
    localStorage.setItem('syndatis.apiKey', 'a-key');
    const { unmount } = render(<FirstRunSetup onComplete={() => {}} />);
    await connect('http://b.example', 'b-key');
    expect(localStorage.getItem('syndatis.savedServers')).toBeNull();
    unmount();
    localStorage.setItem('syndatis.apiKey', 'a-key');
    render(<FirstRunSetup savedServers onComplete={() => {}} />);
    await connect('http://b.example', 'b-key');
    expect(JSON.parse(localStorage.getItem('syndatis.savedServers') ?? '[]')).toEqual([
      { url: 'http://a.example', key: 'a-key', name: '' },
      { url: 'http://b.example', key: 'b-key', name: '' },
    ]);
  });
});
