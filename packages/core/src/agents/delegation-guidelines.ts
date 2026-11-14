/**
 * Guidelines on every delegation. Before a subagent or coding agent is handed
 * its assignment, the delegating agent's own model
 *   1. extracts keywords from the instruction,
 *   2. those search the guidelines the session can see (global, its project,
 *      its task),
 *   3. the same model picks the ones that actually apply,
 * and they are appended to the instruction under a heading of their own. The
 * same keywords then search the knowledge base, and up to three entries close
 * to the assignment go after them as "Relevant knowledge", with no further
 * model call. The run's log says which guidelines were added (or that none
 * fit). Without a model at hand (a CLI run, a test), keywords and relevance
 * fall back to word matching.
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
import { entryPath, summariseEntry } from '../plugins/builtin/knowledge-base/index.js';
import {
  openKnowledgeBase,
  RECORD_TYPE,
  type KnowledgeBase,
  type KnowledgeEntry,
  type ScopeVisibility,
} from '../services/knowledge/index.js';

export interface GuidedInstruction {
  /** The instruction, with the chosen guidelines and relevant knowledge appended when any fit. */
  instruction: string;
  applied: Array<Pick<Guideline, 'id' | 'title' | 'scope'>>;
  keywords: string[];
  /** For the run's log; absent when there were no guidelines to consider. */
  note?: string;
  /** The knowledge-base entries appended under "Relevant knowledge"; absent when there were none. */
  knowledge?: Array<{ id: string; title: string; relevance: number }>;
}

/** The external coding agents a delegation can go to. */
export type DelegateProvider = 'claude-code' | 'codex';

export interface DelegationOptions {
  /**
   * The coding agent the assignment goes to. A guideline whose keywords name
   * only the other one is left out; without a provider (a persona subagent,
   * on our own executor) nothing is.
   */
  provider?: DelegateProvider;
}

/** The least relevance an entry needs to be put before a delegate unasked: a strong match, as kb_query marks it. */
export const KNOWLEDGE_BRIEFING_RELEVANCE = 0.8;
/** Entries a delegation's knowledge briefing lists, at most. */
export const KNOWLEDGE_BRIEFING_ENTRIES = 3;
/** The whole "Relevant knowledge" section, separator included, at most (characters). */
export const KNOWLEDGE_BRIEFING_CHARS = 1_200;
const BRIEFING_TITLE_CHARS = 120;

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

function decisionKey(
  instruction: string,
  visibleTo: ScopeVisibility | undefined,
  guidelines: Guideline[],
  provider: DelegateProvider | undefined,
): string {
  // A guideline added or corrected mid-run has a new id, so it is a new decision.
  const ids = guidelines.map((g) => g.id).sort().join(',');
  return createHash('sha256')
    .update(`${provider ?? ''}\0${visibleTo?.projectId ?? ''}|${visibleTo?.taskId ?? ''}\0${ids}\0${instruction}`)
    .digest('hex');
}

/** The coding agents a guideline's applies-to keywords can name. */
const PROVIDER_KEYWORDS: Array<[DelegateProvider, RegExp]> = [
  ['claude-code', /\bclaude[\s_-]?code\b/],
  ['codex', /\bcodex\b/],
];

/**
 * Whether a guideline may go to a delegate on `provider`: not when its
 * keywords name a coding agent and that one is not among them. The Claude
 * Code absolute-paths guideline reached 15 Codex runs and none of the 63
 * Claude Code runs in the week to 2026-11-01.
 */
export function suitsProvider(g: Pick<Guideline, 'appliesTo'>, provider: DelegateProvider | undefined): boolean {
  if (!provider) return true;
  const named = new Set(
    PROVIDER_KEYWORDS.filter(([, pattern]) => g.appliesTo.some((keyword) => pattern.test(keyword))).map(([p]) => p),
  );
  return named.size === 0 || named.has(provider);
}

/**
 * What a keyword answer cannot contain: tool-call markup (Anthropic's,
 * DeepSeek's DSML, `<|…|>` tokens), code, JSON, shell pipes. 24 delegations
 * in the week to 2026-11-01 took such an answer for keywords and chose
 * guidelines from it.
 */
