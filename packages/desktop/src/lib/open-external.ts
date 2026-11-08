import type { MouseEvent } from 'react';

import { isTauriMobile } from './surface';

/**
 * Open a link outside the app. In the Android app a `target="_blank"` link
 * replaced the app's own page (the webview opens no second window), so there
 * the system browser is asked to open it (`ShellPlugin.openUrl`). Elsewhere it
 * is a new tab. Returns false when nothing could open it.
 */
export async function openExternal(url: string): Promise<boolean> {
  if (isTauriMobile()) {
    try {
      const { invoke } = await import('@tauri-apps/api/core');
      await invoke('plugin:android-shell|open_url', { url });
      return true;
    } catch { /* an older shell without the command: try the webview */ }
  }
  return window.open(url, '_blank', 'noopener,noreferrer') !== null;
}

/** For an anchor's onClick: in the mobile app, open the link through {@link openExternal}. */
export function externalLinkClick(event: MouseEvent<HTMLAnchorElement>): void {
  if (!isTauriMobile()) return;
  event.preventDefault();
  void openExternal(event.currentTarget.href);
}
