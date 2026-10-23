/**
 * The remote half of MCP: servers reached over HTTP rather than spawned.
 *
 * Two wire protocols exist. **Streamable HTTP** (`type: "http"`) is the
 * current one: JSON-RPC over POST to one endpoint, server messages on an
 * optional SSE stream, a session id in a header. **HTTP+SSE**
 * (`type: "sse"`) is the 2024 protocol many servers still speak: a
 * long-lived GET event stream that names a separate POST endpoint. The
 * config names match what other MCP clients use, so an entry can be
 * copied between them.
 *
 * A server configured as `http` that turns out to speak only the older
 * protocol answers the initialize POST with 404 or 405; the spec's
 * backwards-compatibility rule is to retry as SSE, and that is what
 * {@link connectRemote} does. Any other failure (401, a refused
 * connection) is reported as it is: falling back would only bury it.
 */
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport, SseError } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { McpError } from '@modelcontextprotocol/sdk/types.js';

export type McpTransportKind = 'stdio' | 'http' | 'sse';

/**
 * The largest message a spawned (stdio) MCP server may send us. From 1.32
 * the SDK caps it at 10 MiB and, past it, closes the transport: stdin ends,
 * then SIGTERM. A tool may return a screenshot or a whole file. Still
 * bounded, so a server that never writes a newline fails rather than
 * filling memory.
 */
export const MCP_STDIO_MAX_MESSAGE_BYTES = 256 * 1024 * 1024;

/**
 * Every spelling of a transport a config may carry, mapped to its kind.
 * Each one must also be in the `type` unions and the editors' `transportOf`,
 * or a stored entry that connects remotely is shown as a stdio server.
 */
const TRANSPORT_ALIASES: Record<string, McpTransportKind> = {
  stdio: 'stdio',
  http: 'http',
  'streamable-http': 'http',
  sse: 'sse',
};

/** The transport a config asks for; `undefined` means stdio. `null` for a name nobody uses. */
export function transportKindOf(type: unknown): McpTransportKind | null {
  if (type === undefined || type === null || type === '') return 'stdio';
  // Own keys only: a plain object answers `constructor` or `toString` too.
  return typeof type === 'string' && Object.hasOwn(TRANSPORT_ALIASES, type) ? TRANSPORT_ALIASES[type] : null;
}

export const TRANSPORT_NAMES = Object.keys(TRANSPORT_ALIASES);

/**
 * Expand `${VAR}` and `${VAR:-default}` from `env`, so a token can live in
 * the environment instead of in mcp.json. A variable that is unset and has
 * no default is an error naming it: sending `Authorization: Bearer ` with
 * the token silently missing would only surface as an opaque 401.
 */
export function expandPlaceholders(value: string, env: NodeJS.ProcessEnv = process.env): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g, (_match, name: string, fallback?: string) => {
    // A default ends at the first `}`, so `${A:-${B}}` would expand to the
    // text `${B` plus a stray brace. Say so rather than send that.
    if (fallback?.includes('${')) throw new Error(`the default for ${name} cannot contain another \${...}`);
    // Own keys only: `process.env` inherits `constructor`, `toString`, ...
    const found = Object.hasOwn(env, name) ? env[name] : undefined;
    if (found !== undefined && found !== '') return found;
    if (fallback !== undefined) return fallback;
    throw new Error(`environment variable ${name} is not set`);
  });
}

/**
 * A URL fit for a log line or an error message: userinfo and query values
 * masked, since either may be a literal credential. `${VAR}` placeholders
 * are left as written — they name a secret without holding it.
 */
