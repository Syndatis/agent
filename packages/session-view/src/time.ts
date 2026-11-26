/**
 * Times the server sends. Its SQLite rows ("2026-11-24 20:17:47.667") are UTC
 * but carry no zone, and `Date` reads such a string as local time: an hour or
 * more off. ISO strings with a zone pass through unchanged.
 */
const SQLITE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

/** Milliseconds since the epoch; 0 when the value is missing or unreadable. */
export function serverTimeMs(value: string | undefined | null): number {
  if (!value) return 0;
  return Date.parse(SQLITE_TIME.test(value) ? `${value.replace(' ', 'T')}Z` : value) || 0;
}

/** The same instant as a Date (Invalid Date when unreadable). */
export function serverDate(value: string | undefined | null): Date {
  const ms = serverTimeMs(value);
  return new Date(ms || NaN);
}

/** "just now", "4 min ago", "3 h ago", "2 days ago"; empty for a time that does not parse. A time ahead of `now` reads as just now. */
export function relativeTime(value: string, now = Date.now()): string {
  const at = serverTimeMs(value);
  if (!at) return '';
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}
