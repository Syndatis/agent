/**
 * Guidelines: standing instructions for delegated work, kept in the knowledge
 * base as their own type (`guideline`). "In a profiling or optimization run,
 * test only the kernels the change touches" is one. Each says what it asks and
 * what kinds of work it applies to (keywords), and is global, or scoped to a
 * project or a task like any entry.
 *
 * They are not read by hand: every delegation (`run_subagent`, each task of
 * `run_subagents`, `run_coding_agent`) has the delegating model pick the ones
 * that fit the assignment and appends them to it (agents/delegation-guidelines).
 */
import type { Tool } from '../../../classes/LLMExecutor.js';
import { getSubagentHost } from '../../../lib/subagent-host.js';
import {
  GUIDELINE_TYPE,
  openKnowledgeBase,
  type KnowledgeBase,
  type KnowledgeEntry,
  type KnowledgeScope,
  type ScopeVisibility,
} from '../../../services/knowledge/index.js';
import { getWorkspaceScope, type WorkspaceScope } from '../../../services/workspace/index.js';

export const GUIDELINE_READ_TOOLS = ['guideline_search'];
export const GUIDELINE_WRITE_TOOLS = ['guideline_add'];

/** Keywords a guideline applies to are stored as tags with this prefix. */
const APPLIES_TAG = 'applies:';

