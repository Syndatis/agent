/**
 * @vitest-environment jsdom
 *
 * The connect screen verifies before it hands off, and says what failed.
 * Seen on the Android app: the screen came straight back after Connect
 * with nothing on it, because the sign-in that followed failed silently.
 */
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest'; // eslint-disable-line import-x/order -- deferred imports below follow vi.mock()

const checkSpy = vi.fn(async (_base: string) => ({ ok: true }) as { ok: true } | { ok: false; reason: string });
const loginSpy = vi.fn(async (_key: string) => ({ sessionId: 's' }));
const setUrlSpy = vi.fn((_url: string) => undefined);
const setKeySpy = vi.fn((_key: string) => undefined);

vi.mock('../../src/lib/api', async () => {
  const { ApiError } = await import('@syndatis-agent/api-client');
  return {
    ApiError,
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
    render(<FirstRunSetup defaultUrl="http://192.168.0.10:4040" error="The server rejected this API key." onComplete={() => {}} />);
    expect(screen.getByTestId('first-run-error').textContent).toBe('The server rejected this API key.');
    expect((screen.getByLabelText('Server URL') as HTMLInputElement).value).toBe('http://192.168.0.10:4040');
  });

  it('says when nothing answers at the address, and does not hand off', async () => {
    const done = vi.fn();
    checkSpy.mockResolvedValue({ ok: false, reason: 'Could not reach http://10.0.0.5:4040: Failed to fetch' });
    render(<FirstRunSetup onComplete={done} />);
    await connect('http://10.0.0.5:4040/');
    expect(checkSpy).toHaveBeenCalledWith('http://10.0.0.5:4040');
    expect(screen.getByTestId('first-run-error').textContent).toContain('Could not reach');
    expect(done).not.toHaveBeenCalled();
    expect(setUrlSpy).not.toHaveBeenCalled();
  });

  it('says when the server requires a key and none was given', async () => {
    const done = vi.fn();
    loginSpy.mockRejectedValue(new ApiError('API key is required.', 400));
    render(<FirstRunSetup onComplete={done} />);
    await connect('http://10.0.0.5:4040');
    expect(screen.getByTestId('first-run-error').textContent).toContain('requires an API key');
    expect(done).not.toHaveBeenCalled();
  });

  it('says when the key is rejected', async () => {
    const done = vi.fn();
    loginSpy.mockRejectedValue(new ApiError('Invalid API key.', 401));
    render(<FirstRunSetup onComplete={done} />);
    await connect('http://10.0.0.5:4040', 'wrong');
    expect(screen.getByTestId('first-run-error').textContent).toBe('The server rejected this API key.');
    expect(done).not.toHaveBeenCalled();
    expect(localStorage.getItem('syndatis.apiKey')).toBeNull();
  });

  it('stores the address and key and hands off once both are accepted', async () => {
    const done = vi.fn();
    render(<FirstRunSetup onComplete={done} />);
    await connect('http://10.0.0.5:4040', 'good-key');
    expect(setUrlSpy).toHaveBeenCalledWith('http://10.0.0.5:4040');
    expect(loginSpy).toHaveBeenCalledWith('good-key');
    expect(setKeySpy).toHaveBeenCalledWith('good-key');
    expect(localStorage.getItem('syndatis.apiKey')).toBe('good-key');
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('accepts a server that needs no key', async () => {
    const done = vi.fn();
    render(<FirstRunSetup onComplete={done} />);
    await connect('http://10.0.0.5:4040');
    expect(loginSpy).toHaveBeenCalledWith('');
    expect(done).toHaveBeenCalledTimes(1);
  });
});
