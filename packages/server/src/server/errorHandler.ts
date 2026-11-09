import type { NextFunction, Request, Response } from 'express';

/** A write refused because the disk is full: SQLite's SQLITE_FULL or the OS's ENOSPC. */
export function isStorageFull(err: unknown): boolean {
  const { code, message } = (err ?? {}) as { code?: unknown; message?: unknown };
  if (code === 'SQLITE_FULL' || code === 'ENOSPC') return true;
  return typeof message === 'string' && /SQLITE_FULL|ENOSPC|database or disk is full|no space left on device/i.test(message);
}

/**
 * The last error handler. A 5xx says nothing about its cause, except a full
 * disk: that one is the user's to fix, and "An internal server error
 * occurred." sent them to look for a bug (2026-11-09, SQLITE_FULL with 2.7 GB
 * free on the root disk).
 */
export function errorHandler(err: any, req: Request, res: Response, next: NextFunction): void {
  console.error('Error handled:', err?.message || err);
  console.error('Stack trace:', err?.stack);
  if (res.headersSent) return next(err);
  if (isStorageFull(err)) {
    res.status(507).json({
      error: 'The server could not save this because its disk is full. Free some space on the disk that holds ~/.synagent and try again.',
      code: 'STORAGE_FULL',
    });
    return;
  }
  const statusCode = err?.status || 500;
  const publicMessage = statusCode >= 500
    ? 'An internal server error occurred.'
    : err?.message || 'Request failed.';
  res.status(statusCode).json({ error: publicMessage });
}
