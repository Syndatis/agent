/**
 * Which shell to render: the desktop layout (sidebar, resizable panes, an
 * inspector) or the mobile one (one screen at a time, tabs, a thumb-sized
 * composer with a microphone).
 *
 * The Android and iOS builds of the Tauri app always get the mobile shell.
 * A browser gets it when it looks like a phone — a coarse pointer on a
 * narrow viewport — so the same bundle served by the server works on a
 * phone's browser too. Either can be overridden for a session with
 * `?surface=mobile|desktop` or the remembered `syndatis.surface` setting,
 * which is how the mobile shell is exercised on a desktop browser.
 */

export type Surface = 'desktop' | 'mobile';

const STORAGE_KEY = 'syndatis.surface';

function stored(): Surface | undefined {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw === 'mobile' || raw === 'desktop' ? raw : undefined;
  } catch {
    return undefined;
  }
}

function fromQuery(): Surface | undefined {
  try {
    const raw = new URLSearchParams(window.location.search).get('surface');
    return raw === 'mobile' || raw === 'desktop' ? raw : undefined;
  } catch {
    return undefined;
  }
}

/** The Tauri shell running on a phone or tablet OS. */
export function isTauriMobile(): boolean {
  if (typeof window === 'undefined') return false;
  const tauri = (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== undefined;
  if (!tauri) return false;
  const ua = navigator.userAgent || '';
  return /android/i.test(ua) || /iphone|ipad|ipod/i.test(ua);
}

/** A browser on a phone-sized, touch-first screen. */
export function looksLikeAPhone(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  const coarse = window.matchMedia('(pointer: coarse)').matches;
  const narrow = window.matchMedia('(max-width: 900px)').matches;
  return coarse && narrow;
}

export function resolveSurface(): Surface {
  return fromQuery() ?? stored() ?? (isTauriMobile() || looksLikeAPhone() ? 'mobile' : 'desktop');
}

/** Remember a choice, or forget it with `undefined` to go back to detection. */
export function rememberSurface(surface: Surface | undefined): void {
  try {
    if (surface) localStorage.setItem(STORAGE_KEY, surface);
    else localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage may be unavailable (private mode); detection still works.
  }
}
