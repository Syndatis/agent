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
 *
 * Measured again on 2026-11-19 (1,915 decisions): a choice the model did not
 * give became every candidate sharing two words with the assignment, up to
 * six, in 20% of the selections that attached anything, and 47% of the choice
 * calls answered "none" after being shown a list built from one shared word.
 * So keywords that match most guidelines are dropped before ranking
 * (pruneKeywords), the choice is not asked when no candidate is close
 * (CHOICE_MIN_SCORE / CHOICE_MIN_RELEVANCE), a failed choice is asked once more
 * unless it timed out, and without a choice at most FALLBACK_MAX guidelines
 * naming FALLBACK_MIN_NAMED of the keywords among their own are taken.
 */
import { createHash } from 'node:crypto';

import type { SubagentHost, SubagentNotice } from '../lib/subagent-host.js';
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
  /** Set when no model judged the guidelines and keyword matching chose them; the note says why. */
  fallback?: true;
}

export function guidelineNotice(guided: GuidedInstruction): SubagentNotice | undefined {
  if (!guided.note) return undefined;
  return { message: guided.note, ...(guided.fallback ? { level: 'warning' } : {}) };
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

/**
 * What every assignment must carry, said in the `instruction` parameter of
 * each delegation tool (run_subagent, run_subagents, run_coding_agent,
 * coding_agent_start). Only the orchestrator persona was told this; every
 * other agent read "be specific". 41% of 1,950 recorded assignments to
 * 2026-11-19 repeated a standing rule the delegate already gets, while
 * instructions from the conversation, which it never sees, have to be passed on.
 */
export const ASSIGNMENT_CHECKLIST =
  'Write it for a reader who has seen none of your conversation. Include: the goal and what done looks like; ' +
  'the paths, commits or ids it needs (absolute paths); the instructions the user gave in this conversation ' +
  "that bind the work (e.g. do not commit), since the delegate cannot see them (the user's standing rules " +
  'reach it already, so do not repeat those); how to check the result (the command, test or measurement); ' +
  'and what the report must contain.';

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
 * After the keyword call: the choice is asked only when some candidate scores
 * this much against the model's keywords (one applies-to keyword named, or two
 * shared words), or the semantic search found one at CHOICE_MIN_RELEVANCE.
 * A list ranked in on one shared word is answered "none" (2026-11-19: 678 of
 * the 834 "none" answers were given a full list of six).
 */
export const CHOICE_MIN_SCORE = 2;
/** The base's own floor for a strong answer to a question (kb_query). */
export const CHOICE_MIN_RELEVANCE = 0.74;
export const GUIDELINE_ASK_TIMEOUT_MS = 30_000;

/**
 * Without a usable choice, keyword matching takes at most FALLBACK_MAX
 * candidates, and only ones naming FALLBACK_MIN_NAMED of the assignment's
 * keywords among their own applies-to keywords. It took every candidate
 * sharing two words, up to six: 63 delegations on 2026-11-17/18 were handed
 * six guidelines that way. Replayed on the 1,532 decisions the model made to
 * 2026-11-19, that rule picked 8,627 guidelines and the model had chosen 11%
 * of them; one named keyword (cap 2): 2,134 and 17%; two named keywords
 * (cap 2): 426 and 40%. A single named keyword is too often the workspace's
 * whole subject (benchmark, verification, report).
 */
export const FALLBACK_MAX = 2;
export const FALLBACK_MIN_NAMED = 2;

/**
 * A keyword matching more than this share of the visible guidelines ranks
 * nearly all of them and tells none apart ("report", "write", "path"); it is
 * dropped before ranking when enough other keywords remain.
 */
