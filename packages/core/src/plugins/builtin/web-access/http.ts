import { getToolAbortSignal } from '../../../lib/tool-abort.js';

export interface FetchedText {
  ok: boolean;
  status: number;
  contentType: string | null;
  body: string;
}

/**
 * Fetch `url` and read its whole body within `timeoutMs`. The limit covers
 * the body as well as the headers, so a server that answers and then stalls
 * cannot hold the call, and the tool call's abort signal cancels it: a
 * stopped chat stops its request.
 */
export async function fetchText(url: string, timeoutMs: number, init: RequestInit = {}): Promise<FetchedText> {
  const toolSignal = getToolAbortSignal();
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = toolSignal ? AbortSignal.any([timeout, toolSignal]) : timeout;
  const res = await fetch(url, { ...init, signal });
  const body = await res.text();
  return { ok: res.ok, status: res.status, contentType: res.headers.get('content-type'), body };
}
