/**
 * SQLite's `STRFTIME('%Y-%m-%d %H:%M:%f','now')` and `CURRENT_TIMESTAMP`
 * write UTC with no zone (`2026-09-29 20:12:46.452`); `Date.parse` would read
 * that as local time. Live sessions write ISO. These read both.
 */
export function storedTimeMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** The same instant as ISO 8601; a value that does not parse comes back as it was. */
export function storedTimeIso(value: string): string;
export function storedTimeIso(value: string | null | undefined): string | undefined;
export function storedTimeIso(value: string | null | undefined): string | undefined {
  if (!value) return value ?? undefined;
  const ms = storedTimeMs(value);
  return ms ? new Date(ms).toISOString() : value;
}
