/**
 * An update to a stored record: a key left out keeps its stored value, and a
 * key set to `null` removes the field (a client clearing an optional field
 * sends null, since JSON cannot carry undefined).
 */
export type RecordUpdates<T> = { [K in keyof T]?: T[K] | null };

/** `existing` with `updates` laid over it, top-level keys only; a null removes the key. */
export function applyRecordUpdates<T extends object>(existing: T, updates: RecordUpdates<T>): T {
  const merged: Record<string, unknown> = { ...existing, ...updates };
  for (const [key, value] of Object.entries(updates)) {
    if (value === null) delete merged[key];
  }
  return merged as T;
}