export function redactUrl(url: string): string {
  return url.replace(/\/\/[^/?#@]*@/, '//***@').replace(/([?&][^=&#]*=)[^&#]*/g, '$1***');
}

/**
 * The HTTP status a failed request carried, if it was an HTTP failure at all.
 * The SDK's JSON-RPC errors carry a `code` too (-32001 for a timeout), which
 * is not a status. Its SSE transport reports a failed POST as a plain Error
 * whose only record of the status is the message.
 */
export function httpStatusOf(err: unknown): number | undefined {
  if (err instanceof StreamableHTTPError || err instanceof SseError) {
    const code = err.code;
    return typeof code === 'number' && code >= 100 && code < 600 ? code : undefined;
  }
  if (err instanceof Error && !(err instanceof McpError)) {
    const match = /^Error POSTing to endpoint \(HTTP (\d{3})\)/.exec(err.message);
    if (match) return Number(match[1]);
  }
  return undefined;
}

/**
 * Whether a failed call never reached a live session, so sending it again on
 * a new one cannot repeat a side effect: the server no longer knows the
 * session id (404 on either protocol's POST), or the client has no transport
 * left ("Not connected", which the SDK raises before sending anything).
 *
 * Only the transport's own errors count. An `McpError` is the server's
 * answer — the server received the call, which may have run — even when the
 * server's message says "Not connected" or its code is 404. "Connection
 * closed" is not here either: a request pending when the transport closed may
 * or may not have run.
 */
export function isSessionGone(err: unknown): boolean {
  if (err instanceof McpError || !(err instanceof Error)) return false;
  if (err.message === 'Not connected') return true;
  return httpStatusOf(err) === 404;
}

export interface RemoteServerSpec {
  name: string;
  kind: 'http' | 'sse';
  url: string;
  headers?: Record<string, string>;
}

/** The URL and headers with placeholders expanded, ready for a transport. */
export function resolveRemote(
  spec: RemoteServerSpec,
  env: NodeJS.ProcessEnv = process.env,
): { url: URL; headers: Record<string, string> } {
  let url: URL;
  try {
    url = new URL(expandPlaceholders(spec.url, env));
  } catch (err) {
    throw new Error(`MCP server '${spec.name}': invalid url: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`MCP server '${spec.name}': url must be http or https, not ${url.protocol}`);
  }
  const headers: Record<string, string> = {};
  for (const [key, raw] of Object.entries(spec.headers ?? {})) {
    try {
      headers[key] = expandPlaceholders(raw, env);
    } catch (err) {
      throw new Error(`MCP server '${spec.name}': header ${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { url, headers };
}

export function createRemoteTransport(kind: 'http' | 'sse', url: URL, headers: Record<string, string>): Transport {
  const requestInit: RequestInit = { headers };
  return kind === 'http'
    ? new StreamableHTTPClientTransport(url, { requestInit })
    : new SSEClientTransport(url, { requestInit });
}

/** Whether a failed Streamable HTTP initialize means "this server only speaks SSE". */
export function isLegacySseAnswer(err: unknown): boolean {
  if (!(err instanceof StreamableHTTPError)) return false;
  return err.code === 404 || err.code === 405;
}

/**
 * Connect `makeClient()` to a remote server. For `http`, a 404/405 on the
 * initialize POST retries as SSE on a fresh client (the SDK's own guidance:
 * a client that failed to connect is not reused). Returns the client that
 * connected and the protocol it speaks.
 */
export async function connectRemote(
  spec: RemoteServerSpec,
  makeClient: () => Client,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ client: Client; kind: 'http' | 'sse'; transport: Transport }> {
  const { url, headers } = resolveRemote(spec, env);
  const first = makeClient();
  const transport = createRemoteTransport(spec.kind, url, headers);
  try {
    await first.connect(transport);
    return { client: first, kind: spec.kind, transport };
  } catch (err) {
    await first.close().catch(() => undefined);
    if (spec.kind !== 'http' || !isLegacySseAnswer(err)) throw describeRemoteError(spec, err);
  }
  const fallback = makeClient();
  const sse = createRemoteTransport('sse', url, headers);
  try {
    await fallback.connect(sse);
    return { client: fallback, kind: 'sse', transport: sse };
  } catch (err) {
    await fallback.close().catch(() => undefined);
    throw describeRemoteError({ ...spec, kind: 'sse' }, err, 'no Streamable HTTP endpoint, and the SSE fallback failed', {
      triedHttp: true,
    });
  }
}

/** A connection failure as one sentence: which server, which protocol, what the server said. */
export function describeRemoteError(
  spec: RemoteServerSpec,
  err: unknown,
  context?: string,
  options: { triedHttp?: boolean } = {},
): Error {
  const code = httpStatusOf(err);
  const status = code !== undefined ? ` (HTTP ${code})` : '';
  // Node's fetch reports every network failure as "fetch failed" and keeps
  // the reason (DNS, refused, TLS) in `cause`.
  const cause = (err as { cause?: unknown })?.cause;
  const base = err instanceof Error ? err.message : String(err);
  // A refused connection to a dual-stack address is an AggregateError with
  // no message of its own, only a `code`.
  const reason =
    cause instanceof Error ? cause.message || String((cause as { code?: unknown }).code ?? '') : '';
  const message = reason && !base.includes(reason) ? `${base}: ${reason}` : base;
  const hint =
    code === 401 || code === 403
      ? ' — check the credentials in its headers'
      : // A Streamable HTTP server answers a bare GET with 400 or 405; one that
        // dropped the old protocol may say 404 or 410 Gone.
        // Not after the SSE fallback: Streamable HTTP was just tried.
        spec.kind === 'sse' && !options.triedHttp && (code === 400 || code === 404 || code === 405 || code === 410)
        ? ' — the server may only speak Streamable HTTP; try "type": "http"'
        : '';
  const out = new Error(
    `MCP server '${spec.name}' at ${redactUrl(spec.url)} over ${spec.kind === 'http' ? 'Streamable HTTP' : 'SSE'}${status}: ` +
      `${context ? `${context}: ` : ''}${message}${hint}`,
  );
  (out as { cause?: unknown }).cause = err;
  return out;
}

/**
 * End a Streamable HTTP session politely (a DELETE with the session id), so
 * the server can free it instead of waiting out a timeout. Best effort and
 * bounded: a server that ignores it must not hold up shutdown.
 */
export async function terminateRemoteSession(transport: unknown, timeoutMs = 2000): Promise<void> {
  if (!(transport instanceof StreamableHTTPClientTransport) || !transport.sessionId) return;
  await Promise.race([
    transport.terminateSession().catch(() => undefined),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref?.()),
  ]);
}
