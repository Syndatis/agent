import type { Message, ToolCall } from '../classes/LLMExecutor.js';

import { COMPACTION_SUMMARY_PREFIX } from './token-counting/TikTokenService.js';

/**
 * Recovery after a reply that carried neither text nor a tool call, in the
 * middle of a turn that has already done work.
 *
 * Retrying from the start of the turn threw that work away: a model whose
 * reasoning filled the window after eighteen messages of tool rounds was sent
 * its original prompt again, with its edits on disk and no record of them,
 * and reread everything (SACB, Ornith 1.5, 2026-11-21). The retry resumes at
 * the last point the history is whole instead, and says what happened.
 */

type LooseMessage = Message & { tool_calls?: ToolCall[]; tool_call_id?: string };

/** Tools whose successful calls change a file named by their `path` argument. */
const FILE_EDIT_TOOLS = new Set(['fs_write', 'fs_edit']);

/** How many edited files the note names before it counts the rest. */
const MAX_LISTED_FILES = 20;

function isCompactionSummary(message: Message): boolean {
  return message.role === 'user' && typeof message.content === 'string' && message.content.startsWith(COMPACTION_SUMMARY_PREFIX);
}

/**
 * Where a turn that begins at `from` can resume: just past its last tool
 * round whose every call has a result, or past a compaction summary written
 * during the turn, whichever comes later. `from` when it has neither, and the
 * turn then starts over. Never inside a tool round, so the kept history stays
 * dispatchable.
 */
export function resumePoint(messages: readonly Message[], from: number): number {
  let end = from;
  for (let i = from; i < messages.length; i++) {
    const message = messages[i] as LooseMessage;
    if (isCompactionSummary(message)) {
      end = i + 1;
      continue;
    }
    const calls = message.role === 'assistant' && Array.isArray(message.tool_calls) ? message.tool_calls : [];
    if (calls.length === 0) continue;
    const open = new Set(calls.map((call) => call.id ?? ''));
    let next = i + 1;
    for (; next < messages.length && messages[next].role === 'tool'; next++) {
      open.delete((messages[next] as LooseMessage).tool_call_id ?? '');
    }
    if (open.size === 0) end = next;
    i = next - 1;
  }
  return end;
}

/** A tool result that reports the call did what it was asked. */
function succeeded(result: string | undefined): boolean {
  if (result === undefined) return false;
  const text = result.trimStart();
  // [TOOL_ERROR], [FILTERED], [INTERRUPTED], [loop guard], [AUTO_TOOL_LIMIT].
  if (text.startsWith('[')) return false;
  try {
    const parsed = JSON.parse(text) as { ok?: unknown } | null;
    return !(parsed && typeof parsed === 'object' && parsed.ok === false);
  } catch {
    return true;
  }
}

/** Paths that `fs_write` / `fs_edit` changed in `messages[from, to)`, in order. */
export function editedFiles(messages: readonly Message[], from: number, to: number): string[] {
  const results = new Map<string, string>();
  for (let i = from; i < to; i++) {
    const message = messages[i] as LooseMessage;
    if (message.role === 'tool' && message.tool_call_id) {
      results.set(message.tool_call_id, typeof message.content === 'string' ? message.content : '');
    }
  }
  const paths: string[] = [];
  for (let i = from; i < to; i++) {
    const message = messages[i] as LooseMessage;
    if (message.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      const file = (call.arguments as Record<string, unknown> | undefined)?.path;
      if (!FILE_EDIT_TOOLS.has(call.name) || typeof file !== 'string' || !file) continue;
      if (!succeeded(results.get(call.id ?? ''))) continue;
      if (!paths.includes(file)) paths.push(file);
    }
  }
  return paths;
}

/**
 * The message the retry continues with. It states only what the history
 * records: the reply was discarded, the results above stand, and which files
 * the file tools changed in them.
 */
export function recoveryPrompt(messages: readonly Message[], from: number, to: number): string {
  const files = editedFiles(messages, from, to);
  const listed = files.slice(0, MAX_LISTED_FILES).join(', ');
  const more = files.length > MAX_LISTED_FILES ? ` and ${files.length - MAX_LISTED_FILES} more` : '';
  return [
    '[recovery] Your previous reply ended with neither text nor a tool call, so it was discarded.',
    'The tool calls and results above still hold, and this task continues from them: do not start over, ' +
      'and do not repeat a call whose result is already shown unless something has changed since.',
    files.length ? `Files written or edited in the steps above: ${listed}${more}.` : '',
    'Keep your reasoning short: make the next tool call, or give your final answer if the work is done.',
  ].filter(Boolean).join('\n');
}
