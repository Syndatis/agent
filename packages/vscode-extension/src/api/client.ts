/**
 * The extension's client for @syndatis-agent/server: api-client's
 * `SyndatisClient` (every route) over a transport for the extension host. In
 * an editor the base URL is just a setting, and the API key lives in
 * SecretStorage.
 *
 * Auth. The server's `requireAuth` accepts a raw `x-api-key` header ONLY when
 * it equals the process's `SIDECAR_AUTH_TOKEN`. Every other credential — the
 * keys in `~/.synagent/api_keys.sqlite` — is exchanged at `POST /api/sessions`
 * for an express-session cookie, and it is that cookie which authorises later
 * requests.
 *
 * Node's fetch has no cookie jar, so we keep the one the login hands back and
 * replay it ourselves. Without this a DB-backed key logs in successfully and
 * then 401s on every subsequent call.
 *
 * The session store is in-memory server-side, so a server restart invalidates
 * the cookie; a 401 therefore triggers one silent re-login and retry rather
 * than being reported as a bad key.
 */
import {
  ApiError,
  LOGIN_PATH,
  SyndatisClient as SharedSyndatisClient,
  decodeResponse,
  openSseStream,
  type LoginResponse,
  type RequestOptions,
  type SessionEvent,
  type SseStream,
  type TodoInvalidation,
} from '@syndatis-agent/api-client';

export { connectionSwitchBody } from '@syndatis-agent/api-client';
export type { FollowupParams, FollowupSummary, ReflectionSummary } from '@syndatis-agent/api-client';

export interface ClientConfig {
  baseUrl: string;
  apiKey: string;
  /**
   * Called when a request can't reach the server at all (connection refused /
   * network error), as opposed to a rejected credential. Lets the owning
   * ServerLink flip out of `connected` and start its reconnect backoff, so a
   * server restart heals on its own instead of leaving views empty until a
   * manual window reload.
   */
  onConnectionLost?: () => void;
}

/** The extension host's transport: the key, the login cookie Node's fetch does not keep, and one re-login on a 401. */
class HostTransport {
  readonly baseUrl: string;
  readonly apiKey: string;
  private readonly onConnectionLost?: () => void;
  /** Resolves once the POST /api/sessions handshake has been attempted. */
  private loginAttempt: Promise<void> | undefined;
  /** `connect.sid=s:<sid>.<sig>`, as handed back by the login call. */
  private sessionCookie: string | undefined;

  constructor(config: ClientConfig) {
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
    this.onConnectionLost = config.onConnectionLost;
  }

  /**
   * Auth headers for any request. The api key covers the sidecar-token path;
   * the cookie covers DB-backed keys. Sending both is harmless and means one
   * code path serves either kind of credential.
   */
  headers(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = { 'x-api-key': this.apiKey, ...extra };
    if (this.sessionCookie) headers['cookie'] = this.sessionCookie;
    return headers;
  }

  async send(path: string, init: RequestInit = {}, opts: RequestOptions = {}): Promise<Response> {
    const headers: Record<string, string> = this.headers();
    if (init.body != null) headers['content-type'] = 'application/json';
    if (opts.providerApiKey) headers['x-provider-api-key'] = opts.providerApiKey;

    const send = async (): Promise<Response> => {
      try {
        return await fetch(`${this.baseUrl}${path}`, { ...init, headers: this.headers(headers) });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.onConnectionLost?.();
        throw new ApiError(`Failed to reach Syndatis server at ${this.baseUrl}: ${detail}`, 0, detail);
      }
    };
    let res = await send();

    // A restarted server drops its in-memory session store, so a previously
    // good cookie starts coming back 401. Re-handshake once before believing
    // the credential is actually bad. The login call itself is excluded to
    // avoid recursing.
    if (res.status === 401 && path !== LOGIN_PATH) {
      this.forget();
      try {
        await this.login();
      } catch {
        return res;
      }
      res = await send();
    }
    return res;
  }

  /**
   * Exchange the api key for a session. Idempotent and memoised.
   *
   * The response carries the signed cookie explicitly (`sessionCookie`) for
   * exactly this case — clients that can't read `Set-Cookie`. We stash it and
   * replay it on every later request; a SIDECAR_AUTH_TOKEN would have been
   * accepted on the header alone, but a DB-backed key would not.
   */
  login(): Promise<void> {
    if (!this.loginAttempt) {
      this.loginAttempt = this.send(LOGIN_PATH, { method: 'POST' })
        .then((res) => decodeResponse<LoginResponse>(res))
        .then(
          (body) => {
            const cookie = body?.sessionCookie;
            if (typeof cookie === 'string' && cookie.length > 0) this.sessionCookie = cookie;
          },
          (err: unknown) => {
            // Reset so a later call can retry against a restarted server.
            this.loginAttempt = undefined;
            throw err;
          },
        );
    }
    return this.loginAttempt;
  }

