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
function sampleForTitle(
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

function sanitizeTitle(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/[.!?]+$/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, 80)
    .trim();
}

/**
 * The title request reached the model and failed (out of credit, rate limited,
 * down). It names the connection, since for a CLI chat that is the default
 * native connection and not the chat's own.
 */
export class TitleGenerationError extends Error {
  constructor(
    readonly connectionId: string,
    readonly connectionName: string,
    readonly providerStatus: number | undefined,
    reason: string,
  ) {
    super(`Title generation on “${connectionName}” failed: ${reason}`);
    this.name = 'TitleGenerationError';
  }
}

/**
 * What a provider said, in one line: the `message` of a JSON error body (the
 * Mistral SDK puts the body after "Status 402\nBody: "), else the first line
 * of the error's message.
 */
export function providerErrorReason(err: unknown): { status?: number; reason: string } {
  const e = (err ?? {}) as { status?: unknown; statusCode?: unknown; body?: unknown; message?: unknown; error?: unknown };
  const status = Number(e.status ?? e.statusCode) || undefined;
  const message = typeof e.message === 'string' ? e.message : String(err);
  const bodyText = typeof e.body === 'string' ? e.body : /\bBody:\s*(\{[\s\S]*\})\s*$/.exec(message)?.[1];
  const fromBody = (() => {
    if (!bodyText) return undefined;
    try {
      const body = JSON.parse(bodyText) as { message?: unknown; detail?: unknown; error?: { message?: unknown } | string };
      const text = body.message ?? (typeof body.error === 'object' ? body.error?.message : body.error) ?? body.detail;
      return typeof text === 'string' && text.trim() ? text.trim() : undefined;
    } catch {
      return undefined;
    }
  })();
  const nested = typeof e.error === 'object' && e.error && typeof (e.error as { message?: unknown }).message === 'string'
    ? ((e.error as { message: string }).message)
    : undefined;
  const reason = fromBody ?? nested ?? message.split('\n')[0].trim();
  return { status, reason: status && !reason.includes(String(status)) ? `${reason} (HTTP ${status})` : reason };
}

/**
 * Generate a 4–6 word title for a chat using its connection's model, or the
 * default native connection when the chat runs a CLI (Claude Code, Codex),
 * which cannot answer a one-shot request. Returns null when it can't (no/blank
 * connection, connection missing, nothing to summarise, or the model returned
 * an empty title); throws `TitleGenerationError` when the model was asked and
 * the request failed. Runs on a throwaway executor so it never touches the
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
  if (!connection || !(await ConnectionService.canRun(connection))) return null;

  const sample = sampleForTitle(messages, systemPrompt);
  if (!sample) return null;

  const executor = await ConnectionService.createExecutor(connection);
  executor.setSystemPrompt(
    'You generate short, descriptive titles for chat conversations. ' +
      'Reply with ONLY the title — 4 to 6 words, no quotes, no trailing period, no preamble.',
  );
  let response: Awaited<ReturnType<typeof executor.execute>>;
  try {
    response = await executor.execute(
      `Summarize the following chat as a 4-6 word title:\n\n${sample}`,
    );
  } catch (err) {
    const { status, reason } = providerErrorReason(err);
    throw new TitleGenerationError(connection.id, connection.name || connection.id, status, reason);
  }
  return sanitizeTitle(response?.content ?? '') || null;
}
