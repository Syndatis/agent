/** Consistent JSON envelope for native tools so callers can handle failures uniformly. */
export function toolFailure(error: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ok: false, error, ...extra }, null, 2);
}

export function toolSuccess(payload: Record<string, unknown>): string {
  return JSON.stringify({ ok: true, ...payload }, null, 2);
}
