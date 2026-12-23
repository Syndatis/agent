import type { LLMExecutor } from '@syndatis-agent/core/classes/LLMExecutor';
import { derivePalette, readSeeds, type PaletteAdjustment, type PaletteSeeds } from '@syndatis-agent/core/lib/palette';
import { ConnectionService, oneLineText, PROFILE_DESCRIPTION_LIMIT, PROFILE_NAME_LIMIT } from '@syndatis-agent/core/services';

import { badRequest, HttpError } from '../server/http-error.js';

import { providerErrorReason } from './chat-title.js';

export interface PaletteProposal {
  name: string;
  description?: string;
  seeds: PaletteSeeds;
  adjustments: PaletteAdjustment[];
}

export interface PaletteProposals {
  proposals: PaletteProposal[];
  /** What the model offered that could not be used. */
  rejected: number;
  connection: { id: string; name: string };
}

const DESCRIPTION_LIMIT = 1_000;
const DEFAULT_COUNT = 3;
const MAX_COUNT = 5;
/** Enough for a reasoning model to think first. */
const MAX_TOKENS = 8_000;

const SYSTEM_PROMPT = `You design color palettes for the user interface of a desktop app for working with AI agents: a navigation rail on the left, panels and chat transcripts on the right.

Each palette is a JSON object with these keys:
- "name": a short name, at most four words
- "description": one sentence on its character
- "mode": "light" or "dark"
- "accent": buttons, active markers and focus
- "sidebar": the navigation rail
- "background": the page behind the panels
- "surface": panels and cards, close to the background
- "text": body text
- "success", "warning", "error", "info": status colors that stay recognizable as green, amber, red and blue

Every color is a six-digit hex string such as "#2f7de1". Body text must read easily on the background and the surface. In a dark palette both of those are dark, in a light one both are light. Make the palettes clearly different from one another while each fits the request.

Reply with a JSON array of palettes and nothing else.`;

/** Every JSON value in the reply that could hold the palettes: the whole of it, a fenced block, or the widest bracketed part. */
function jsonIn(reply: string): unknown {
  const candidates = [
    reply,
    ...[...reply.matchAll(/```(?:json)?\s*\n?([\s\S]*?)```/gi)].map((match) => match[1]).reverse(),
    reply.slice(reply.indexOf('['), reply.lastIndexOf(']') + 1),
    reply.slice(reply.indexOf('{'), reply.lastIndexOf('}') + 1),
  ];
  for (const text of candidates) {
    try {
      const value: unknown = JSON.parse(text.trim());
      if (value && typeof value === 'object') return value;
    } catch {
      // Not this part.
    }
  }
  return undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const label = (value: unknown, limit: number): string => (typeof value === 'string' ? oneLineText(value).slice(0, limit).trim() : '');

/**
 * The palettes in a model's reply. Colors must be hex under known names; the
 * name and description are kept as plain text. Nothing else survives.
 */
export function parsePaletteReply(reply: string, count: number): { proposals: PaletteProposal[]; rejected: number } {
  const value = jsonIn(reply);
  const list = Array.isArray(value) ? value
    : isRecord(value) ? (Object.values(value).find(Array.isArray) as unknown[] | undefined) ?? [value]
      : [];
  const proposals: PaletteProposal[] = [];
  let rejected = 0;
  for (const item of list) {
    if (proposals.length >= count) break;
    const colors = isRecord(item) ? [item.seeds, item.colors, item.palette].find(isRecord) : undefined;
    const { seeds } = isRecord(item) ? readSeeds(colors ? { mode: item.mode, ...colors } : item) : {};
    if (!isRecord(item) || !seeds) {
      rejected++;
      continue;
    }
    const description = label(item.description, PROFILE_DESCRIPTION_LIMIT);
    proposals.push({
      name: label(item.name, PROFILE_NAME_LIMIT) || `Palette ${proposals.length + 1}`,
      ...(description ? { description } : {}),
      seeds,
      adjustments: derivePalette(seeds).adjustments,
    });
  }
  return { proposals, rejected };
}

function requestOf(body: unknown): { description: string; count: number; base?: PaletteSeeds } {
  const { description, count, base } = isRecord(body) ? body : {};
  if (typeof description !== 'string' || !description.trim()) throw badRequest('Describe the palette you want.');
  if (description.length > DESCRIPTION_LIMIT) throw badRequest(`The description may have at most ${DESCRIPTION_LIMIT} characters.`);
  if (count !== undefined && (!Number.isInteger(count) || (count as number) < 1 || (count as number) > MAX_COUNT)) {
    throw badRequest(`count must be a whole number from 1 to ${MAX_COUNT}.`);
  }
  const read = base === undefined ? undefined : readSeeds(base);
  if (read?.error) throw badRequest(`base: ${read.error}`);
  return { description: description.trim(), count: (count as number | undefined) ?? DEFAULT_COUNT, base: read?.seeds };
}

/** The slice of ConnectionService a proposal needs, so tests can stand in a model. */
export type PaletteConnections = Pick<typeof ConnectionService, 'getDefaultExecutorConnectionId' | 'getConnection' | 'createExecutor'>;

/** Ask the default native connection's model for palettes that fit a description. */
export async function proposePalettes(body: unknown, signal?: AbortSignal, connections: PaletteConnections = ConnectionService): Promise<PaletteProposals> {
  const { description, count, base } = requestOf(body);
  const id = await connections.getDefaultExecutorConnectionId();
  const connection = id ? await connections.getConnection(id) : null;
  if (!connection) throw new HttpError(409, 'No active text connection is configured. Add one in the Connection Editor, or pick the colors by hand.');
  const name = connection.name || connection.id;

  const user = [
    `Design ${count} palette${count === 1 ? '' : 's'} for this request:`,
    description,
    ...(base ? ['', `Start from this palette and change what the request asks for: ${JSON.stringify(base)}`] : []),
  ].join('\n');
  let reply: string;
  try {
    reply = await ask(await connections.createExecutor(connection), user, signal);
  } catch (error) {
    signal?.throwIfAborted();
    throw new HttpError(502, `The palette request on “${name}” failed: ${providerErrorReason(error).reason}`, undefined, { expose: true });
  }
  const { proposals, rejected } = parsePaletteReply(reply, count);
  if (proposals.length === 0) {
    throw new HttpError(502, `The model on “${name}” did not answer with a usable palette. Try again, or word the request differently.`, undefined, { expose: true });
  }
  return { proposals, rejected, connection: { id: connection.id, name } };
}

async function ask(executor: LLMExecutor, user: string, signal?: AbortSignal): Promise<string> {
  const oneShot = await executor.requestOneShot?.(SYSTEM_PROMPT, user, MAX_TOKENS, signal);
  if (oneShot !== undefined) return oneShot;
  executor.setSystemPrompt(SYSTEM_PROMPT);
  return (await executor.execute(user)).content ?? '';
}