const KEYWORD_MARKUP = [/antml:/i, /<\s*\/?\s*(?:function|invoke|parameter|tool)/i, /```/, /\{\s*"/, /[|｜]/, /<\/?[a-z][\w:.-]*(?:\s[^<>]*)?>/i];
/** A keyword is a short phrase; an item longer than this, or one ending a sentence, is prose. */
const MAX_KEYWORD_WORDS = 4;

/** The keywords in a model's answer; [] when it is markup or prose rather than a list, so word matching takes over. */
export function parseKeywords(answer: string): string[] {
  const text = answer.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (KEYWORD_MARKUP.some((pattern) => pattern.test(text))) return [];
  const items = text
    .replace(/^keywords?\s*:\s*/i, '')
    .split(/[,\n;]+/)
    .map((k) => k.replace(/^[\s\-*\d.)]+/, '').replace(/["'`]/g, '').trim())
    .filter(Boolean);
  // A list may end with a full stop; a lone item that does is a sentence.
  if (items.length > 1) items[items.length - 1] = items[items.length - 1].replace(/\.$/, '');
  if (items.some((k) => k.split(/\s+/).length > MAX_KEYWORD_WORDS || /[.!?:]$/.test(k))) return [];
  const keywords = items.map((k) => k.toLowerCase()).filter((k) => k.length > 1 && k.length <= 60);
  return [...new Set(keywords)].slice(0, MAX_KEYWORDS);
}

/**
 * The guideline numbers (1-based) a relevance answer picks: [] for "none",
 * undefined when its first line is not a list of numbers naming a candidate.
 * Digits anywhere in the reply used to count, so prose or markup chose
 * guidelines at random.
 */
