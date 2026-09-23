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
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

export type McpTransportKind = 'stdio' | 'http' | 'sse';

/** Every spelling of a transport a config may carry, mapped to its kind. */
const TRANSPORT_ALIASES: Record<string, McpTransportKind> = {
  stdio: 'stdio',
  http: 'http',
  'streamable-http': 'http',
  streamableHttp: 'http',
  sse: 'sse',
};

/** The transport a config asks for; `undefined` means stdio. `null` for a name nobody uses. */
export function transportKindOf(type: unknown): McpTransportKind | null {
  if (type === undefined || type === null || type === '') return 'stdio';
  return typeof type === 'string' ? (TRANSPORT_ALIASES[type] ?? null) : null;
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
    const found = env[name];
    if (found !== undefined && found !== '') return found;
    if (fallback !== undefined) return fallback;
    throw new Error(`environment variable ${name} is not set`);
  });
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
    throw describeRemoteError({ ...spec, kind: 'sse' }, err, 'no Streamable HTTP endpoint, and the SSE fallback failed');
  }
}

/** A connection failure as one sentence: which server, which protocol, what the server said. */
export function describeRemoteError(spec: RemoteServerSpec, err: unknown, context?: string): Error {
  const code = (err as { code?: unknown })?.code;
  const status = typeof code === 'number' ? ` (HTTP ${code})` : '';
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
        spec.kind === 'sse' && (code === 400 || code === 404 || code === 405 || code === 410)
        ? ' — the server may only speak Streamable HTTP; try "type": "http"'
        : '';
  const out = new Error(
    `MCP server '${spec.name}' at ${spec.url} over ${spec.kind === 'http' ? 'Streamable HTTP' : 'SSE'}${status}: ` +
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
