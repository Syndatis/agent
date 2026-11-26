/** Event shape that actually crosses the session SSE boundary. */
export interface SessionWireEvent {
  type: string;
  data: unknown;
  timestamp?: string;
  emitter?: string;
}

/**
 * One renderable event as buffered for SSE replay: the monotonic sequence id
 * it was assigned, paired with the event itself. This is the atom of the
 * persisted transcript — a session's full ordered event log is an array of
 * these, and replaying it in `seq` order deterministically reconstructs the
 * transcript tree (including the subagent subtree) on the client.
 */
export interface BufferedEvent {
  seq: number;
  event: SessionWireEvent;
}

/**
 * Whether an event belongs to the run that produced it rather than to the
 * conversation, and so must be left out of the stored transcript.
 *
 * An execution error is shown live at the point in the flow where it happened,
 * which is what makes WHEN it happened legible. Storing it would replay that
 * failure on every reopen — long after a retry succeeded or the user moved on —
 * so the persisted transcript drops it while live clients still receive it.
 * The same goes for any event marked `ephemeral`: "the server restarted during
 * this turn" is news once, not a line of the conversation, and the state a
 * revived workflow run re-announces is what it was already.
 *
 * A workflow's `workflow_failed` is deliberately NOT ephemeral: that is the
 * run's actual outcome, and a transcript that omitted it would be a lie.
 */
export function isEphemeralEvent(event: SessionWireEvent): boolean {
  if (event.type === 'error') return true;
  return (event.data as { ephemeral?: unknown } | undefined)?.ephemeral === true;
}

/**
 * Serialize an event log for persistence. The events are already JSON-safe
 * (they cross the SSE wire as `JSON.stringify(event)`), so a straight
 * stringify is lossless.
 */
export function encodeEventLog(entries: BufferedEvent[]): string {
  return JSON.stringify(entries);
}

/**
 * Parse a persisted event log back into `BufferedEvent`s.
 *
 * Lossless for well-formed entries — `decode(encode(x))` deep-equals `x` — and
 * defensive against a truncated / corrupt blob: a bad top-level parse yields an
 * empty log, and individual entries missing a numeric `seq` or a typed `event`
 * are dropped rather than poisoning the whole transcript. Dropping is
 * idempotent, so `encode(decode(encode(x)))` is stable regardless.
 */
export function decodeEventLog(raw: string | null | undefined): BufferedEvent[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const out: BufferedEvent[] = [];
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue;
    const seq = (item as { seq?: unknown }).seq;
    const event = (item as { event?: unknown }).event;
    if (typeof seq !== 'number' || !Number.isFinite(seq)) continue;
    if (!event || typeof event !== 'object') continue;
    if (typeof (event as { type?: unknown }).type !== 'string') continue;
    out.push({ seq, event: event as SessionWireEvent });
  }
  return out;
}
