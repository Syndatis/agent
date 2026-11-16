/**
 * Shared chat-title generation: turn a conversation into a short,
 * human-friendly title via the session's own connection. Used both by the
 * on-demand `POST /api/chat-history/sessions/:id/title` endpoint and by
 * ChatSession's automatic titling once a session has produced enough
 * activity.
 */
import { ConnectionService } from '@syndatis-agent/core/services';
import { isAgentProvider } from '@syndatis-agent/core/types/connection';

/**
 * Build a compact text sample from the chat. Prefers user/assistant
 * exchanges; falls back to a system prompt or a single user message so even
 * chats with no completed turn can be titled. Returns null when there is
 * nothing worth summarising.
 */
export function sampleForTitle(
  messages: Array<Record<string, unknown>>,
  systemPrompt?: string,
): string | null {
  const lines: string[] = [];
  let total = 0;
  const MAX = 4000;
  for (const m of messages) {
    const role = String((m as { role?: unknown }).role ?? '');
    if (role !== 'user' && role !== 'assistant') continue;
    const content = String((m as { content?: unknown }).content ?? '').trim();
    if (!content) continue;
    const snippet = content.length > 800 ? content.slice(0, 800) + '…' : content;
    const line = `${role}: ${snippet}`;
    if (total + line.length > MAX) break;
    lines.push(line);
    total += line.length;
    if (lines.length >= 6) break;
  }
  if (lines.length > 0) return lines.join('\n');

  // Fallback: any user message at all (even if no assistant reply yet).
  for (const m of messages) {
    const role = String((m as { role?: unknown }).role ?? '');
    const content = String((m as { content?: unknown }).content ?? '').trim();
    if (role === 'user' && content) {
      return `user: ${content.slice(0, 800)}`;
    }
  }

  // Last resort: title from the system prompt's intent.
  if (systemPrompt && systemPrompt.trim().length > 0) {
    return `system: ${systemPrompt.trim().slice(0, 800)}`;
  }
  return null;
}

export function sanitizeTitle(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/[.!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 80)
    .trim();
}

/**
 * Generate a 4–6 word title for a chat using its connection's model, or the
 * default text connection when the chat runs a CLI (Claude Code, Codex), which
 * cannot answer a one-shot request. Returns null when it can't (no/blank
 * connection, connection missing, nothing to summarise, or the model returned
 * an empty title). Runs on a throwaway executor so it never touches the
 * session's own history.
 */
export async function generateChatTitle(
  connectionId: string | undefined,
  messages: Array<Record<string, unknown>>,
  systemPrompt?: string,
): Promise<string | null> {
  let id = connectionId?.trim();
  if (!id) return null;
  let connection = await ConnectionService.getConnection(id);
  if (connection && isAgentProvider(connection.provider)) {
    id = await ConnectionService.getDefaultExecutorConnectionId();
    connection = id ? await ConnectionService.getConnection(id) : null;
  }
  if (!connection || connection.active === false) return null;

  const sample = sampleForTitle(messages, systemPrompt);
  if (!sample) return null;

  const executor = await ConnectionService.createExecutor(connection);
  executor.setSystemPrompt(
    'You generate short, descriptive titles for chat conversations. ' +
      'Reply with ONLY the title — 4 to 6 words, no quotes, no trailing period, no preamble.',
  );
  const response = await executor.execute(
    `Summarize the following chat as a 4-6 word title:\n\n${sample}`,
  );
  return sanitizeTitle(response?.content ?? '') || null;
}
