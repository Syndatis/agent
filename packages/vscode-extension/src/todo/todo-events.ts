/**
 * Notices, in a session's own event stream, that a TODO tool call finished.
 *
 * The TODO list is not part of that stream: the server sends no TODO event.
 * A finished `todo_*` call is still the earliest sign that the list moved, so
 * the panel reloads on it (it reloads on the list's own invalidation stream
 * as well). A result names its call by id and often carries no tool name
 * (Claude Code), so the ids of TODO calls are remembered from the call events.
 * Same rules as the desktop's `lib/todo-events.ts`.
 */
import { todoToolName } from '@syndatis-agent/session-view';

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

/** `pending` is the caller's set of TODO call ids still awaiting a result. True when `event` finishes one. */
export function todoCallFinished(pending: Set<string>, event: { type?: string; data?: unknown }): boolean {
  const type = event.type ?? '';
  const data = event.data && typeof event.data === 'object' ? (event.data as Record<string, unknown>) : {};
  const nested = data.toolCall && typeof data.toolCall === 'object' ? (data.toolCall as Record<string, unknown>) : {};
  const id = text(data.id) ?? text(data.toolCallId) ?? text(nested.id);
  const name = text(data.name) ?? text(data.toolName) ?? text(nested.name);

  if (type.endsWith('tool_call') || type === 'tool_call_requested') {
    if (id && todoToolName(name, data.arguments ?? data.args ?? nested.arguments)) pending.add(id);
    return false;
  }
  if (type.endsWith('tool_result') || type === 'tool_call_finished') {
    if (id && pending.delete(id)) return true;
    // No call was seen for it (the replay left it out): the result may still name its tool.
    return !!todoToolName(name, data.result ?? data.error);
  }
  return false;
}