export function parseChoice(answer: string, count: number): number[] | undefined {
  const text = answer.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  if (/^none\b/i.test(text)) return [];
  const first = text.split('\n').map((line) => line.trim()).find(Boolean) ?? '';
  const list = first
    .replace(/^[[(]\s*/, '')
    .replace(/\s*[\])]?\s*\.?$/, '')
    .replace(/\band\b|&/gi, ',');
  if (!/^\d+(?:[\s,]+\d+)*$/.test(list)) return undefined;
  const picked = (list.match(/\d+/g) ?? []).map(Number).filter((n) => n >= 1 && n <= count);
  return picked.length > 0 ? [...new Set(picked)] : undefined;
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

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/**
 * The "Relevant knowledge" section: one line per entry (id first, so a cut
 * never takes it), sized so the whole section stays within
 * KNOWLEDGE_BRIEFING_CHARS. Most delegations go to Claude Code or Codex,
 * which reach the base through the `syndatis_knowledge` MCP server.
 */
function knowledgeSection(entries: KnowledgeEntry[]): string {
  const head =
    '\n\n---\n## Relevant knowledge\n' +
    'Entries in the shared knowledge base that match this assignment\'s keywords. They are unverified claims until ' +
    'read: before relying on one, read it with `kb_get` (its `id`; `ids` takes several), a tool of the ' +
    '`syndatis_knowledge` MCP server for a coding agent. If one turns out wrong, `kb_update` it with the reason.\n\n';
  const each = Math.floor((KNOWLEDGE_BRIEFING_CHARS - head.length - (entries.length - 1)) / entries.length);
  const lines = entries.map((e) => {
    const where = e.type === RECORD_TYPE ? `${entryPath(e)}, a record of ${e.updatedAt.slice(0, 10)}` : entryPath(e);
    return clip(`- \`${e.id}\` ${clip(e.title, BRIEFING_TITLE_CHARS)} (${where}): ${String(summariseEntry(e, 'brief').excerpt)}`, each);
  });
  return head + lines.join('\n');
}

/**
 * The instruction with the knowledge-base entries closest to it appended,
 * found by the keywords already extracted for the guidelines: one search, no
 * model call. Only strong matches, and never a guideline already listed. A
 * base that fails, or answers by word overlap (no relevance to hold it to),
 * leaves the instruction as it was.
 */
async function withKnowledge(
  guided: GuidedInstruction,
  kb: KnowledgeBase,
  visibleTo: ScopeVisibility | undefined,
): Promise<GuidedInstruction> {
  if (guided.keywords.length === 0) return guided;
  let found: KnowledgeEntry[];
  try {
    found = await kb.query({
      text: guided.keywords.join(' '),
      visibleTo,
      includeRecords: true,
      minRelevance: KNOWLEDGE_BRIEFING_RELEVANCE,
      limit: KNOWLEDGE_BRIEFING_ENTRIES,
    });
  } catch {
    return guided;
  }
  const listed = new Set(guided.applied.map((g) => g.id));
  const entries = found
    .filter((e) => e.relevance !== undefined && e.relevance >= KNOWLEDGE_BRIEFING_RELEVANCE && !listed.has(e.id))
    .slice(0, KNOWLEDGE_BRIEFING_ENTRIES);
  if (entries.length === 0) return guided;
  return {
    ...guided,
    instruction: guided.instruction + knowledgeSection(entries),
    knowledge: entries.map((e) => ({ id: e.id, title: e.title, relevance: e.relevance! })),
  };
}

function scopeLabel(g: Guideline): string {
  return g.scope === 'global' ? 'global' : `${g.scope} ${g.scopeId ?? ''}`.trim();
}

/** How the guidelines were picked, for the run's log: by the model, or by keyword matching and why. */
function howChosen(
  byModel: boolean,
  keywordAnswer: string | undefined,
  picked: number[] | undefined,
  choiceAnswer: string | undefined,
): string {
  if (byModel && picked) return 'chosen by the delegating model';
  if (keywordAnswer === undefined && choiceAnswer === undefined) return 'matched by keywords (no model available)';
  const why = [
    ...(byModel ? [] : [`its keyword answer was ${keywordAnswer === undefined ? 'missing' : 'unusable'}`]),
    ...(picked ? [] : [`its choice was ${choiceAnswer === undefined ? 'missing' : 'unusable'}`]),
  ];
  return [picked ? 'chosen by the delegating model' : 'matched by keywords', ...why].join('; ');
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
 * The instruction with the guidelines that fit it, and the knowledge-base
 * entries closest to it, appended, and a note for the run's log. `open`
 * stands in for the knowledge base in tests.
 */
export async function withGuidelines(
  instruction: string,
  host: SubagentHost | undefined,
  open: () => Promise<{ kb?: KnowledgeBase; error?: string }> = openKnowledgeBase,
  options: DelegationOptions = {},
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
    const visible = (await visibleGuidelines(kb, visibleTo)).filter((g) => suitsProvider(g, options.provider));
    // No model calls when there is nothing to choose from.
    if (visible.length === 0) return withKnowledge(unchanged(undefined, instructionTerms(instruction, [])), kb, visibleTo);

    let seen: Map<string, GuidedInstruction> | undefined;
    if (host) {
      seen = decisions.get(host);
      if (!seen) decisions.set(host, (seen = new Map()));
    }
    const key = decisionKey(instruction, visibleTo, visible, options.provider);
    const reused = seen?.get(key);
    if (reused) {
      return reused.note ? { ...reused, note: `${reused.note} (Decided earlier in this run for the same assignment.)` } : reused;
    }
    const { guided, reusable } = await choose(instruction, host, kb, visibleTo, visible, unchanged);
    const briefed = await withKnowledge(guided, kb, visibleTo);
    if (reusable) seen?.set(key, briefed);
    return briefed;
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
  const picked = choiceAnswer !== undefined ? parseChoice(choiceAnswer, candidates.length) : undefined;
  const chosen = picked !== undefined
    ? picked.map((n) => candidates[n - 1])
    // Without a usable answer from the model: the ones whose own keywords the assignment names.
    : candidates.filter((g) => keywordScore(g, keywords) >= 2);
  const byModelThroughout = byModel && picked !== undefined;
  // A model that failed this time may answer the next: only its own decisions are kept.
  const reusable = byModelThroughout || !host?.askModel;
  const how = howChosen(byModel, keywordAnswer, picked, choiceAnswer);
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
