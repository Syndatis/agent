/**
 * Guidelines on every delegation. Before a subagent or coding agent is handed
 * its assignment, the delegating agent's own model
 *   1. extracts keywords from the instruction,
 *   2. those search the guidelines the session can see (global, its project,
 *      its task),
 *   3. the same model picks the ones that actually apply,
 * and they are appended to the instruction under a heading of their own. The
 * run's log says which were added (or that none fit). Without a model at hand
 * (a CLI run, a test), keywords and relevance fall back to word matching.
 *
 * Nothing here stops a delegation: a base that is off or unreachable, a model
 * call that fails, an answer that does not parse — each leaves the
 * instruction as it was (a failure past the base is noted in the log).
 *
 * Both model calls are skipped when no guideline comes close to the
 * assignment's own words (PREFILTER_MIN_SCORE), and a decision is reused for
 * the same assignment within one run. They cost ~1,070 model calls in two
 * weeks, and the answer was "none" for 156 of 535 delegations (kb-analysis F8).
 */
import { createHash } from 'node:crypto';

import type { SubagentHost } from '../lib/subagent-host.js';
import {
  findGuidelines,
  guidelineVisibility,
  keywordScore,
  visibleGuidelines,
  type Guideline,
} from '../plugins/builtin/knowledge-base/guidelines.js';
import { openKnowledgeBase, type KnowledgeBase, type ScopeVisibility } from '../services/knowledge/index.js';

export interface GuidedInstruction {
  /** The instruction, with the chosen guidelines appended when any fit. */
  instruction: string;
  applied: Array<Pick<Guideline, 'id' | 'title' | 'scope'>>;
  keywords: string[];
  /** For the run's log; absent when there were no guidelines to consider. */
  note?: string;
}

/** The longest stretch of an instruction shown to the model when choosing. */
const INSTRUCTION_EXCERPT = 6_000;
/** Room for a reasoning model's thinking before its short answer. */
const ANSWER_TOKENS = 4_000;
const MAX_KEYWORDS = 10;
/** The most guidelines put before the model to choose from (it was 12, always full). */
const MAX_CANDIDATES = 6;

/**
 * Below this, no model is asked at all. keywordScore gives 2 for each of a
 * guideline's applies-to keywords the assignment names and 1 for each other
 * word they share. One named keyword is not enough: tags like `llama.cpp`,
 * `testing` or `gpu` name the workspace's whole subject. Replaying 448
 * delegations of 2026-10-10..24, a bar of 2 would have skipped 2 of them; at 4
 * (two named keywords, or one and two shared words) it skips 44, of which the
 * model had answered "none" for 37, and the other 7 lose 11 of ~1,100
 * attached guidelines.
 */
export const PREFILTER_MIN_SCORE = 4;

/**
 * Decisions made in this run, by assignment. Keyed by the host, which lives
 * as long as the turn or subagent run that published it.
 */
const decisions = new WeakMap<SubagentHost, Map<string, GuidedInstruction>>();

const KEYWORDS_SYSTEM =
  'You read an assignment that one agent is about to delegate to another, and name the kinds of work it involves, ' +
  'as search keywords for a library of standing guidelines. Reply with 3 to 10 lowercase keywords or short phrases, ' +
  'comma-separated, and nothing else: the activities (profiling, optimization, benchmarking, debugging, refactoring, ' +
  'testing, code review…), the technologies and tools (llama.cpp, test-backend-ops, rocprof, cuda kernel, npu…) and ' +
  'the deliverable (design, implementation, report…).';

// Strict on purpose: asked whether "the work it describes is part of the
// assignment", a model gave a UI implementation two optimization guidelines
// (one about reusing oracle logits) because its brief mentioned tests.
const RELEVANCE_SYSTEM =
  'You decide which standing guidelines apply to an assignment that is about to be delegated. A guideline applies ' +
  'only when the assignment IS the kind of work the guideline is for: its area and its "applies to" keywords describe ' +
  'what the assignment mainly does. A passing mention is not enough: an optimization guideline does not apply to a UI ' +
  'or feature implementation just because that also runs tests. When in doubt, leave it out. Reply with the numbers ' +
  "of the guidelines that apply, comma-separated (e.g. '1, 3'), or 'none', and nothing else.";

