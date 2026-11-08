/**
 * @vitest-environment jsdom
 *
 * Links out of the app: in the Android app through the shell plugin's
 * `open_url` (the webview opens no second window), elsewhere a new tab.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const surface = vi.hoisted(() => ({ isTauriMobile: vi.fn(() => false) }));
const core = vi.hoisted(() => ({ invoke: vi.fn(async (..._args: unknown[]) => undefined) }));
vi.mock('../../src/lib/surface', () => surface);
vi.mock('@tauri-apps/api/core', () => core);

import { openExternal } from '../../src/lib/open-external';

afterEach(() => vi.restoreAllMocks());

describe('openExternal', () => {
  it('opens a new tab outside the mobile app', async () => {
    const open = vi.spyOn(window, 'open').mockReturnValue({} as Window);
    expect(await openExternal('http://srv/a.html')).toBe(true);
    expect(open).toHaveBeenCalledWith('http://srv/a.html', '_blank', 'noopener,noreferrer');
    expect(core.invoke).not.toHaveBeenCalled();
  });

  it('asks the shell plugin in the mobile app, and falls back to the webview when it cannot', async () => {
    surface.isTauriMobile.mockReturnValue(true);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    expect(await openExternal('http://srv/a.html')).toBe(true);
    expect(core.invoke).toHaveBeenCalledWith('plugin:android-shell|open_url', { url: 'http://srv/a.html' });
    expect(open).not.toHaveBeenCalled();
    core.invoke.mockRejectedValueOnce(new Error('unknown command'));
    expect(await openExternal('http://srv/b.html')).toBe(false);
    expect(open).toHaveBeenCalledWith('http://srv/b.html', '_blank', 'noopener,noreferrer');
  });
});
