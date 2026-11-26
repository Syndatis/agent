/**
 * A refusal that is the caller's mistake, carrying the HTTP status a server
 * answers it with: 400 for input that cannot be used, 404 for an id nothing
 * answers to, 409 for a name already taken or a change the entry refuses.
 * A server's error handler reads `status`, so no message has to be matched.
 */
export class ClientError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'ClientError';
  }
}

export const invalidInput = (message: string): ClientError => new ClientError(400, message);
export const notFoundError = (message: string): ClientError => new ClientError(404, message);
export const conflictError = (message: string): ClientError => new ClientError(409, message);

/** The 4xx status `error` carries, if any. */
export function clientStatusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 500 ? status : undefined;
}

/**
 * `<context>: <error's message>`, as an error that keeps the 4xx status
 * `error` carried: wrapping a refusal in "Failed to update …" must not turn
 * it into a server fault.
 */
export function withErrorContext(context: string, error: unknown): Error {
  const message = `${context}: ${error instanceof Error ? error.message : String(error)}`;
  const status = clientStatusOf(error);
  return status === undefined ? new Error(message) : new ClientError(status, message);
}
