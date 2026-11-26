import { ApiError } from './http.js';

export interface SseFrame {
  id?: string;
  data?: string;
}

/** Parse one complete SSE frame, preserving multiline data and the replay id. */
export function parseSseFrame(frame: string): SseFrame {
  const data: string[] = [];
  let id: string | undefined;
  for (const rawLine of frame.split(/\r?\n/)) {
    if (!rawLine || rawLine.startsWith(':')) continue;
    const colon = rawLine.indexOf(':');
    const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
    let value = colon === -1 ? '' : rawLine.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'data') data.push(value);
    else if (field === 'id') id = value;
  }
  return { id, data: data.length > 0 ? data.join('\n') : undefined };
}

export function findSseFrameBoundary(buffer: string): number {
  const lf = buffer.indexOf('\n\n');
  const crlf = buffer.indexOf('\r\n\r\n');
  if (lf === -1) return crlf;
  if (crlf === -1) return lf;
  return Math.min(lf, crlf);
}

/** Stateful decoder for arbitrary network chunks; incomplete tails stay buffered. */
export class SseFrameDecoder {
  private buffer = '';

  push(chunk: string): SseFrame[] {
    this.buffer += chunk;
    const frames: SseFrame[] = [];
    let boundary = findSseFrameBoundary(this.buffer);
    while (boundary !== -1) {
      const frame = this.buffer.slice(0, boundary);
      this.buffer = this.buffer.slice(boundary).replace(/^(\r?\n){2}/, '');
      frames.push(parseSseFrame(frame));
      boundary = findSseFrameBoundary(this.buffer);
    }
    return frames;
  }

  reset(): void {
    this.buffer = '';
  }
}

/** Statuses after which reconnecting cannot help: the stream's resource is gone or refused for good. */
export const TERMINAL_SSE_STATUSES: ReadonlySet<number> = new Set([400, 403, 404, 410]);

export interface ReconnectBackoff {
  /** First delay; each failure in a row doubles it. */
  baseMs: number;
  /** Ceiling. */
  maxMs: number;
}

export const DEFAULT_SSE_BACKOFF: ReconnectBackoff = { baseMs: 500, maxMs: 15_000 };

/**
 * The delay before reconnect attempt `attempt` (1 for the first retry):
 * doubling from `baseMs` up to `maxMs`, scaled by a random 50–100 % so many
 * clients that lost one server do not all come back at the same instant.
 */
export function reconnectDelay(attempt: number, backoff: ReconnectBackoff = DEFAULT_SSE_BACKOFF, random: () => number = Math.random): number {
  const exponent = Math.max(0, attempt - 1);
  const delay = Math.min(backoff.baseMs * 2 ** exponent, backoff.maxMs);
  return delay * (0.5 + random() * 0.5);
}

export interface SseStreamOptions {
  /** The fetch to use; it must deliver a streaming `body`. Defaults to the global one. */
  fetchImpl?: typeof fetch;
  /** Read on every connect, so a refreshed credential is picked up. */
  headers?: () => Record<string, string>;
  /** Extra request settings (e.g. `credentials`). */
  init?: Omit<RequestInit, 'headers' | 'signal' | 'method'>;
  backoff?: ReconnectBackoff;
  /** Each time a connection is established, the first one included. */
  onOpen?(): void;
  /**
   * A connection failed or ended with an error; the loop retries unless it
   * was terminal. A refused status arrives as an {@link ApiError} carrying it.
   */
  onError?(err: unknown): void;
  /**
   * The server answered 401. Return true once the credential `headers` hands
   * out was refreshed: the loop then retries. Without this handler, or when
   * it returns false, the stream stops as on a terminal status.
   */
  onUnauthorized?(): Promise<boolean> | boolean;
  /** The stream stopped for good on this status (see {@link TERMINAL_SSE_STATUSES}, and 401 above). */
  onTerminal?(status: number): void;
  /** Which statuses stop the loop. Defaults to {@link TERMINAL_SSE_STATUSES}. */
  isTerminal?(status: number): boolean;
  /** For tests: the delay source. */
  sleep?(ms: number): Promise<void>;
}

export interface SseStream {
  /** Stop for good. */
  close(): void;
}

/**
 * Keep a server-sent-events stream open over a streaming `fetch`: reconnect
 * after any end or error with a growing delay (reset by a successful open),
 * resume from the last id seen (`Last-Event-ID`), and stop on a status that
 * no retry can fix. Returns at once; the read loop runs until `close()`.
 */
export function openSseStream(
  url: string | (() => string),
  options: SseStreamOptions,
  onFrame: (frame: SseFrame) => void,
): SseStream {
  const backoff = options.backoff ?? DEFAULT_SSE_BACKOFF;
  const isTerminal = options.isTerminal ?? ((status: number) => TERMINAL_SSE_STATUSES.has(status));
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let closed = false;
  let controller: AbortController | undefined;
  let lastEventId: string | undefined;
  let attempt = 0;

  const stop = (status: number) => {
    if (closed) return;
    closed = true;
    options.onTerminal?.(status);
  };

  const connectOnce = async (): Promise<void> => {
    controller = new AbortController();
    const headers: Record<string, string> = {
      ...(options.headers?.() ?? {}),
      accept: 'text/event-stream',
      'cache-control': 'no-store',
    };
    if (lastEventId) headers['last-event-id'] = lastEventId;
    const fetchImpl = options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => globalThis.fetch(input, init));
    const res = await fetchImpl(typeof url === 'function' ? url() : url, {
      ...options.init,
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    if (!res.ok) throw new ApiError(`stream answered ${res.status}`, res.status);
    if (!res.body) throw new Error('stream response carried no body');
    attempt = 0;
    options.onOpen?.();
    const reader = res.body.getReader();
    const text = new TextDecoder();
    const frames = new SseFrameDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done || closed) break;
      for (const frame of frames.push(text.decode(value, { stream: true }))) {
        if (frame.id !== undefined && !frame.id.includes('\0')) lastEventId = frame.id;
        if (frame.data !== undefined) onFrame(frame);
      }
    }
  };

  const run = async (): Promise<void> => {
    while (!closed) {
      try {
        await connectOnce();
      } catch (err) {
        if (closed) return;
        if (err instanceof ApiError) {
          if (err.status === 401) {
            const refreshed = options.onUnauthorized ? await options.onUnauthorized() : false;
            if (!refreshed) return stop(401);
          } else if (isTerminal(err.status)) {
            return stop(err.status);
          }
        }
        options.onError?.(err);
      }
      if (closed) return;
      attempt += 1;
      await sleep(reconnectDelay(attempt, backoff));
    }
  };

  void run();
  return {
    close(): void {
      closed = true;
      controller?.abort();
    },
  };
}
