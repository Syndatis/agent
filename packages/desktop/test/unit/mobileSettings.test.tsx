/**
 * @vitest-environment jsdom
 *
 * The phone's saved servers: each keeps its own key, one is switched to only
 * after it answered and took the key, and a failure leaves the one in use.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const checkServer = vi.fn();
const verifyApiKey = vi.fn();

vi.mock('../../src/lib/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/lib/api')>()),
  checkServer: (...args: unknown[]) => checkServer(...args),
  verifyApiKey: (...args: unknown[]) => verifyApiKey(...args),
}));

vi.mock('../../src/components/ServerRestartButton', () => ({
  useServerRestart: () => ({ restart: vi.fn(), busy: false, error: '' }),
}));

import { ApiError } from '../../src/lib/api';
import { readSavedServers, SAVED_SERVERS_KEY } from '../../src/lib/saved-servers';
import { MobileSettings } from '../../src/mobile/MobileSettings';

const HOME = 'http://home.example:4040';
const WORK = 'http://work.example:4040';

function renderSettings(onServerChanged = vi.fn()) {
  render(
    <MobileSettings
      serverUrl={HOME}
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
const press = (name: RegExp | string) => fireEvent.click(screen.getByRole('button', { name }));
const status = () => screen.getByRole('status', { name: '' }).textContent;
const inUse = () => [localStorage.getItem('syndatis.serverUrl'), localStorage.getItem('syndatis.apiKey')];

describe('mobile Settings: saved servers', () => {
  beforeEach(() => {
    checkServer.mockReset().mockResolvedValue({ ok: true });
    verifyApiKey.mockReset().mockResolvedValue(undefined);
    localStorage.clear();
    localStorage.setItem('syndatis.serverUrl', HOME);
    localStorage.setItem('syndatis.apiKey', 'home-key');
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('lists the server in use although it was entered before there was a list', () => {
    renderSettings();
    expect(screen.getByRole('button', { name: /^home\.example/ }).getAttribute('aria-current')).toBe('true');
    expect(readSavedServers()).toEqual([{ url: HOME, key: 'home-key', name: '' }]);
  });

  it('adds a server and switches to it, keeping the old one with its key', async () => {
    const changed = renderSettings();
    press('Add a server');
    type(/Name/, 'Work');
    type('Server URL', `${WORK}/`);
    type('API key', 'work-key');
    press('Save and connect');
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(verifyApiKey).toHaveBeenCalledWith(WORK, 'work-key');
    expect(inUse()).toEqual([WORK, 'work-key']);
    expect(readSavedServers()).toEqual([{ url: HOME, key: 'home-key', name: '' }, { url: WORK, key: 'work-key', name: 'Work' }]);
  });

  it('saves a server without contacting it', () => {
    const changed = renderSettings();
    press('Add a server');
    type('Server URL', WORK);
    type('API key', 'work-key');
    press('Save without connecting');
    expect(checkServer).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(inUse()).toEqual([HOME, 'home-key']);
    expect(readSavedServers()).toHaveLength(2);
  });

  it('switches to a saved server with that server\'s key', async () => {
    localStorage.setItem(SAVED_SERVERS_KEY, JSON.stringify([{ url: WORK, key: 'work-key', name: 'Work' }]));
    const changed = renderSettings();
    press(/^Work/);
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(inUse()).toEqual([WORK, 'work-key']);
    expect(readSavedServers().map((s) => s.key)).toEqual(['home-key', 'work-key']);
  });

  it('stays on the server in use when the other does not answer or refuses the key', async () => {
    localStorage.setItem(SAVED_SERVERS_KEY, JSON.stringify([{ url: WORK, key: 'stale', name: 'Work' }]));
    const changed = renderSettings();
    checkServer.mockResolvedValueOnce({ ok: false, reason: 'timed out after 5 s' });
    press(/^Work/);
    await waitFor(() => expect(status()).toBe('timed out after 5 s'));
    expect(verifyApiKey).not.toHaveBeenCalled();
    verifyApiKey.mockRejectedValue(new ApiError('Authentication required.', 401));
    press(/^Work/);
    await waitFor(() => expect(status()).toBe('The server rejected this API key.'));
    expect(inUse()).toEqual([HOME, 'home-key']);
    expect(changed).not.toHaveBeenCalled();
  });

  it('renames the server in use without reconnecting, and checks a new key for it', async () => {
    const changed = renderSettings();
    press('Edit home.example:4040');
    expect(screen.queryByRole('button', { name: 'Remove this server' })).toBeNull();
    type(/Name/, 'Home');
    press('Save');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit Home' })).toBeTruthy());
    expect(checkServer).not.toHaveBeenCalled();
    press('Edit Home');
    type(/API key/, 'new-key');
    press('Save');
    await waitFor(() => expect(changed).toHaveBeenCalled());
    expect(inUse()).toEqual([HOME, 'new-key']);
    expect(readSavedServers()).toEqual([{ url: HOME, key: 'new-key', name: 'Home' }]);
  });

  it('refuses a missing key, a bad address and one already saved', () => {
    renderSettings();
    press('Add a server');
    type('Server URL', 'work.example');
    press('Save without connecting');
    expect(status()).toContain('full URL');
    type('Server URL', WORK);
    press('Save without connecting');
    expect(status()).toBe('An API key is required.');
    type('Server URL', HOME);
    type('API key', 'x');
    press('Save without connecting');
    expect(status()).toContain('already saved');
  });

  it('removes a server and its key', () => {
    localStorage.setItem(SAVED_SERVERS_KEY, JSON.stringify([{ url: WORK, key: 'work-key', name: 'Work' }]));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderSettings();
    press('Edit Work');
    press('Remove this server');
    expect(localStorage.getItem(SAVED_SERVERS_KEY)).not.toContain('work-key');
    expect(screen.queryByRole('button', { name: 'Edit Work' })).toBeNull();
  });
});
