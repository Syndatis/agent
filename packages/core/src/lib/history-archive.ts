/**
 * The full text of what a compaction summarised, kept on disk so the agent can
 * read back a detail the summary left out. One Markdown file per conversation,
 * appended at each compaction, with the messages numbered in order across all
 * of them: the file is the conversation as it happened, the context only its
 * opening, a summary and the last few turns.
 */
import { appendFile, mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Message } from '../classes/LLMExecutor.js';

export interface ArchivedRange {
  path: string;
  /** Number of the first message written, 1-based across the whole file. */
  from: number;
  /** Number of the last message written. */
  to: number;
}

const HEADER = /^### #(\d+) /gm;

function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  return JSON.stringify(value, null, 2);
}

/** Messages as Markdown, numbered from `first`. Reasoning, tool calls and results included. */
export function renderHistory(messages: Message[], first: number): string {
  return messages
    .map((message, i) => {
      const m = message as Message & { thinking?: string; tool_call_id?: string; tool_calls?: Array<{ id?: string; name: string; arguments: unknown }> };
      const title = m.role === 'tool' ? `tool result${m.tool_call_id ? ` (${m.tool_call_id})` : ''}` : m.role;
      const parts = [`### #${first + i} · ${title}`];
      if (m.thinking) parts.push(`<reasoning>\n${m.thinking}\n</reasoning>`);
      const content = text(m.content);
      if (content) parts.push(content);
      for (const call of m.tool_calls ?? []) {
        parts.push(`→ tool call \`${call.name}\`${call.id ? ` (${call.id})` : ''}\n\`\`\`json\n${text(call.arguments)}\n\`\`\``);
      }
      return parts.join('\n\n');
    })
    .join('\n\n') + '\n\n';
}

async function numberedSoFar(file: string): Promise<number> {
  try {
    const existing = await readFile(file, 'utf8');
    let last = 0;
    for (const match of existing.matchAll(HEADER)) last = Number(match[1]);
    return last;
  } catch {
    return 0;
  }
}

/**
 * Append `messages` to the history file, numbered after what it already
 * holds; `opening` is written first when the file is new (the conversation's
 * first message, which a compaction keeps in context and would otherwise
 * never record). Tries `file`, then the same name under `fallbackDir`.
 * Never throws: null when neither could be written.
 */
export async function appendHistory(
  file: string,
  messages: Message[],
  opening: Message[] = [],
  fallbackDir?: string,
): Promise<ArchivedRange | null> {
  for (const target of [file, fallbackDir ? path.join(fallbackDir, path.basename(file)) : null]) {
    if (!target) continue;
    try {
      await mkdir(path.dirname(target), { recursive: true });
      const before = await numberedSoFar(target);
      const batch = before === 0 ? [...opening, ...messages] : messages;
      if (batch.length === 0) return before > 0 ? { path: target, from: before, to: before } : null;
      const stamp = `## Compaction at ${new Date().toISOString()}: messages #${before + 1}–#${before + batch.length} moved out of context\n\n`;
      await appendFile(target, stamp + renderHistory(batch, before + 1), 'utf8');
      return { path: target, from: before === 0 ? 1 : before + 1, to: before + batch.length };
    } catch {
      // Try the next location.
    }
  }
  return null;
}
