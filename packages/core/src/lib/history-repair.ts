import type { Message, ToolCall, ToolMessage } from '../classes/LLMExecutor.js';

/**
 * Make a persisted executor history dispatchable again after an interruption.
 *
 * Every provider rejects an assistant message whose `tool_calls` are not each
 * followed by a `role:'tool'` result ("An assistant message with 'tool_calls'
 * must be followed by tool messages responding to each 'tool_call_id'"). The
 * history is checkpointed mid-turn — after each tool result — so a session
 * that dies between a tool call and its result (a crash, a power cut) comes
 * back exactly at that boundary, and every later turn is refused.
 *
 * The repair is the smallest one that restores validity: an unanswered call
 * gets a synthesised result saying so, and a result with no call to answer is
 * dropped. Answered calls are kept — they are side effects the model already
 * performed (entries recorded, files written), and truncating back to the
 * last user message would lose that record and invite the model to do them
 * again.
 */
export interface HistoryRepair {
  messages: Message[];
  /** Tool calls that were given a synthesised result. */
  filled: number;
  /** Tool results that answered no call and were dropped. */
  dropped: number;
}

export const INTERRUPTED_TOOL_RESULT =
  '[interrupted] The session was interrupted before a result for this tool call was recorded. ' +
  'It may or may not have run; check its effect before repeating anything with side effects.';

type LooseMessage = Message & { tool_calls?: ToolCall[]; tool_call_id?: string };

export function repairToolExchanges(history: readonly Message[]): HistoryRepair {
  const out: Message[] = [];
  let filled = 0;
  let dropped = 0;
  let pending = new Map<string, true>();
  let synthesised = 0;

  const flush = () => {
    for (const id of pending.keys()) {
      out.push({ role: 'tool', tool_call_id: id, content: INTERRUPTED_TOOL_RESULT } satisfies ToolMessage);
      filled += 1;
    }
    pending = new Map();
  };

  for (const raw of history) {
    const m = raw as LooseMessage;
    if (m.role === 'tool') {
      const id = m.tool_call_id;
      if (id && pending.has(id)) {
        pending.delete(id);
        out.push(m);
      } else {
        dropped += 1;
      }
      continue;
    }
    // Anything that is not a tool result closes the current exchange.
    flush();
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0) {
      const calls = m.tool_calls.map((call) => {
        const id = typeof call.id === 'string' && call.id ? call.id : `repaired_${(synthesised += 1)}`;
        return id === call.id ? call : { ...call, id };
      });
      for (const call of calls) pending.set(call.id!, true);
      out.push(calls.every((c, i) => c === m.tool_calls![i]) ? m : ({ ...m, tool_calls: calls } as Message));
      continue;
    }
    out.push(m);
  }
  flush();
  return { messages: out, filled, dropped };
}
