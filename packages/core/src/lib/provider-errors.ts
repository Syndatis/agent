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

/** Out of credit, in the words of providers that answer it with any 4xx (Anthropic: a 400). */
const OUT_OF_CREDIT = /insufficient[ _](?:balance|credits?|funds|quota)|credit balance|out of credits?|payment required|exceeded your (?:current |monthly )?quota/i;

/**
 * Whether a failed request says the connection cannot serve now, so another
 * one should: no answer, a server error, a rate limit, no credit, a refused
 * key, a model that is not there. A refusal of the request itself (its shape,
 * its length, its content) is not one: another connection gets the same request.
 */
export function isConnectionUnavailable(error: unknown): boolean {
  const message = String((error as ErrorLike)?.message ?? error ?? '');
  if (isContextOverflowMessage(message)) return false;
  if (OUT_OF_CREDIT.test(message)) return true;
  const status = statusOf(error);
  if (status === 403) return !/moderation|flagged|content policy|safety/i.test(message);
  return status === 401 || status === 402 || status === 404 || isTransientProviderError(error)
    // A connection dropped in the middle of a reply has no status.
    || (!(status >= 400) && isConnectionFailureMessage(message));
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

/**
 * Wordings that mean "the request did not fit the context window". One
 * classifier for the executor and the workflow agent: llama.cpp server sends
 * "Context size has been exceeded." with HTTP 500, which otherwise looks like
 * a transient failure and gets retried unchanged three times.
 *
 * The new forms all require the word "context" next to an exceed form, so a
 * bare 5xx ("exceeded the rate limit") cannot be mistaken for an overflow.
 */
const CONTEXT_OVERFLOW_PATTERNS: RegExp[] = [
    /context[ _-]?length[ _-]?exceeded/i,
    /exceeds?\s+(?:the\s+)?(?:available\s+|maximum\s+)?context/i,
    // "context size has been exceeded", "context window exceeded",
    // "context window of N tokens exceeded" — the opposite word order from
    // the "exceeds ... context" form above.
    /context[ _-]?(?:size|length|window)\b[^.!?\n]{0,80}?\bexceed(?:ed|s|ing)?\b/i,
    // llama-cpp-python: "Requested tokens (N) exceed context window of M".
    /requested\s+tokens?\s*\(\s*\d+\s*\)\s*exceeds?\s+context/i,
    /maximum\s+context\s+length/i,
    /exceed_context_size/i,
    /too many tokens/i,
    /reduce the length of the messages/i,
    /input is too long/i,
];

/** Whether a provider error says the request exceeded the context window. */
export function isContextOverflowMessage(message: unknown): boolean {
    return CONTEXT_OVERFLOW_PATTERNS.some((pattern) => pattern.test(String(message ?? '')));
}

/** Token counts a provider put in a context-overflow error. */
export interface ContextOverflowSizes {
  /** The window the server compared the request against. */
  ceiling: number | null;
  /** The size of the request it refused; only a fallback when no ceiling was stated. */
  requested: number | null;
}

const CONTEXT_CEILING_PATTERNS: RegExp[] = [
  // llama.cpp / OpenAI / lmstudio: "exceeds [the] [available|maximum] context [size|length|window] (N [tokens])".
  /exceeds?\s+(?:the\s+)?(?:available\s+|maximum\s+)?context(?:\s+(?:size|length|window))?\s*\(\s*(\d+)/i,
  // OpenAI: "This model's maximum context length is N tokens".
  /maximum\s*context\s*length\s*is\s*(\d+)/i,
  // Mistral: "Prompt N > N maximum context length".
  /(\d+)\s+maximum\s+context\s+length/i,
  // Anthropic-style: "context window of N tokens exceeded".
  /context\s+(?:size|length|window)\s+of\s+(\d+)\s+tokens?\s+(?:is\s+)?exceeded/i,
  // llama-cpp-python: "Requested tokens (N) exceed context window of M".
  /context\s+(?:size|length|window)\s+of\s+(\d+)/i,
  // llama.cpp's structured payload, when the SDK serialised it into the message.
  /n_ctx['"\s:=]+(\d+)/i,
];

const REQUEST_SIZE_PATTERNS: RegExp[] = [
  // llama-cpp-python: "Requested tokens (N) exceed context window of M".
  /requested\s+tokens?\s*\(\s*(\d+)/i,
  // llama.cpp: "request (N tokens)" / "requested (N) tokens".
  /request(?:ed)?\s*\(\s*(\d+)/i,
  // OpenAI: "you requested N tokens".
  /requested\s+(\d+)\s+tokens?/i,
  // "prompt (N) >" / "prompt N >" (Mistral-style).
  /prompt\s*\(?\s*(\d+)\s*(?:tokens?)?\s*\)?\s*>/i,
];

function firstMatch(message: string, patterns: RegExp[]): number | null {
  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match) return parseInt(match[1], 10);
  }
  return null;
}

/**
 * Recover the token counts from a provider's context-overflow error. One
 * parser for both the workflow agent and the executor: they used to carry
 * different regex sets, so llama.cpp's "exceeds the available context size
 * (N tokens)" compacted in workflows but killed native chats.
 */
export function parseContextOverflowSizes(errorMessage: string): ContextOverflowSizes {
  const message = String(errorMessage ?? '');
  return {
    ceiling: firstMatch(message, CONTEXT_CEILING_PATTERNS),
    requested: firstMatch(message, REQUEST_SIZE_PATTERNS),
  };
}

/** The window the provider says it enforced, or null when it did not state one. */
export function parseContextWindowFromError(errorMessage: string): number | null {
  return parseContextOverflowSizes(errorMessage).ceiling;
}
