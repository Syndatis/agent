/**
 * @vitest-environment jsdom
 *
 * Changing the server on the phone: the address is checked the way the
 * connect screen checks it (through Rust in the app), a typed key is signed
 * in with before it is kept, and each failure says what went wrong.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const checkServer = vi.fn();
const login = vi.fn();
const setServerUrl = vi.fn();
const setApiKey = vi.fn();

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  checkServer: (...args: unknown[]) => checkServer(...args),
  login: (...args: unknown[]) => login(...args),
  setServerUrl: (...args: unknown[]) => setServerUrl(...args),
  setApiKey: (...args: unknown[]) => setApiKey(...args),
}));

vi.mock('../../src/components/ServerRestartButton', () => ({
  useServerRestart: () => ({ restart: vi.fn(), busy: false, error: '' }),
}));

import { ApiError } from '../../src/lib/api';
import { MobileSettings } from '../../src/mobile/MobileSettings';

function renderSettings(onServerChanged = vi.fn()) {
  render(
    <MobileSettings
      serverUrl="http://old.example:4040"
      speech={null}
      speechReady={false}
      speechLanguage=""
      onSpeechLanguage={() => {}}
      webDictation={false}
      onWebDictation={() => {}}
      onSpeechPrepared={() => {}}
      onServerChanged={onServerChanged}
    />,
  );
  return onServerChanged;
}

function type(label: RegExp | string, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe('mobile Settings: changing the server', () => {
  beforeEach(() => {
    checkServer.mockReset();
    login.mockReset();
    setServerUrl.mockReset();
    setApiKey.mockReset();
    localStorage.clear();
  });
  afterEach(cleanup);

  it('shows why an address did not answer', async () => {
    checkServer.mockResolvedValue({ ok: false, reason: 'Could not reach http://new.example:4040: timed out after 5 s' });
    const changed = renderSettings();
    type('Server URL', 'http://new.example:4040/');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('timed out after 5 s'));
    expect(checkServer).toHaveBeenCalledWith('http://new.example:4040');
    expect(setServerUrl).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
  });

  it('signs in with a typed key before keeping it, and keeps the old server when it is refused', async () => {
    checkServer.mockResolvedValue({ ok: true });
    login.mockRejectedValue(new ApiError('Authentication required.', 401));
    localStorage.setItem('syndatis.apiKey', 'old-key');
    const changed = renderSettings();
    type('Server URL', 'http://new.example:4040');
    type(/API key/, 'wrong-key');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByRole('status').textContent).toBe('The server rejected this API key.'));
    expect(login).toHaveBeenCalledWith('wrong-key');
    expect(setServerUrl).toHaveBeenLastCalledWith('http://old.example:4040');
    expect(setApiKey).toHaveBeenLastCalledWith('old-key');
    expect(localStorage.getItem('syndatis.apiKey')).toBe('old-key');
    expect(changed).not.toHaveBeenCalled();
  });

  it('saves a server and key that work', async () => {
    checkServer.mockResolvedValue({ ok: true });
    login.mockResolvedValue({ sessionId: 's' });
    const changed = renderSettings();
    type('Server URL', 'http://new.example:4040');
    type(/API key/, 'good-key');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(setServerUrl).toHaveBeenLastCalledWith('http://new.example:4040');
    expect(localStorage.getItem('syndatis.apiKey')).toBe('good-key');
    expect(screen.getByRole('status').textContent).toBe('Saved.');
  });
});
