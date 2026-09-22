/**
 * @vitest-environment jsdom
 *
 * Which shell a load gets. The Tauri Android build must always get the
 * phone shell; a desktop browser must not, unless asked; and the ask must
 * win over detection, since that is how the phone shell is exercised on a
 * desktop browser.
 */
import { afterEach, describe, expect, it } from 'vitest';

import { isTauriMobile, looksLikeAPhone, rememberSurface, resolveSurface } from '../../src/lib/surface';

function setMedia(matches: Record<string, boolean>) {
  window.matchMedia = ((query: string) => ({
    matches: matches[query] ?? false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia;
}

function setUserAgent(ua: string) {
  Object.defineProperty(navigator, 'userAgent', { value: ua, configurable: true });
}

afterEach(() => {
  delete (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  rememberSurface(undefined);
  window.history.replaceState(null, '', '/');
  setMedia({});
});

describe('resolveSurface', () => {
  it('is desktop for a mouse-driven wide browser', () => {
    setMedia({ '(pointer: coarse)': false, '(max-width: 900px)': false });
    setUserAgent('Mozilla/5.0 (X11; Linux x86_64)');
    expect(resolveSurface()).toBe('desktop');
  });

  it('is mobile for a touch-first narrow browser', () => {
    setMedia({ '(pointer: coarse)': true, '(max-width: 900px)': true });
    expect(looksLikeAPhone()).toBe(true);
    expect(resolveSurface()).toBe('mobile');
  });

  it('is mobile inside the Tauri shell on Android, whatever the viewport says', () => {
    setMedia({ '(pointer: coarse)': false, '(max-width: 900px)': false });
    (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    setUserAgent('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36');
    expect(isTauriMobile()).toBe(true);
    expect(resolveSurface()).toBe('mobile');
  });

  it('is desktop inside the Tauri shell on a desktop OS', () => {
    (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {};
    setUserAgent('Mozilla/5.0 (X11; Linux x86_64)');
    expect(isTauriMobile()).toBe(false);
    expect(resolveSurface()).toBe('desktop');
  });

  it('lets a remembered choice override detection, and forgets it again', () => {
    setMedia({ '(pointer: coarse)': false, '(max-width: 900px)': false });
    rememberSurface('mobile');
    expect(resolveSurface()).toBe('mobile');
    rememberSurface(undefined);
    expect(resolveSurface()).toBe('desktop');
  });

  it('lets the query string override even a remembered choice', () => {
    rememberSurface('mobile');
    window.history.replaceState(null, '', '/?surface=desktop');
    expect(resolveSurface()).toBe('desktop');
  });
});
