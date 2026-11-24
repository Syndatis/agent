/**
 * Links to deliverables and artifacts.
 *
 * Such a link carries its own credential (a token in the path), and the
 * server writes it on the address it knows itself by: `SYNDATIS_PUBLIC_URL`,
 * else `http://127.0.0.1:<port>`. An agent puts that link into its reply, so
 * a client that reaches the server another way (a phone on the LAN, a
 * browser on another machine, a remote editor) is handed an address it
 * cannot open. The client knows which address works for it, so it moves the
 * link there. That also fixes links already stored in old chats.
 */

/** `/api/deliverables/<session>/<token>/…` and `/api/artifacts/<id>/<token>/…`; the token is 32 base64url characters. */
const SERVER_LINK_PATH = /^\/api\/(?:deliverables|artifacts)\/[^/?#]+\/[A-Za-z0-9_-]{32}(?:\/|$)/;

/** Resolves origin-relative links; never contacted. */
const PLACEHOLDER_BASE = 'http://placeholder.invalid';

/**
 * The path, query and fragment of a deliverable or artifact link, on any
 * origin or none; null for any other URL (the authenticated listing routes
 * included, since they carry no token).
 */
export function serverLinkPath(url: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url, PLACEHOLDER_BASE);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (!SERVER_LINK_PATH.test(parsed.pathname)) return null;
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
}

/** `url` moved onto `serverBase` when it is a deliverable or artifact link; any other URL comes back unchanged. */
export function rebaseServerLink(url: string, serverBase: string): string {
  const path = serverLinkPath(url);
  return path === null ? url : `${serverBase.replace(/\/+$/, '')}${path}`;
}

/** Absolute http(s) URLs in running text; stops at whitespace, quotes, brackets and markup. */
const URL_IN_TEXT = /https?:\/\/[^\s<>()[\]{}"'`]+/g;

/** Every deliverable and artifact link in `text` moved onto `serverBase`, for a client that prints text. */
export function rebaseServerLinksInText(text: string, serverBase: string): string {
  if (!text.includes('/api/')) return text;
  return text.replace(URL_IN_TEXT, (url) => rebaseServerLink(url, serverBase));
}
