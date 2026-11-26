/**
 * Whether two form states hold the same data. Key order does not count, and
 * neither do members that hold nothing (undefined, null, an empty string or
 * list): a form shows those as an empty field either way. A Set compares as
 * its members.
 */
export function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function isEmpty(value: unknown): boolean {
  return value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0);
}

function canonical(value: unknown): unknown {
  if (value instanceof Set) return [...value].map(canonical).map((v) => JSON.stringify(v)).sort();
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      const member = (value as Record<string, unknown>)[key];
      if (!isEmpty(member)) out[key] = canonical(member);
    }
    return out;
  }
  return value ?? null;
}
