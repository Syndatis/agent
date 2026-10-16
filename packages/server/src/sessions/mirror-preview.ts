/**
 * What a coding delegate's tool calls and results look like in its parent.
 *
 * A delegate's events are relayed into the chat that started it, so the run
 * shows as a box in the chat. The full record is the delegate's own session;
 * the parent gets a preview. Copied whole, one chat held 105 MB of its
 * delegates' command output (84% of its event log), every loaded session kept
 * that in memory, and the server ran out of heap.
 */

/** The most characters of one relayed value kept in the parent. */
export const MIRROR_PREVIEW_CHARS = 4_000;

function marker(dropped: number, sessionId: string): string {
  return `\n[… ${dropped.toLocaleString('en-US')} more characters; the full value is in the delegate's own session, ${sessionId}]`;
}

function trimString(value: string, max: number, sessionId: string): string {
  return value.length <= max ? value : value.slice(0, max) + marker(value.length - max, sessionId);
}

function serializedLength(value: unknown): number {
  try {
    return JSON.stringify(value)?.length ?? 0;
  } catch {
    return Number.POSITIVE_INFINITY;
  }
}

/** Every string leaf longer than `max`, trimmed; the shape is kept. */
function trimLeaves(value: unknown, max: number, sessionId: string, depth = 0): unknown {
  if (typeof value === 'string') return trimString(value, max, sessionId);
  if (depth > 8 || value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => trimLeaves(v, max, sessionId, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, trimLeaves(v, max, sessionId, depth + 1)]));
}

/**
 * `value` as the parent should hold it: unchanged when small; a long string
 * cut to `max` characters with a marker; an object with its long strings cut
 * (so a call's `command` stays readable), and only if that is still too big,
 * replaced by the start of its JSON.
 */
export function mirrorPreview(value: unknown, sessionId: string, max = MIRROR_PREVIEW_CHARS): unknown {
  if (value === undefined || value === null) return value;
  if (typeof value === 'string') return trimString(value, max, sessionId);
  if (typeof value !== 'object') return value;
  const length = serializedLength(value);
  if (length <= max) return value;
  const trimmed = trimLeaves(value, Math.max(256, Math.floor(max / 2)), sessionId);
  if (serializedLength(trimmed) <= max * 2) return trimmed;
  const json = JSON.stringify(value) ?? '';
  return { _preview: json.slice(0, max) + marker(json.length - max, sessionId) };
}
