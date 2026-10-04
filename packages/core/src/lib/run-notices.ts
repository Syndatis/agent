/**
 * One-line, user-facing descriptions of things the executor did on the
 * agent's behalf that change what it sees — a tool result saved to a file
 * because it was too long, the context compacted. Shown in the transcript like
 * a stall, so a long quiet stretch has a visible reason.
 */

function count(value: unknown): string | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value.toLocaleString('en-US') : undefined;
}

/** From a `tool_response_truncated` event's data. */
export function describeToolSpill(data: Record<string, unknown>): string {
  const tool = typeof data.toolName === 'string' ? `\`${data.toolName}\`` : 'a tool';
  const total = count(data.originalLength);
  const shown = count(data.truncatedLength);
  const where = typeof data.persistedTo === 'string' && data.persistedTo ? ` Full output: ${data.persistedTo}` : '';
  return `Long result from ${tool}${total ? ` (${total} chars)` : ''} saved to a file; the agent sees ${shown ? `the first ${shown} chars` : 'a shortened copy'}.${where}`;
}

/** From a `context_condensed` event's data. */
export function describeCompaction(data: Record<string, unknown>): string {
  const before = count(data.originalTokens);
  const after = count(data.condensedTokens);
  if (before && after) return `Context compacted: ${before} → ${after} tokens.`;
  const messages = count(data.originalMessages);
  return messages ? `Context collapsed: ${messages} messages summarised into one.` : 'Context compacted.';
}
