import type { BufferedEvent } from '../instrumentation/event-log.js';

import type { SessionMessage } from './types.js';

/**
 * Synthesize an event log from a persisted message history.
 *
 * Used to backfill a legacy chat — one saved before the event log existed —
 * on resume, so its transcript is expressed in the SAME vocabulary the live
 * stream uses. Without this a legacy session that runs one new turn would hold
 * only that turn's events; the client, seeing a (now non-empty) log, would
 * rebuild from it alone and drop every earlier turn. Backfilling keeps the log
 * complete, so `hasEventLog` always means "the whole transcript is here".
 *
 * Fidelity is the flat thinking-then-tools-then-text layout: user turns, and
 * assistant turns with their tool calls (call + result) followed by the final
 * message. Subagent step-by-step detail is not recoverable — it was never
 * persisted for these sessions — but nothing that WAS saved is lost.
 */
export function synthesizeEventLog(messages: SessionMessage[]): BufferedEvent[] {
  const out: BufferedEvent[] = [];
  let seq = 0;
  const push = (type: string, data: Record<string, unknown>): void => {
    out.push({ seq: ++seq, event: { type, data } });
  };

  for (const msg of messages) {
    if (msg.role === 'user') {
      push('message_user', { content: msg.content, timestamp: msg.timestamp });
    } else if (msg.role === 'assistant') {
      for (const [i, tc] of (msg.toolCalls ?? []).entries()) {
        const id = String(tc.id ?? `restored-${seq}-${i}`);
        const name = String(tc.name ?? 'tool');
        push('tool_call', { id, name, arguments: tc.arguments });
        push('tool_result', {
          id,
          name,
          ...(tc.error !== undefined && tc.error !== null
            ? { error: tc.error }
            : { result: tc.result }),
        });
      }
      push('message_assistant', {
        content: msg.content,
        ...(msg.thinking ? { thinking: msg.thinking } : {}),
        timestamp: msg.timestamp,
      });
    }
    // 'system' and 'tool' roles are not rendered as transcript entries.
  }

  return out;
}
