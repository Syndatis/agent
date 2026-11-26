/**
 * Readers for tool arguments. Models send numbers as strings, lists as
 * comma-separated text and booleans as "true", so each builtin tool reads its
 * arguments through these rather than trusting the declared types.
 */

/** A non-empty string, trimmed; undefined otherwise. */
export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** The strings of an array, or the items of a comma-separated string; undefined when neither is given. */
export function list(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.filter((x): x is string => typeof x === 'string');
  if (typeof value === 'string' && value.trim()) return value.split(',').map((s) => s.trim()).filter(Boolean);
  return undefined;
}

/** A whole number from 1 to `max`, from a number or a numeric string; `fallback` for anything else. */
export function intArg(value: unknown, fallback: number, max: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), max) : fallback;
}

const TRUE_WORDS = new Set(['true', '1', 'yes', 'on']);
const FALSE_WORDS = new Set(['false', '0', 'no', 'off']);

/**
 * true or false from a boolean, a number (0 is false) or a word models send
 * for one ("true" / "false", "1" / "0", "yes" / "no", "on" / "off", any
 * case); undefined for anything else, so the caller's default applies.
 */
export function flag(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isNaN(value) ? undefined : value !== 0;
  const text = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return TRUE_WORDS.has(text) ? true : FALSE_WORDS.has(text) ? false : undefined;
}
