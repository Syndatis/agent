/**
 * Which `fetch` the app's requests go through.
 *
 * On a phone the requests leave through Rust (Tauri's HTTP plugin, a
 * `reqwest` client) rather than the webview. A webview applies its own
 * network rules to a LAN address — private-network access checks, a
 * vendor's policies — and none of them can be lifted from the app's
 * configuration; seen on a Motorola where the same address loaded fine in
 * the phone's browser and failed inside the app as "Failed to fetch". Rust
 * has no such rules. The plugin's fetch streams response bodies, which the
 * session stream needs (`sse-fetch.ts`).
 *
 * Everywhere else the browser's fetch stays: the desktop shell talks to a
 * sidecar on 127.0.0.1, and the webapp is same-origin.
 */
import { isTauriMobile } from './surface';

type Fetch = typeof fetch;

let resolved: Promise<Fetch> | undefined;

/** Allows a test to substitute the plugin without loading it. */
export function setNativeFetchForTests(impl: Fetch | undefined): void {
  resolved = impl ? Promise.resolve(impl) : undefined;
}

export function resolveFetch(): Promise<Fetch> {
  resolved ??= (async () => {
    if (!isTauriMobile()) return (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init);
    try {
      const plugin = await import('@tauri-apps/plugin-http');
      return (input: RequestInfo | URL, init?: RequestInit) => plugin.fetch(input, init);
    } catch (err) {
      console.warn('[api] HTTP plugin unavailable, using the webview fetch:', err);
      return (input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init);
    }
  })();
  return resolved;
}

/** Whether requests go through Rust rather than the webview. */
export function usesNativeFetch(): boolean {
  return isTauriMobile();
}
