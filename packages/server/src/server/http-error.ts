/**
 * An error that is the caller's fault, not the server's. The last error
 * handler (`errorHandler`) answers any error carrying a numeric `status` with
 * that status and, below 500, with its message, so a route or service throws
 * one of these instead of writing the response itself. `expose` shows the
 * message of a deliberate 5xx too (a service that is not ready, a report
 * that took too long).
 */
export class HttpError extends Error {
  readonly expose: boolean;
  constructor(readonly status: number, message: string, readonly code?: string, options: { expose?: boolean } = {}) {
    super(message);
    this.name = 'HttpError';
    this.expose = options.expose ?? status < 500;
  }
}

/** Whether an error asks for its message to be shown whatever its status (`expose: true`). */
export function exposesMessage(err: unknown): boolean {
  return (err as { expose?: unknown } | null | undefined)?.expose === true;
}

export const badRequest = (message: string): HttpError => new HttpError(400, message);
export const notFound = (message: string): HttpError => new HttpError(404, message);
export const conflict = (message: string): HttpError => new HttpError(409, message);

/** The status an error asks for, if it names one in the 4xx/5xx range. */
export function errorStatus(err: unknown): number | undefined {
  const status = (err as { status?: unknown } | null | undefined)?.status;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status < 600 ? status : undefined;
}
