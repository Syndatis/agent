import { realpathSync } from 'node:fs';
import path from 'node:path';

import type { SessionAttachment } from '@syndatis-agent/session-view';

import { AcpError } from '../agent/acp-peer.js';

import type { CodingInput, CodingLease } from './runner.js';

/**
 * Tool kinds a read-only run refuses without asking, and the ones it allows
 * without asking when they stay inside the working directory. `fetch` reaches
 * the network and anything else is unknown: both go to the session's gate.
 */
export const READ_ONLY_REFUSED = new Set(['edit', 'delete', 'move', 'execute']);
export const READ_ONLY_ALLOWED = new Set(['read', 'search', 'think']);

/** A quota, rate-limit, plan or sign-in refusal: asking again only spends more of the account's allowance. */
const NO_RETRY = /quota|rate.?limit|resource.?exhausted|too many requests|\b429\b/i;
/** Vibe answers sign-in (`-32000`), its allowance/rate limit (`-31001`) and a model needing a plan upgrade (`-31012`). */
const NO_RETRY_CODES = new Set([-32000, -31001, -31012]);
export function refusesRetry(error: unknown): boolean {
  return (error instanceof AcpError && NO_RETRY_CODES.has(error.code)) || NO_RETRY.test(error instanceof Error ? error.message : String(error));
}

/** A run the agent refused for its quota, plan or sign-in: nothing should ask it again until the user does. */
export class AgentRefusal extends Error {}
/** The error a run ends with, worded for the user, keeping whether the agent refused it. */
export function runFailure(error: unknown, text: string): Error {
  return refusesRetry(error) ? new AgentRefusal(text) : new Error(text);
}

/** `target` resolved through symlinks as far as it exists, so a link out of the directory shows as outside. */
function realish(target: string): string {
  try { return realpathSync(target); } catch {
    const parent = path.dirname(target);
    return parent === target ? target : path.join(realish(parent), path.basename(target));
  }
}

/**
 * Whether every location a tool call reports lies inside `directory`.
 *
 * A call that reports none passes: ACP documents `locations` as display
 * metadata, not a grant of access, and an agent that means to reach outside
 * simply asks nothing, so this shapes an answer without confining the agent.
 */
export function insideDirectory(directory: string, locations: unknown): boolean {
  if (locations === undefined || locations === null) return true;
  if (!Array.isArray(locations)) return false;
  const root = realish(directory);
  return locations.every((location) => {
    if (typeof location?.path !== 'string') return false;
    const relative = path.relative(root, realish(path.resolve(directory, location.path)));
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  });
}

/**
 * The names of the tools our knowledge bridge really offers, asked of the bridge
 * itself with the run's lease (the list depends on the run: read-only, TODO).
 * Empty when it cannot be asked, so nothing is let through unasked.
 */
export async function bridgeToolNames(lease: Pick<CodingLease, 'url' | 'token'>, signal?: AbortSignal): Promise<Set<string>> {
  if (!lease.url) return new Set();
  try {
    const response = await fetch(lease.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${lease.token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000),
    });
    if (!response.ok) return new Set();
    const text = await response.text();
    // The transport answers as a JSON body or as one server-sent event.
    const bodies = response.headers.get('content-type')?.includes('json') ? [text]
      : text.split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5));
    for (const body of bodies) {
      const tools = JSON.parse(body)?.result?.tools;
      if (Array.isArray(tools)) return new Set(tools.map((tool: { name?: unknown }) => tool?.name).filter((name): name is string => typeof name === 'string'));
    }
  } catch { /* the gate asks about every tool then */ }
  return new Set();
}

type RunInput = Pick<CodingInput, 'items' | 'isCancelled' | 'close'>;

/** A prompt as ACP content blocks: the images first, then the text (none when an image-only message has no text). */
export function acpPrompt(text: string, images?: SessionAttachment[]): Array<Record<string, unknown>> {
  return [
    ...(images ?? []).map((image) => ({ type: 'image', mimeType: image.mimeType, data: image.data })),
    ...(text || !images?.length ? [{ type: 'text', text }] : []),
  ];
}

/** A run started without a live input takes its one prompt and ends. */
export function singlePrompt(prompt: string, images?: SessionAttachment[]): RunInput {
  return {
    async *items() { if (prompt || images?.length) yield { text: prompt, query: true, ...(images?.length ? { images } : {}) }; },
    isCancelled: () => false,
    close: () => {},
  };
}

export const cut = (value: unknown, max = 8000): string => {
  const text = typeof value === 'string' ? value : JSON.stringify(value) ?? '';
  return text.length > max ? `${text.slice(0, max)}…` : text;
};

/** The text of a tool call's `content` items; a diff is what a call would change, so it counts only when the call succeeded. */
export function contentText(content: any[] | undefined, withDiffs: boolean): string {
  const lines: string[] = [];
  for (const item of content ?? []) {
    if (item?.type === 'content' && item.content?.type === 'text' && typeof item.content.text === 'string') lines.push(item.content.text);
    else if (withDiffs && item?.type === 'diff' && typeof item.path === 'string') lines.push(`Changed ${item.path}`);
  }
  return lines.join('\n');
}

/** A failed call's output as the text the transcript shows (agy answers a killed command with `{output, exit_code}`). */
export function errorText(output: unknown): string {
  if (typeof output === 'string') return output;
  if (output && typeof output === 'object' && typeof (output as { output?: unknown }).output === 'string') return (output as { output: string }).output;
  return output === undefined || output === null ? '' : cut(output);
}

/** What the agent changed, as a diff item gives it, for the call's arguments. */
export function diffChanges(content: any[] | undefined): Array<Record<string, string>> {
  return (content ?? []).filter((item) => item?.type === 'diff' && typeof item.path === 'string').map((item) => ({
    path: item.path, ...(typeof item.oldText === 'string' ? { oldText: cut(item.oldText) } : {}), newText: cut(item.newText ?? ''),
  }));
}
