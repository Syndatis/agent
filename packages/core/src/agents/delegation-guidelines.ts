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
 */
import type { SubagentHost } from '../lib/subagent-host.js';
import {
  findGuidelines,
  guidelineVisibility,
  keywordScore,
  type Guideline,
} from '../plugins/builtin/knowledge-base/guidelines.js';
import { GUIDELINE_TYPE, openKnowledgeBase, type KnowledgeBase } from '../services/knowledge/index.js';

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
  let kb: KnowledgeBase | undefined;
  try {
    const opened = await open();
    kb = opened.kb;
    // Off or unreachable: the knowledge tools already say so; not a notice on every delegation.
    if (!kb) return unchanged();
    const visibleTo = guidelineVisibility();
    // No model calls when there is nothing to choose from.
    if ((await kb.query({ type: GUIDELINE_TYPE, visibleTo, limit: 1 })).length === 0) return unchanged();

    const keywordAnswer = await ask(host, KEYWORDS_SYSTEM, excerpt(instruction));
    const parsed = keywordAnswer ? parseKeywords(keywordAnswer) : [];
    const byModel = parsed.length > 0;
    const keywords = byModel ? parsed : fallbackKeywords(instruction);

    const candidates = await findGuidelines(kb, keywords, { visibleTo, limit: 12 });
    if (candidates.length === 0) return unchanged(`No guidelines matched this assignment (keywords: ${keywords.join(', ')}).`, keywords);

    const listing = candidates
      .map((g, i) => `${i + 1}. ${g.title} [area: ${g.area}; applies to: ${g.appliesTo.join(', ')}]\n   ${g.guideline}`)
      .join('\n');
    const choiceAnswer = await ask(host, RELEVANCE_SYSTEM, `Assignment:\n${excerpt(instruction)}\n\nGuidelines:\n${listing}`);
    const chosen = choiceAnswer !== undefined
      ? parseChoice(choiceAnswer, candidates.length).map((n) => candidates[n - 1])
      // Without the model: the ones whose own keywords the assignment names.
      : candidates.filter((g) => keywordScore(g, keywords) >= 2);
    const how = byModel && choiceAnswer !== undefined ? 'chosen by the delegating model' : 'matched by keywords (no model available)';
    if (chosen.length === 0) {
      return unchanged(`No guidelines apply to this assignment (${candidates.length} considered; keywords: ${keywords.join(', ')}).`, keywords);
    }
    return {
      instruction: instruction + section(chosen),
      applied: chosen.map((g) => ({ id: g.id, title: g.title, scope: g.scope })),
      keywords,
      note:
        `Added ${chosen.length} guideline${chosen.length === 1 ? '' : 's'} from the knowledge base to this assignment ` +
        `(${how}; keywords: ${keywords.join(', ')}): ${chosen.map((g) => `${g.title} (${scopeLabel(g)})`).join('; ')}.`,
    };
  } catch (err) {
    return unchanged(`Guidelines not checked: ${err instanceof Error ? err.message : String(err)}`);
  }
}