export const PRUNE_SHARE = 0.4;
const PRUNE_MIN_GUIDELINES = 6;
/** Pruning never leaves fewer keywords than this. */
export const PRUNE_KEEP = 3;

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
  for (const token of instruction.toLowerCase().match(/[a-z][a-z0-9_+.-]{3,}/g) ?? []) {
    // A word ending a sentence is the word: "test-backend-ops." never equals an applies-to keyword.
    const w = token.replace(/[.-]+$/, '');
    if (w.length > 3 && !STOP_WORDS.has(w)) counts.set(w, (counts.get(w) ?? 0) + 1);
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

/**
 * The keywords worth ranking guidelines by: those matching more than
 * PRUNE_SHARE of `visible` are dropped, but never below PRUNE_KEEP (the least
 * common of the dropped ones go back). Order is kept.
 */
export function pruneKeywords(keywords: string[], visible: Guideline[]): { kept: string[]; dropped: string[] } {
  if (visible.length < PRUNE_MIN_GUIDELINES || keywords.length <= PRUNE_KEEP) return { kept: keywords, dropped: [] };
  const matches = new Map(keywords.map((k) => [k, visible.filter((g) => keywordScore(g, [k]) > 0).length]));
  const keep = new Set(keywords.filter((k) => matches.get(k)! <= visible.length * PRUNE_SHARE));
  const rarestFirst = [...keywords].sort((a, b) => matches.get(a)! - matches.get(b)!);
  // A catalogue about one subject can have no rare match. Let relevance decide in that case.
  if (![...keep].some((k) => matches.get(k)! > 0)) {
    for (const k of rarestFirst.filter((k) => matches.get(k)! > 0).slice(0, PRUNE_KEEP)) keep.add(k);
  }
  for (const k of rarestFirst) {
    if (keep.size >= PRUNE_KEEP) break;
    keep.add(k);
  }
  return { kept: keywords.filter((k) => keep.has(k)), dropped: keywords.filter((k) => !keep.has(k)) };
}

/**
 * What keyword matching takes when no model chose: at most FALLBACK_MAX
 * candidates naming at least FALLBACK_MIN_NAMED of `keywords` among their own
 * applies-to keywords, those naming the most first. None qualifies means none.
 */
export function fallbackChoice(candidates: Guideline[], keywords: string[]): Guideline[] {
  const asked = new Set(keywords.map((k) => k.toLowerCase()));
  return candidates
    .map((g, i) => ({ g, i, named: g.appliesTo.filter((k) => asked.has(k)).length, score: keywordScore(g, keywords) }))
    .filter(({ named }) => named >= FALLBACK_MIN_NAMED)
    .sort((a, b) => b.named - a.named || b.score - a.score || a.i - b.i)
    .slice(0, FALLBACK_MAX)
    .map(({ g }) => g);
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
    'Standing guidelines from the knowledge base for this work. The assignment takes precedence over the guidelines. ' +
    "The user's rules outrank both.\n\n" +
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
    'Shared knowledge entries that match this assignment. Read the full entry with `kb_get` before relying on it ' +
    '(`ids` takes several). Coding agents can find the tool on the `syndatis_knowledge` MCP server. If an entry ' +
    "turns out wrong, use `kb_update` with the reason. Treat entries as evidence. The user's rules and the assignment take precedence.\n\n";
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

/** One question to the model: its answer, or why there is none. */
interface Asked {
  answer?: string;
  /** "timed out", "came back empty", "failed (…)". */
  failure?: string;
  timedOut?: boolean;
}

/** What became of a question, for the run's log: "timed out", "was unusable"… */
function outcome(asked: Asked | undefined, attempts = 1): string {
  const what = asked?.answer !== undefined ? 'was unusable' : asked?.failure ?? 'was missing';
  return attempts > 1 ? `${what} (asked ${attempts} times)` : what;
}

/** How the guidelines were picked, for the run's log: by the model, or by keyword matching and why. */
function howChosen(
  byModel: boolean,
  keywordAsk: Asked | undefined,
  picked: number[] | undefined,
  choiceAsk: Asked | undefined,
  choiceAttempts: number,
): string {
  if (byModel && picked) return 'chosen by the delegating model';
  if (keywordAsk === undefined && choiceAsk === undefined) return 'matched by keywords (no model available)';
  const why = [
    ...(byModel ? [] : [`its keyword answer ${outcome(keywordAsk)}`]),
    ...(picked ? [] : [`its choice ${outcome(choiceAsk, choiceAttempts)}`]),
  ];
  return [picked ? 'chosen by the delegating model' : 'matched by keywords', ...why].join('; ');
}

async function ask(host: SubagentHost | undefined, system: string, user: string,
  budgetMs = GUIDELINE_ASK_TIMEOUT_MS): Promise<Asked | undefined> {
  if (!host?.askModel) return undefined;
  if (budgetMs <= 0) return { failure: 'timed out', timedOut: true };
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = new DOMException('Guideline question timed out', 'TimeoutError');
      reject(error);
      controller.abort(error);
    }, budgetMs);
  });
  try {
    const answer = await Promise.race([host.askModel(system, user, ANSWER_TOKENS, controller.signal), deadline]);
    return answer?.trim() ? { answer } : { failure: 'came back empty' };
  } catch (err) {
    if (err instanceof Error && err.name === 'TimeoutError') return { failure: 'timed out', timedOut: true };
    return { failure: `failed (${clip(err instanceof Error ? err.message : String(err), 120)})` };
  } finally {
    clearTimeout(timer);
  }
}

