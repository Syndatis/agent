import { rebaseServerLink } from '@syndatis-agent/api-client';

/**
 * The server this client talks to, for code that renders synchronously.
 * `api.ts` records it once resolved; until then, this page's own origin.
 */
let known: string | null = null;

export function rememberServerUrl(url: string): void {
  known = url;
}

export function knownServerUrl(): string {
  return known ?? `${window.location.protocol}//${window.location.host}`;
}

/**
 * A deliverable or artifact link on the server this client talks to. The
 * server writes such links on its own idea of its address (127.0.0.1 unless
 * `SYNDATIS_PUBLIC_URL` says otherwise), which a phone or another machine
 * cannot open. Any other URL comes back unchanged.
 */
export function onThisServer(url: string): string {
  return rebaseServerLink(url, knownServerUrl());
}
