import type { Response } from 'express';

/**
 * How often an idle stream sends a comment line. Clients built on undici
 * (the VS Code extension host, Node fetch) time a response body out after
 * 300 s of silence; a comment is invisible to EventSource parsing and resets
 * that timer.
 */
export const SSE_KEEP_ALIVE_MS = 25_000;

/** Whether a response can no longer take a write: ended, or its socket gone. */
export function isClosed(res: Response): boolean {
  return res.writableEnded || res.destroyed;
}

/**
 * Sends a comment line every `SSE_KEEP_ALIVE_MS` until the response closes
 * or a write fails. Returns the function that stops it early.
 */
export function startKeepAlive(res: Response): () => void {
  const ping = setInterval(() => {
    if (isClosed(res)) { clearInterval(ping); return; }
    try {
      res.write(': keep-alive\n\n');
    } catch {
      clearInterval(ping);
    }
  }, SSE_KEEP_ALIVE_MS);
  ping.unref?.();
  const stop = () => clearInterval(ping);
  res.once('close', stop);
  return stop;
}

/** Sends the event-stream headers at once and keeps the stream alive while it is idle. */
export function initSSE(res: Response): void {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  startKeepAlive(res);
}

/**
 * Writes one unnamed `data:` frame (with an `id:` line when given). Returns
 * false when the response is closed or the write failed, so the caller can
 * drop the client.
 */
export function sendSSE(res: Response, data: unknown, id?: string | number): boolean {
  if (isClosed(res)) return false;
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  try {
    res.write(`${id !== undefined ? `id: ${id}\n` : ''}data: ${payload}\n\n`);
    return true;
  } catch {
    return false;
  }
}

/** Writes one named frame (`event:` plus `data:`). */
export function writeSSE(res: Response, event: string, data: unknown): void {
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  res.write(`event: ${event}\ndata: ${payload}\n\n`);
}