/** The keywords as the log shows them: those ranked by, then those dropped as too common. */
function keywordList(kept: string[], dropped: string[]): string {
  return `keywords: ${kept.join(', ')}${dropped.length ? `; too common to rank by: ${dropped.join(', ')}` : ''}`;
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
    const counted = pruneKeywords(terms, visible).kept;
    const best = Math.max(0, ...visible.map((g) => keywordScore(g, counted)));
    if (best < PREFILTER_MIN_SCORE) {
      const note =
        `No guidelines considered: none comes close enough to this assignment's own words to ask the model ` +
        `(best keyword score ${best}, ${PREFILTER_MIN_SCORE} needed; ${visible.length} on file).`;
      return { guided: unchanged(note, terms), reusable: true };
    }
  }

  const keywordAsk = await ask(host, KEYWORDS_SYSTEM, excerpt(instruction));
  const parsed = keywordAsk?.answer ? parseKeywords(keywordAsk.answer) : [];
  const byModel = parsed.length > 0;
  const keywords = byModel ? parsed : instructionTerms(instruction, visible);
  // Ranked by the keywords that tell guidelines apart; the knowledge briefing still gets them all.
  const { kept: ranking, dropped } = pruneKeywords(keywords, visible);
  const listed = keywordList(ranking, dropped);
  // A decision made on keywords the model did not give is not kept: the next delegation asks again.
  const keywordsReusable = byModel || !host?.askModel;

  const relevance = new Map<string, number>();
  const candidates = await findGuidelines(kb, ranking, { visibleTo, limit: MAX_CANDIDATES, guidelines: visible, relevance });
  if (candidates.length === 0) {
    const note = `No guidelines matched this assignment (0 candidates, best keyword score 0; ${listed}).`;
    return { guided: unchanged(note, keywords), reusable: keywordsReusable };
  }
  const best = Math.max(0, ...candidates.map((g) => keywordScore(g, ranking)));
  const nearest = Math.max(0, ...candidates.map((g) => relevance.get(g.id) ?? 0));
  const closeness = `best keyword score ${best}${nearest > 0 ? `, nearest relevance ${nearest.toFixed(2)}` : ''}`;

  // Nothing close: a list ranked in on one shared word, which the model answers "none".
  if (host?.askModel && best < CHOICE_MIN_SCORE && nearest < CHOICE_MIN_RELEVANCE) {
    const note =
      `No guidelines close enough to ask the model about (${candidates.length} candidates; ${closeness}, ` +
      `score ${CHOICE_MIN_SCORE} or relevance ${CHOICE_MIN_RELEVANCE} needed; ${listed}).`;
    return { guided: unchanged(note, keywords), reusable: keywordsReusable };
  }

  const listing = candidates
    .map((g, i) => `${i + 1}. ${g.title} [area: ${g.area}; applies to: ${g.appliesTo.join(', ')}]\n   ${g.guideline}`)
    .join('\n');
  const question = `Assignment:\n${excerpt(instruction)}\n\nGuidelines:\n${listing}`;
  const choiceDeadline = Date.now() + GUIDELINE_ASK_TIMEOUT_MS;
  let choiceAsk = await ask(host, RELEVANCE_SYSTEM, question);
  let choiceAttempts = choiceAsk ? 1 : 0;
  const remaining = choiceDeadline - Date.now();
  if (choiceAsk && choiceAsk.answer === undefined && !choiceAsk.timedOut && remaining > 0) {
    choiceAsk = await ask(host, RELEVANCE_SYSTEM, question, remaining);
    choiceAttempts++;
  }
  const picked = choiceAsk?.answer !== undefined ? parseChoice(choiceAsk.answer, candidates.length) : undefined;
  const canFallback = byModel || !host?.askModel;
  const chosen = picked !== undefined
    ? picked.map((n) => candidates[n - 1])
    : canFallback ? fallbackChoice(candidates, ranking) : [];
  const fallback = picked === undefined ? { fallback: true as const } : {};
  const byModelThroughout = byModel && picked !== undefined;
  // A model that failed this time may answer the next: only its own decisions are kept.
  const reusable = byModelThroughout || !host?.askModel;
  const how = howChosen(byModel, keywordAsk, picked, choiceAsk, choiceAttempts);
  if (chosen.length === 0) {
    const note =
      picked !== undefined
        ? `No guidelines apply to this assignment (${candidates.length} considered, ${closeness}; ${listed}).`
        : `No guidelines apply to this assignment (${candidates.length} considered, ${closeness}; ${how}; ` +
          `${canFallback ? `none names ${FALLBACK_MIN_NAMED} of the keywords among its own` : 'both model questions lacked a usable answer'}; ${listed}).`;
    return { guided: { ...unchanged(note, keywords), ...fallback }, reusable };
  }
  return {
    guided: {
      instruction: instruction + section(chosen),
      applied: chosen.map((g) => ({ id: g.id, title: g.title, scope: g.scope })),
      keywords,
      note:
        `Added ${chosen.length} guideline${chosen.length === 1 ? '' : 's'} from the knowledge base to this assignment ` +
        `(${how}; ${listed}; ${closeness}): ${chosen.map((g) => `${g.title} (${scopeLabel(g)})`).join('; ')}.`,
      ...fallback,
    },
    reusable,
  };
}
