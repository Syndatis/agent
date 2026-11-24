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
  checkClaimContent,
  GUIDELINE_TYPE,
  openKnowledgeBase,
  scopeFilter,
  type KnowledgeBase,
  type KnowledgeEntry,
  type KnowledgeScope,
  type ScopeVisibility,
} from '../../../services/knowledge/index.js';
import { getWorkspaceScope, type WorkspaceScope } from '../../../services/workspace/index.js';

import { checkGlobalFields } from './write-policy.js';

export const GUIDELINE_READ_TOOLS = ['guideline_search'];
export const GUIDELINE_WRITE_TOOLS = ['guideline_add'];

/** Keywords a guideline applies to are stored as tags with this prefix. */
const APPLIES_TAG = 'applies:';

/** How many guidelines a search returns unless asked for more. */
export const GUIDELINE_SEARCH_LIMIT = 6;

/**
 * The floor on the semantic half of a search. A keyword list scores lower
 * against a guideline's prose than a question against a claim (the base's
 * 0.74). Replaying the delegating models' keywords of 2026-10-10..24, the
 * guidelines they chose sat at 0.58–0.86 (86% at 0.66 or more); keyword lists
 * no guideline is about reached 0.56–0.65 (cooking, tax law, elections) and up
 * to 0.69 (docs, Android, SQL). Without a floor the nearest guidelines always
 * filled the list, related or not.
 */
export const GUIDELINE_MIN_RELEVANCE = 0.66;

/** More than there will ever be; an agent's query stops at 50. */
const ALL_GUIDELINES = 500;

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
 * Every guideline this session can see, most recently updated first. Asked
 * for as an agent's query, the list stopped at 50 of the 94 there were, and
 * the older ones were never ranked by keyword; the scope rule is applied here
 * instead.
 */
export async function visibleGuidelines(kb: KnowledgeBase, visibleTo?: ScopeVisibility): Promise<Guideline[]> {
  const visible = scopeFilter({ visibleTo });
  return (await kb.query({ type: GUIDELINE_TYPE, includeAllScopes: true, limit: ALL_GUIDELINES }))
    .filter(visible)
    .map(toGuideline);
}

/** A task's guideline before its project's, a project's before a global one. */
const SCOPE_RANK: Record<KnowledgeScope, number> = { task: 0, project: 1, global: 2 };

/**
 * The guidelines this session can see that best match `keywords`: semantic
 * search on the keywords, merged with a keyword ranking of the visible set.
 * Without keywords, the most recent ones. `guidelines` saves fetching the
 * visible set again when the caller has it; `relevance`, when given, is
 * filled with the semantic relevance of each guideline the search found.
 *
 * Equal keyword scores go to the narrower scope first: 83% of the guidelines
 * attached up to 2026-11-19 were global, and a tie with a project's own
 * guideline was settled by search order alone.
 */
export async function findGuidelines(
  kb: KnowledgeBase,
  keywords: string[],
  options: { visibleTo?: ScopeVisibility; limit?: number; guidelines?: Guideline[]; relevance?: Map<string, number> } = {},
): Promise<Guideline[]> {
  const limit = options.limit ?? GUIDELINE_SEARCH_LIMIT;
  const visibleTo = options.visibleTo ?? guidelineVisibility();
  const all = options.guidelines ?? (await visibleGuidelines(kb, visibleTo));
  const allowed = new Set(all.map((g) => g.id));
  if (keywords.length === 0) return all.slice(0, limit);
  const relevance = options.relevance ?? new Map<string, number>();
  const semantic: Guideline[] = [];
  try {
    // Floored here, not with `minRelevance`: a gated search widens to as many
    // as 800 rows to find enough guidelines among the claims — four engine
    // calls on every delegation instead of one.
    const near = await kb.query({ type: GUIDELINE_TYPE, visibleTo, text: keywords.join(' '), limit });
    for (const entry of near) {
      if (!allowed.has(entry.id)) continue;
      if (entry.relevance !== undefined && entry.relevance < GUIDELINE_MIN_RELEVANCE) continue;
      relevance.set(entry.id, entry.relevance ?? 0);
      semantic.push(toGuideline(entry));
    }
  } catch {
    // Keyword ranking alone still answers.
  }
  const scores = new Map(all.map((g) => [g.id, keywordScore(g, keywords)]));
  const ranked = all
    .map((g) => ({ g, score: scores.get(g.id)! }))
    .filter(({ score }) => score > 0)
    .sort((a, b) =>
      b.score - a.score ||
      SCOPE_RANK[a.g.scope] - SCOPE_RANK[b.g.scope] ||
      (relevance.get(b.g.id) ?? 0) - (relevance.get(a.g.id) ?? 0))
    .map(({ g }) => g);
  const merged = new Map<string, Guideline>();
  // Interleave, so neither ranking crowds the other out of a short list.
  for (let i = 0; i < ranked.length || i < semantic.length; i++) {
    for (const g of [ranked[i], semantic[i]]) if (g) merged.set(g.id, g);
  }
  const byScore = new Map<number, Guideline[]>();
  const order = [...merged.values()];
  for (const g of order) {
    const score = scores.get(g.id)!;
    const ties = byScore.get(score) ?? [];
    ties.push(g);
    byScore.set(score, ties);
  }
  // Keep the interleaving of scores, but resolve ties before the result is capped.
  for (const ties of byScore.values()) ties.sort((a, b) => SCOPE_RANK[a.scope] - SCOPE_RANK[b.scope]).reverse();
  return order.slice(0, limit).map((g) => byScore.get(scores.get(g.id)!)!.pop()!);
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
    // 88 were added in two weeks, after 77 searches, and near-synonyms were
    // appended to the same delegations 40–58 times (kb-analysis F8, B7).
    description:
      'Record a guideline: a standing instruction for one kind of delegated work, appended automatically to every ' +
      'later delegation it fits (e.g. "in an optimization run, test only the kernels the change touches"). Rare: ' +
      'only for a rule whose absence has cost real time at least twice. One imperative sentence. Run ' +
      'guideline_search first; if a guideline already says it, refine that one with kb_update instead. A rule ' +
      'that holds only inside one project (its checkout, fork or task package) belongs in that project\'s scope; ' +
      'global is for rules that hold wherever the work is done. Not for facts (kb_add) or for what happened ' +
      '(activity_log).',
    parameters: [
      { name: 'guideline', type: 'string', description: 'The instruction itself: one imperative sentence, with its condition (when it does not apply).', required: true },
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
      const where = writeScope(args.scope);
      checkClaimContent(guideline);
      checkGlobalFields(where.scope, title, guideline, str(args.why), str(args.applies_to), str(args.area));
      const added = await addGuideline(kb, {
        ...where,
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
      'delegated work. Run it before guideline_add; the rule is often already there. There is no need to search ' +
      'before delegating: matching guidelines are added to a delegation automatically.',
    parameters: [
      { name: 'keywords', type: 'string', description: 'Comma-separated keywords for the kind of work. Omit to list the most recent.', required: false },
      { name: 'limit', type: 'number', description: `At most this many (default ${GUIDELINE_SEARCH_LIMIT}, max 50).`, required: false },
    ],
    executor: withBase(async (kb, args) => {
      const limit = Math.min(50, Math.max(1, Number(args.limit) || GUIDELINE_SEARCH_LIMIT));
      const found = await findGuidelines(kb, list(args.keywords), { limit });
      return ok({ count: found.length, guidelines: found });
    }),
  };

  return [guidelineAdd, guidelineSearch];
}
