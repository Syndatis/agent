/**
 * Server-sent-events reader for the extension host.
 *
 * The browser `EventSource` isn't available in the plugin host, and even
 * where it is it can't set headers — which the Syndatis server needs for
 * `x-api-key`. So we drive the stream off `fetch` and parse the wire format
 * by hand.
 *
 * The server frames every event as `id: <seq>\ndata: <json>\n\n` and honours
 * `Last-Event-ID` by replaying from that sequence number, so a dropped
 * connection resumes exactly where it left off rather than re-delivering
 * (or skipping) the backlog. Token deltas are deliberately never buffered
 * server-side; the `message_assistant` / `agent_message` that follows
 * repairs any partial text lost across a reconnect.
 */

import { SseFrameDecoder } from '@syndatis-agent/api-client';

export interface SseHandlers {
  /** `id` is the event's monotonic sequence (the `id:` line), when present. */
  onEvent(data: string, id?: string): void;
  onError?(err: unknown): void;
  /**
   * Invoked when the stream is rejected as unauthenticated, before the next
   * retry. Gives the caller a chance to refresh whatever credential the
   * header provider hands out — a restarted server drops its session store,
   * which would otherwise leave us retrying a dead cookie forever.
   */
  onUnauthorized?(): Promise<void>;
  /** Each time a connection is established, the first one included. */
  onOpen?(): void;
}

export interface SseSubscription {
  close(): void;
}

const MAX_BACKOFF_MS = 15_000;
const BASE_BACKOFF_MS = 500;

/**
 * Open an auto-reconnecting SSE stream. Returns immediately; the read loop
 * runs detached until `close()` is called.
 */
export function openSseStream(
  url: string,
  /** Re-read on every connect so a refreshed credential is picked up. */
  headers: () => Record<string, string>,
  handlers: SseHandlers,
): SseSubscription {
  let closed = false;
  let controller: AbortController | undefined;
  let lastEventId: string | undefined;
  let attempt = 0;

  const run = async (): Promise<void> => {
    while (!closed) {
      controller = new AbortController();
      try {
        const requestHeaders: Record<string, string> = {
          ...headers(),
          accept: 'text/event-stream',
          'cache-control': 'no-cache',
        };
        if (lastEventId) {
          requestHeaders['last-event-id'] = lastEventId;
        }

        const res = await fetch(url, {
          headers: requestHeaders,
          signal: controller.signal,
        });

        if (res.status === 401 && handlers.onUnauthorized) {
          await handlers.onUnauthorized();
        }
        if (!res.ok) {
          throw new Error(`stream responded ${res.status} ${res.statusText}`);
        }
        if (!res.body) {
          throw new Error('stream response carried no body');
        }

        attempt = 0;
        handlers.onOpen?.();
        // `res.body` is a web ReadableStream in undici; async iteration over
        // it is supported in Node 20+.
        const decoder = new TextDecoder();
        const frameDecoder = new SseFrameDecoder();
        for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
          if (closed) break;
          for (const parsed of frameDecoder.push(decoder.decode(chunk, { stream: true }))) {
            if (parsed.id !== undefined) {
              lastEventId = parsed.id;
            }
            if (parsed.data !== undefined) {
              handlers.onEvent(parsed.data, parsed.id);
            }
          }
        }
      } catch (err) {
        if (closed || isAbort(err)) {
          return;
        }
        handlers.onError?.(err);
      }

      if (closed) return;

      // Reconnect with exponential backoff + jitter.
      attempt += 1;
      const backoff = Math.min(BASE_BACKOFF_MS * 2 ** (attempt - 1), MAX_BACKOFF_MS);
      const jittered = backoff * (0.5 + Math.random() * 0.5);
      await sleep(jittered);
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

function isAbort(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'name' in err &&
    (err as { name?: string }).name === 'AbortError'
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