const STOP_WORDS = new Set(
  ('the and for with that this from into your you are not but all any can its was were will would should could have has ' +
    'had been then than them they their there what when where which while who how use using used run runs make each ' +
    'only also more most must just like such other into out off our over per via about after before between under').split(' '),
);

function excerpt(text: string): string {
  if (text.length <= INSTRUCTION_EXCERPT) return text;
  const half = INSTRUCTION_EXCERPT / 2;
  return `${text.slice(0, half)}\n[…]\n${text.slice(-half)}`;
}

/** Keywords by word frequency, when no model can be asked. */
export function fallbackKeywords(instruction: string): string[] {
  const counts = new Map<string, number>();
  for (const w of instruction.toLowerCase().match(/[a-z][a-z0-9_+.-]{3,}/g) ?? []) {
    if (!STOP_WORDS.has(w)) counts.set(w, (counts.get(w) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_KEYWORDS).map(([w]) => w);
}

function names(text: string, term: string): boolean {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(text);
}

/**
 * The assignment's own terms, to judge without a model whether any guideline
 * is worth asking about: its most frequent words, plus each applies-to keyword
 * of the given guidelines that it names.
 */
export function instructionTerms(instruction: string, guidelines: Guideline[]): string[] {
  const text = instruction.toLowerCase();
  const named = new Set<string>();
  for (const g of guidelines) {
    for (const keyword of g.appliesTo) if (names(text, keyword)) named.add(keyword);
  }
  return [...new Set([...fallbackKeywords(instruction), ...named])];
}

function decisionKey(instruction: string, visibleTo: ScopeVisibility | undefined, guidelines: Guideline[]): string {
  // A guideline added or corrected mid-run has a new id, so it is a new decision.
  const ids = guidelines.map((g) => g.id).sort().join(',');
  return createHash('sha256')
    .update(`${visibleTo?.projectId ?? ''}|${visibleTo?.taskId ?? ''}\0${ids}\0${instruction}`)
    .digest('hex');
}

export function parseKeywords(answer: string): string[] {
  const items = answer
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .split(/[,\n;]+/)
    .map((k) => k.replace(/^[\s\-*\d.)]+/, '').replace(/["'`]/g, '').trim().toLowerCase())
    .filter((k) => k.length > 1 && k.length <= 60);
  return [...new Set(items)].slice(0, MAX_KEYWORDS);
}

/** The guideline numbers (1-based) in a relevance answer; [] for "none" or nothing usable. */
export function parseChoice(answer: string, count: number): number[] {
  const text = answer.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (/^none\b/i.test(text)) return [];
  const picked = (text.match(/\d+/g) ?? []).map(Number).filter((n) => n >= 1 && n <= count);
  return [...new Set(picked)];
}

function section(chosen: Guideline[]): string {
  const lines = chosen.map((g, i) => `${i + 1}. **${g.title}** — ${g.guideline}`);
  return (
    '\n\n---\n## Guidelines for this assignment\n' +
    'Standing guidelines from the knowledge base, added because they fit this assignment. Follow them unless the ' +
    'assignment above says otherwise.\n\n' +
    lines.join('\n')
  );
}

function scopeLabel(g: Guideline): string {
  return g.scope === 'global' ? 'global' : `${g.scope} ${g.scopeId ?? ''}`.trim();
}

async function ask(host: SubagentHost | undefined, system: string, user: string): Promise<string | undefined> {
  if (!host?.askModel) return undefined;
  try {
    const answer = await host.askModel(system, user, ANSWER_TOKENS);
    return answer?.trim() ? answer : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The instruction with the guidelines that fit it appended, and a note for
 * the run's log. `open` stands in for the knowledge base in tests.
 */
export async function withGuidelines(
  instruction: string,
  host: SubagentHost | undefined,
  open: () => Promise<{ kb?: KnowledgeBase; error?: string }> = openKnowledgeBase,
): Promise<GuidedInstruction> {
  const unchanged = (note?: string, keywords: string[] = []): GuidedInstruction => ({
    instruction,
    applied: [],
    keywords,
    ...(note ? { note } : {}),
  });
  try {
    const { kb } = await open();
    // Off or unreachable: the knowledge tools already say so; not a notice on every delegation.
    if (!kb) return unchanged();
    const visibleTo = guidelineVisibility();
    const visible = await visibleGuidelines(kb, visibleTo);
    // No model calls when there is nothing to choose from.
    if (visible.length === 0) return unchanged();

    let seen: Map<string, GuidedInstruction> | undefined;
    if (host) {
      seen = decisions.get(host);
      if (!seen) decisions.set(host, (seen = new Map()));
    }
    const key = decisionKey(instruction, visibleTo, visible);
    const reused = seen?.get(key);
    if (reused) {
      return reused.note ? { ...reused, note: `${reused.note} (Decided earlier in this run for the same assignment.)` } : reused;
    }
    const { guided, reusable } = await choose(instruction, host, kb, visibleTo, visible, unchanged);
    if (reusable) seen?.set(key, guided);
    return guided;
  } catch (err) {
    return unchanged(`Guidelines not checked: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function choose(
  instruction: string,
  host: SubagentHost | undefined,
  kb: KnowledgeBase,
  visibleTo: ScopeVisibility | undefined,
  visible: Guideline[],
  unchanged: (note?: string, keywords?: string[]) => GuidedInstruction,
): Promise<{ guided: GuidedInstruction; reusable: boolean }> {
  // Without a model there is no call to save, and keyword matching decides anyway.
  if (host?.askModel) {
    const terms = instructionTerms(instruction, visible);
    const best = Math.max(0, ...visible.map((g) => keywordScore(g, terms)));
    if (best < PREFILTER_MIN_SCORE) {
      const note =
        `No guidelines considered: none comes close enough to this assignment's own words to ask the model ` +
        `(best keyword score ${best}, ${PREFILTER_MIN_SCORE} needed; ${visible.length} on file).`;
      return { guided: unchanged(note, terms), reusable: true };
    }
  }

  const keywordAnswer = await ask(host, KEYWORDS_SYSTEM, excerpt(instruction));
  const parsed = keywordAnswer ? parseKeywords(keywordAnswer) : [];
  const byModel = parsed.length > 0;
  const keywords = byModel ? parsed : fallbackKeywords(instruction);

  const candidates = await findGuidelines(kb, keywords, { visibleTo, limit: MAX_CANDIDATES, guidelines: visible });
  if (candidates.length === 0) {
    const note = `No guidelines matched this assignment (keywords: ${keywords.join(', ')}).`;
    return { guided: unchanged(note, keywords), reusable: byModel || !host?.askModel };
  }

  const listing = candidates
    .map((g, i) => `${i + 1}. ${g.title} [area: ${g.area}; applies to: ${g.appliesTo.join(', ')}]\n   ${g.guideline}`)
    .join('\n');
  const choiceAnswer = await ask(host, RELEVANCE_SYSTEM, `Assignment:\n${excerpt(instruction)}\n\nGuidelines:\n${listing}`);
  const chosen = choiceAnswer !== undefined
    ? parseChoice(choiceAnswer, candidates.length).map((n) => candidates[n - 1])
    // Without the model: the ones whose own keywords the assignment names.
    : candidates.filter((g) => keywordScore(g, keywords) >= 2);
  const byModelThroughout = byModel && choiceAnswer !== undefined;
  // A model that failed this time may answer the next: only its own decisions are kept.
  const reusable = byModelThroughout || !host?.askModel;
  const how = byModelThroughout ? 'chosen by the delegating model' : 'matched by keywords (no model available)';
  if (chosen.length === 0) {
    const note = `No guidelines apply to this assignment (${candidates.length} considered; keywords: ${keywords.join(', ')}).`;
    return { guided: unchanged(note, keywords), reusable };
  }
  return {
    guided: {
      instruction: instruction + section(chosen),
      applied: chosen.map((g) => ({ id: g.id, title: g.title, scope: g.scope })),
      keywords,
      note:
        `Added ${chosen.length} guideline${chosen.length === 1 ? '' : 's'} from the knowledge base to this assignment ` +
        `(${how}; keywords: ${keywords.join(', ')}): ${chosen.map((g) => `${g.title} (${scopeLabel(g)})`).join('; ')}.`,
    },
    reusable,
  };
}
