/**
 * What went wrong, as text. A Tauri plugin rejects with a plain object
 * (`{ message, code }`), not an Error, and `String()` of that reads
 * "[object Object]": all the phone's microphone ever said when the on-device
 * speech model was missing.
 */
export function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object') {
    const { message, error } = err as { message?: unknown; error?: unknown };
    if (typeof message === 'string' && message) return message;
    if (typeof error === 'string' && error) return error;
    try {
      return JSON.stringify(err);
    } catch {
      // A cycle: fall through.
    }
  }
  return String(err);
}
