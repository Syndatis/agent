import * as crypto from 'crypto';

const TICKET_TTL_MS = 2 * 60 * 1000;
export const MAX_OUTSTANDING_STREAM_TICKETS = 4096;

export class StreamTicketCapacityError extends Error {
  constructor() {
    super('Too many outstanding stream tickets. Retry after an existing ticket expires.');
    this.name = 'StreamTicketCapacityError';
  }
}

interface StreamTicket {
  path: string;
  expiresAt: number;
}

const tickets = new Map<string, StreamTicket>();

function normalizeStreamPath(value: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(value, 'http://localhost');
  } catch {
    return null;
  }
  if (parsed.origin !== 'http://localhost') return null;
  const pathname = parsed.pathname;
  if (!pathname.startsWith('/api/') || !pathname.endsWith('/stream')) return null;
  return pathname;
}

function purgeExpired(now = Date.now()): void {
  for (const [token, ticket] of tickets) {
    if (ticket.expiresAt <= now) tickets.delete(token);
  }
}

export function issueStreamTicket(path: string, now = Date.now()): {
  ticket: string;
  expiresAt: string;
} {
  const normalizedPath = normalizeStreamPath(path);
  if (!normalizedPath) {
    throw new Error('Stream tickets may only target an /api/.../stream path.');
  }
  purgeExpired(now);
  if (tickets.size >= MAX_OUTSTANDING_STREAM_TICKETS) {
    throw new StreamTicketCapacityError();
  }
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = now + TICKET_TTL_MS;
  tickets.set(token, { path: normalizedPath, expiresAt });
  return { ticket: token, expiresAt: new Date(expiresAt).toISOString() };
}

export function authorizeStreamTicket(
  token: string | undefined,
  requestPath: string,
  now = Date.now(),
): boolean {
  if (!token) return false;
  const ticket = tickets.get(token);
  if (!ticket) return false;
  if (ticket.expiresAt <= now) {
    tickets.delete(token);
    return false;
  }
  if (ticket.path !== requestPath) return false;
  // Tickets are bearer credentials embedded in a URL. Consume atomically on
  // first successful authorization so copied URLs and proxy-log leakage cannot
  // replay an already-established stream.
  tickets.delete(token);
  return true;
}

/** Test-only state reset; exported to keep auth tests deterministic. */
export function clearStreamTickets(): void {
  tickets.clear();
}
