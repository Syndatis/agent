/**
 * Server-sent events over a streaming `fetch`, for a runtime whose
 * `EventSource` cannot be used: the phone app makes its requests from Rust
 * (see `native-fetch.ts`), and Rust has no EventSource. A streaming fetch
 * carries the API key as a header, so no stream ticket is needed either.
 *
 * The parser follows the SSE wire format: `id:`, `event:`, `data:` lines,
 * a blank line dispatches, `:` lines are comments (the server's keep-alive).
 */

export interface SseMessage {
  id: string;
  event: string;
  data: string;
}

/** Incremental SSE parser: feed it chunks, get dispatched messages. */
export class SseParser {
  private buffer = '';
  private id = '';
  private event = '';
  private data: string[] = [];
  /** The last id seen, for `Last-Event-ID` on reconnect. */
  lastEventId = '';

  feed(chunk: string): SseMessage[] {
    this.buffer += chunk;
    const out: SseMessage[] = [];
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) !== -1) {
      let line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (line === '') {
        const msg = this.dispatch();
        if (msg) out.push(msg);
        continue;
      }
      if (line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      switch (field) {
        case 'id':
          if (!value.includes('\0')) this.id = value;
          break;
        case 'event':
          this.event = value;
          break;
        case 'data':
          this.data.push(value);
          break;
        default:
          break; // `retry` and unknown fields are ignored
      }
    }
    return out;
  }

  private dispatch(): SseMessage | undefined {
    if (this.id) this.lastEventId = this.id;
    const hadData = this.data.length > 0;
    const msg: SseMessage = { id: this.id, event: this.event || 'message', data: this.data.join('\n') };
    this.id = '';
    this.event = '';
    this.data = [];
    return hadData ? msg : undefined;
  }
}

export interface SubscribeOptions {
  /** The fetch to use; must deliver a streaming `body`. */
  fetchImpl: typeof fetch;
  headers?: Record<string, string>;
  /** Delay before reconnecting after the stream ends or fails. */
  retryMs?: number;
  /** Called each time a connection is established, the first one included. */
  onOpen?: () => void;
}

/**
 * Keep a stream open: reconnect after any end or error, resuming from the
 * last id seen. Returns the function that stops it for good.
 */
export function subscribeOverFetch(
  url: string,
  options: SubscribeOptions,
  onMessage: (msg: SseMessage) => void,
  onError?: (err: unknown) => void,
): () => void {
  const retryMs = options.retryMs ?? 1000;
  let stopped = false;
  let controller: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let lastEventId = '';

  const scheduleReconnect = () => {
    if (stopped || timer) return;
    timer = setTimeout(() => {
      timer = null;
      void connect();
    }, retryMs);
  };

  const connect = async (): Promise<void> => {
    if (stopped) return;
    controller = new AbortController();
    const headers: Record<string, string> = {
      accept: 'text/event-stream',
      'cache-control': 'no-store',
      ...(options.headers ?? {}),
    };
    if (lastEventId) headers['last-event-id'] = lastEventId;
    try {
      const res = await options.fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
      if (!res.ok || !res.body) throw new Error(`stream answered ${res.status}`);
      options.onOpen?.();
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      const parser = new SseParser();
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (const msg of parser.feed(decoder.decode(value, { stream: true }))) {
          if (parser.lastEventId) lastEventId = parser.lastEventId;
          onMessage(msg);
        }
      }
    } catch (err) {
      if (stopped) return;
      onError?.(err);
    }
    scheduleReconnect();
  };

  void connect();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    controller?.abort();
  };
}