export interface Guideline {
  id: string;
  title: string;
  /** The instruction itself. */
  guideline: string;
  appliesTo: string[];
  area: string;
  scope: KnowledgeScope;
  scopeId?: string;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function list(v: unknown): string[] {
  const items = Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : [];
  return [...new Set(items.map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
}

function sessionScope(): WorkspaceScope | undefined {
  try {
    return getWorkspaceScope();
  } catch {
    return undefined;
  }
}

/** What this session may read: global, plus its project and task. */
export function guidelineVisibility(): ScopeVisibility | undefined {
  const scope = sessionScope();
  return scope ? { projectId: scope.projectId, taskId: scope.taskId } : undefined;
}

export function toGuideline(entry: KnowledgeEntry): Guideline {
  return {
    id: entry.id,
    title: entry.title,
    guideline: entry.content,
    appliesTo: entry.tags.filter((t) => t.startsWith(APPLIES_TAG)).map((t) => t.slice(APPLIES_TAG.length)),
    area: entry.subtype,
    scope: entry.scope,
    ...(entry.scopeId ? { scopeId: entry.scopeId } : {}),
  };
}

function words(text: string): Set<string> {
  return new Set(text.toLowerCase().split(/[^a-z0-9_+.-]+/).filter((w) => w.length > 2));
}

/** How many of `keywords` a guideline's keywords, title and text mention. */
export function keywordScore(g: Guideline, keywords: string[]): number {
  const own = words(`${g.appliesTo.join(' ')} ${g.title} ${g.guideline} ${g.area}`);
  const applies = new Set(g.appliesTo);
  let score = 0;
  for (const k of keywords) {
    const kw = k.toLowerCase();
    if (applies.has(kw)) score += 2;
    else if ([...words(kw)].some((w) => own.has(w))) score += 1;
  }
  return score;
}

/**
 * The guidelines this session can see that best match `keywords`: semantic
 * search on the keywords, merged with a keyword ranking of the visible set.
 * Without keywords, the most recent ones.
 */
export async function findGuidelines(
  kb: KnowledgeBase,
  keywords: string[],
  options: { visibleTo?: ScopeVisibility; limit?: number } = {},
): Promise<Guideline[]> {
  const limit = options.limit ?? 12;
  const visibleTo = options.visibleTo ?? guidelineVisibility();
  const all = (await kb.query({ type: GUIDELINE_TYPE, visibleTo, limit: 50 })).map(toGuideline);
  if (keywords.length === 0) return all.slice(0, limit);
  let semantic: Guideline[] = [];
  try {
    semantic = (await kb.query({ type: GUIDELINE_TYPE, visibleTo, text: keywords.join(' '), limit })).map(toGuideline);
  } catch {
    // Keyword ranking alone still answers.
  }
  const ranked = all
    .map((g) => ({ g, score: keywordScore(g, keywords) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ g }) => g);
  const merged = new Map<string, Guideline>();
  // Interleave, so neither ranking crowds the other out of a short list.
  for (let i = 0; merged.size < limit && (i < ranked.length || i < semantic.length); i++) {
    for (const g of [ranked[i], semantic[i]]) if (g && merged.size < limit) merged.set(g.id, g);
  }
  return [...merged.values()];
}

export interface NewGuideline {
  title: string;
  guideline: string;
  appliesTo: string[];
  area?: string;
  scope: KnowledgeScope;
  scopeId?: string;
  why?: string;
  origin?: string;
}

/** File a guideline. Shared by `guideline_add` and the owner's /api/knowledge/guidelines. */
export async function addGuideline(kb: KnowledgeBase, input: NewGuideline): Promise<Guideline> {
  const appliesTo = list(input.appliesTo);
  if (!input.title.trim() || !input.guideline.trim()) throw new Error('A guideline needs a title and its text.');
  if (appliesTo.length === 0) throw new Error('A guideline needs at least one keyword for the work it applies to.');
  const entry = await kb.add({
    scope: input.scope,
    ...(input.scope !== 'global' ? { scopeId: input.scopeId } : {}),
    type: GUIDELINE_TYPE,
    subtype: input.area?.trim().toLowerCase() || 'general',
    topic: appliesTo[0],
    title: input.title.trim(),
    content: input.guideline.trim(),
    evidence: input.why?.trim() || undefined,
    confidence: 'verified',
    tags: appliesTo.map((k) => `${APPLIES_TAG}${k}`),
    origin: input.origin,
  });
  return toGuideline(entry);
}

function ok(payload: Record<string, unknown>): string {
  return JSON.stringify({ ok: true, ...payload });
}

function fail(error: string): string {
  return JSON.stringify({ ok: false, error });
}

function writeScope(value: unknown): { scope: KnowledgeScope; scopeId?: string } {
  const asked = str(value)?.toLowerCase() ?? 'project';
  if (asked === 'global') return { scope: 'global' };
  if (asked !== 'project' && asked !== 'task') throw new Error(`\`scope\` must be 'global', 'project' or 'task' (got '${asked}').`);
  const scope = sessionScope();
  if (!scope) throw new Error(`This run is not filed under a project or task, so a '${asked}' guideline has nowhere to go: make it global.`);
  return asked === 'project' ? { scope: 'project', scopeId: scope.projectId } : { scope: 'task', scopeId: scope.taskId };
}

export function makeGuidelineTools(originOverride?: string): Tool[] {
  const withBase = (run: (kb: KnowledgeBase, args: Record<string, unknown>) => Promise<string>) =>
    async (args: Record<string, unknown>): Promise<string> => {
      const { kb, error } = await openKnowledgeBase();
      if (!kb) return fail(error ?? 'Knowledge base unavailable.');
      try {
        return await run(kb, args);
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    };
  const origin = () => {
    try {
      return originOverride ?? getSubagentHost()?.selfPersonaId ?? 'chat';
    } catch {
      return originOverride ?? 'chat';
    }
  };

  const guidelineAdd: Tool = {
    name: 'guideline_add',
    description:
      'Record a guideline: a standing instruction for how a kind of delegated work should be done, learned from ' +
      'experience (e.g. "in an optimization run, test only the kernels the change touches; full suite only for the ' +
      'final version"). Every later delegation whose assignment it fits gets it appended automatically. Say what ' +
      'to do, imperatively and briefly, and what kinds of work it applies to. Search first: if one already says it, ' +
      'refine that with kb_update instead. Not for facts (kb_add) or for what happened (activity_log).',
    parameters: [
      { name: 'guideline', type: 'string', description: 'The instruction itself, 1-3 imperative sentences, with any condition (when it does not apply).', required: true },
      { name: 'applies_to', type: 'string', description: "Comma-separated keywords for the work it applies to: 'profiling, optimization, benchmark, kernel'.", required: true },
      { name: 'title', type: 'string', description: 'One line naming it.', required: true },
      { name: 'area', type: 'string', description: "Broad area: 'optimization', 'testing', 'git', 'build'… (default 'general').", required: false },
      { name: 'why', type: 'string', description: 'What motivated it: the runs, the time lost, the evidence.', required: false },
      {
        name: 'scope',
        type: 'string',
        description: "'global' (any work anywhere), 'project' (default: only this session's project) or 'task' (only this task).",
        required: false,
      },
    ],
    executor: withBase(async (kb, args) => {
      const guideline = str(args.guideline);
      const title = str(args.title);
      const appliesTo = list(args.applies_to);
      if (!guideline || !title) return fail('`guideline` and `title` are required.');
      if (appliesTo.length === 0) return fail('`applies_to` needs at least one keyword: the kinds of work this guideline is for.');
      const added = await addGuideline(kb, {
        ...writeScope(args.scope),
        title,
        guideline,
        appliesTo,
        area: str(args.area),
        why: str(args.why),
        origin: origin(),
      });
      // Acknowledged like every knowledge write: what was filed and where, not the text just sent.
      return ok({
        id: added.id,
        path: `guideline/${added.appliesTo[0]}`,
        scope: added.scopeId ? `${added.scope}:${added.scopeId}` : added.scope,
      });
    }),
  };

  const guidelineSearch: Tool = {
    name: 'guideline_search',
    description:
      'Find the guidelines this session can see (global, this project, this task): standing instructions for ' +
      'delegated work. They are added to matching delegations automatically; search to check what exists before ' +
      'adding one, or to see what a delegation will be told.',
    parameters: [
      { name: 'keywords', type: 'string', description: 'Comma-separated keywords for the kind of work. Omit to list the most recent.', required: false },
      { name: 'limit', type: 'number', description: 'At most this many (default 12, max 50).', required: false },
    ],
    executor: withBase(async (kb, args) => {
      const limit = Math.min(50, Math.max(1, Number(args.limit) || 12));
      const found = await findGuidelines(kb, list(args.keywords), { limit });
      return ok({ count: found.length, guidelines: found });
    }),
  };

  return [guidelineAdd, guidelineSearch];
}
