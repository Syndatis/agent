import type { NextFunction, Request, Response } from 'express';

import { errorStatus, exposesMessage } from './http-error.js';

/** A write refused because the disk is full: SQLite's SQLITE_FULL or the OS's ENOSPC. */
export function isStorageFull(err: unknown): boolean {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  if (code === 'SQLITE_FULL' || code === 'ENOSPC') return true;
  return typeof message === 'string' && /SQLITE_FULL|ENOSPC|database or disk is full|no space left on device/i.test(message);
}

/**
 * The last error handler. A 5xx says nothing about its cause, except a full
 * disk: that one is the user's to fix, so it is named rather than reported
 * as an internal error. An error carrying a 4xx `status` is the caller's
 * mistake and goes out with its message (and its `code`, when it has one),
 * as does a deliberate 5xx marked `expose`.
 */
export function errorHandler(err: any, req: Request, res: Response, next: NextFunction): void {
  const statusCode = errorStatus(err) ?? 500;
  const exposed = statusCode < 500 || exposesMessage(err);
  // A caller's mistake or a deliberate refusal is answered, not logged: routes throw them for every 400 and 404.
  if (!exposed || res.headersSent) {
    console.error('Error handled:', err?.message || err);
    console.error('Stack trace:', err?.stack);
  }
  if (res.headersSent) return next(err);
  if (isStorageFull(err)) {
    res.status(507).json({
      error: 'The server could not save this because its disk is full. Free some space on the disk that holds ~/.synagent and try again.',
      code: 'STORAGE_FULL',
    });
    return;
  }
  if (!exposed) {
    res.status(statusCode).json({ error: 'An internal server error occurred.' });
    return;
  }
  const code = typeof err?.code === 'string' ? err.code : undefined;
  res.status(statusCode).json({ error: err?.message || 'Request failed.', ...(code ? { code } : {}) });
}
