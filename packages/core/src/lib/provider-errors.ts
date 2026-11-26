type ErrorLike = {
  name?: unknown;
  status?: unknown;
  statusCode?: unknown;
  type?: unknown;
  code?: unknown;
  message?: unknown;
} | null | undefined;

const TRANSIENT_STATUSES = new Set([408, 409, 429]);
const TRANSIENT_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'ECONNABORTED', 'EPIPE']);
/** SDK error classes that mean the request never got an answer (OpenAI, Mistral). */
const TRANSIENT_NAMES = new Set(['APIConnectionTimeoutError', 'APIConnectionError', 'ConnectionError', 'RequestTimeoutError']);

function statusOf(error: unknown): number {
  const value = error as ErrorLike;
  return Number(value?.status ?? value?.statusCode);
}

/** Recognize statusless provider server errors, including OpenAI SSE errors. */
export function isProviderServerError(error: unknown): boolean {
  const value = error as ErrorLike;
  const status = statusOf(error);
  if (status >= 400 && status < 500) return false;
  if (value?.type === 'server_error' || value?.code === 'server_error') return true;
  if (value?.type === 'invalid_request_error') return false;
  return /\[server_error\]/.test(String(value?.message ?? ''));
}

/** A 429, by status or by the "Status 429" an SDK writes into its message. */
export function isRateLimitError(error: unknown): boolean {
  return statusOf(error) === 429 || /Status 429\b/.test(String((error as ErrorLike)?.message ?? ''));
}

/**
 * Worth sending again: the provider did not answer (a transport failure, a
 * timeout) or answered that it could not serve the request now (408, 409,
 * 429, 5xx, or a server error reported inside a stream). Any other 4xx is a
 * refusal of the request itself, whatever its message says.
 */
export function isTransientProviderError(error: unknown): boolean {
  const value = error as ErrorLike;
  const status = statusOf(error);
  if (TRANSIENT_STATUSES.has(status) || status >= 500) return true;
  if (status >= 400 && status < 500) return false;
  const message = String(value?.message ?? error ?? '');
  return (
    TRANSIENT_NAMES.has(String(value?.name ?? '')) ||
    TRANSIENT_CODES.has(String(value?.code ?? '')) ||
    /timeout|timed\s*out|network|connection|unable to connect|fetch failed|socket hang up|Status (408|409|429|5\d\d)\b/i.test(message) ||
    isProviderServerError(error)
  );
}

const CONNECTION_CODES = [
  'econnrefused', 'econnreset', 'etimedout', 'enotfound', 'eai_again',
  'econnaborted', 'epipe', 'enetunreach', 'ehostunreach', 'enetdown',
];
const CONNECTION_PHRASES = [
  'fetch failed', 'socket hang up', 'network error', 'network request failed',
  'connection error', 'connection refused', 'connection reset', 'connection closed',
  'connection terminated', 'unable to connect', 'failed to connect',
  'connection timed out', 'request timed out', 'no response received from llm',
];

/**
 * Whether an error message, all a workflow sees once the executor has spent
 * its own retries, says the endpoint could not be reached: the link is down,
 * and the run should pause resumably rather than retry or fail. A context
 * overflow never counts; it has its own recovery.
 */
export function isConnectionFailureMessage(errorMessage: string): boolean {
  if (!errorMessage) return false;
  const m = errorMessage.toLowerCase();
  if (m.includes('context') && (m.includes('exceed') || m.includes('length'))) return false;
  if (CONNECTION_CODES.some((c) => m.includes(c))) return true;
  if (CONNECTION_PHRASES.some((p) => m.includes(p))) return true;
  // undici raises `TypeError: terminated`, the bare word, when the connection
  // drops mid-request. Otherwise "terminated" needs a connection hint.
  if (m.trim() === 'terminated') return true;
  return m.includes('terminated') && (m.includes('socket') || m.includes('connection') || m.includes('stream') || m.includes('other side'));
}