  /**
   * Drop the session credential and log in again, for a stream the server
   * answered 401. False only when the key itself was refused: anything else
   * (a server still restarting) is left to the stream's next attempt.
   */
  async relogin(): Promise<boolean> {
    this.forget();
    try {
      await this.login();
      return true;
    } catch (err) {
      return !(err instanceof ApiError && err.status === 401);
    }
  }

  private forget(): void {
    this.loginAttempt = undefined;
    this.sessionCookie = undefined;
  }
}

export class SyndatisClient extends SharedSyndatisClient {
  private readonly host: HostTransport;

  constructor(config: ClientConfig) {
    const host = new HostTransport(config);
    super((path, init, options) => host.send(path, init, options));
    this.host = host;
  }

  get server(): string {
    return this.host.baseUrl;
  }

  /** Whether `other` talks to the same server with the same key, so a stream opened on one serves for both. */
  sameServerAs(other: SyndatisClient): boolean {
    return this.server === other.server && this.host.apiKey === other.host.apiKey;
  }

  /** Auth headers for a request made outside this client. */
  headers(extra: Record<string, string> = {}): Record<string, string> {
    return this.host.headers(extra);
  }

  /** Exchange the api key for a session. Idempotent and memoised. */
  login(): Promise<void> {
    return this.host.login();
  }

  /** Cheap liveness + auth probe used by the status bar and first-run flow. */
  async ping(): Promise<void> {
    await this.login();
    await this.getConnections();
  }

  /**
   * A link the server answers without credentials (a deliverable's or an
   * artifact's `href`), made absolute on this client's server.
   */
  linkUrl(href: string): string {
    return `${this.server}${href}`;
  }

  /**
   * Invalidations for several lists on one connection. Each connection opens
   * with every list's current revision and replays nothing, so `onOpen` (each
   * connection, the first included) is when to load a fresh snapshot.
   */
  subscribeTodoLists(
    lists: string[],
    onChange: (change: TodoInvalidation) => void,
    handlers: { onOpen?: () => void; onError?: (err: unknown) => void } = {},
  ): SseStream {
    const params = new URLSearchParams();
    for (const list of lists) params.append('list', list);
    return this.stream(`/api/todos/stream?${params.toString()}`, (data) => {
      const change = JSON.parse(data) as Partial<TodoInvalidation>;
      if (typeof change.list === 'string' && typeof change.rev === 'number') {
        onChange({ list: change.list, rev: change.rev });
      }
    }, handlers);
  }

  /**
   * Subscribe to a session's event stream. Reconnects on its own; the
   * caller only has to `close()` when the panel goes away.
   *
   * `outline` asks for the outline replay: every finished subagent run comes
   * as its start and its end (the end marked `collapsed`), and long results
   * come cut. The run's steps and a cut result are read on demand
   * (`getRunEvents`, `getSessionEvent`).
   *
   * `onGone` is called, and the stream stops, when the server answers that
   * the session no longer exists (404 or 410). Any other refusal that stops
   * the stream (400, 403, a key refused after a fresh login) goes to
   * `onError`.
   */
  subscribeSession(
    id: string,
    onEvent: (event: SessionEvent) => void,
    onError?: (err: unknown) => void,
    options: { outline?: boolean; onGone?: (status: number) => void } = {},
  ): SseStream {
    const path = `/api/agent-sessions/${encodeURIComponent(id)}/stream${options.outline ? '?outline=1' : ''}`;
    return this.stream(path, (data, frameId) => {
      const event = JSON.parse(data) as SessionEvent;
      // Carry the SSE sequence id onto the event so the reducer can dedupe
      // replays. The server always frames one, but stay defensive.
      if (event.seq === undefined && frameId !== undefined && /^\d+$/.test(frameId)) {
        event.seq = Number(frameId);
      }
      onEvent(event);
    }, { onError, onGone: options.onGone });
  }

  /** A stream on this client's server and credentials, through api-client's `openSseStream`. */
  private stream(
    path: string,
    onData: (data: string, id: string | undefined) => void,
    handlers: { onOpen?: () => void; onError?: (err: unknown) => void; onGone?: (status: number) => void },
  ): SseStream {
    return openSseStream(
      `${this.server}${path}`,
      {
        // Read on every connect, so a cookie from a fresh login is picked up.
        headers: () => this.headers(),
        onOpen: handlers.onOpen,
        onError: handlers.onError,
        onUnauthorized: () => this.host.relogin(),
        onTerminal: (status) => {
          if ((status === 404 || status === 410) && handlers.onGone) handlers.onGone(status);
          else handlers.onError?.(new ApiError(`the stream was refused (HTTP ${status}) and stopped`, status));
        },
      },
      (frame) => {
        try {
          if (frame.data !== undefined) onData(frame.data, frame.id);
        } catch {
          // A malformed frame is not worth tearing the stream down for.
        }
      },
    );
  }
}
