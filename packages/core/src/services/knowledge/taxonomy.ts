/**
 * The keys entries are filed by, and the rules agents' writes are held to.
 *
 * Free-text types and subtypes index nothing: agents file one subject under
 * many paths and ask for a topic as a type. So an agent picks a type from a
 * short list, the subtype is no longer asked for (it stays stored, as
 * `general`), and the topic stays free, but a new one that nearly matches an
 * existing one is pointed at it.
 *
 * Pure functions only (KnowledgeBase.addChecked applies them), over
 * constants: nothing here reaches the store.
 */
import { invalidInput } from '../client-error.js';

import { SKILL_FILE_TYPE, SKILL_TYPE } from './skill-format.js';
import type { KnowledgeStatus } from './types.js';

/**
 * Dated measurements, run results and decisions at a commit. Not claims: a
 * record is true of one moment, and a dozen of them on one campaign would
 * crowd every answer about its subject. Kept, like the activity log, out of
 * untyped queries and the topic index; asking for the type returns them.
 */
export const RECORD_TYPE = 'record';

/**
 * The activity log: what sessions did and when, filed as
 * `activity-log/<projectId>/<taskId>`. A record, not a claim — so an agent's
 * untyped query, the topic index and consolidation leave it out (it would
 * crowd claims out of every answer, and a hundred entries on one task are a
 * log, not a conflict). Asking for the type, or the owner's view, shows it.
 */
export const ACTIVITY_LOG_TYPE = 'activity-log';

/**
 * Guidelines: standing instructions for delegated work ("in an optimization
 * run, test only the kernels the change touches"), added to a subagent's
 * instruction when they fit it (agents/delegation-guidelines). Instructions,
 * not claims — kept out of the same places as the activity log.
 */
export const GUIDELINE_TYPE = 'guideline';

/** Types written only by their own tools, never compared with what an agent files through kb_add. */
export const INTERNAL_TYPES: ReadonlySet<string> = new Set([ACTIVITY_LOG_TYPE, GUIDELINE_TYPE, SKILL_TYPE, SKILL_FILE_TYPE]);

/**
 * The types that are not claims: untyped queries, the topic index and
 * consolidation skip them. Records are among them: a campaign's dated
 * measurements are a log of one moment each, not claims to crowd answers
 * with or to group as conflicts.
 */
export const NON_CLAIM_TYPES: ReadonlySet<string> = new Set([...INTERNAL_TYPES, RECORD_TYPE]);

/** The statuses of an entry still in circulation; `superseded` is history. */
export const LIVE_STATUSES: readonly KnowledgeStatus[] = ['active', 'conflict'];

/** What an agent may file an entry as. */
export const KNOWLEDGE_TYPES = ['library', 'tool', 'api', 'hardware', 'convention', 'project', 'dataset', RECORD_TYPE] as const;
export type KnowledgeType = (typeof KNOWLEDGE_TYPES)[number];

/** The subtype every entry an agent writes is stored under; agents no longer choose one. */
export const DEFAULT_SUBTYPE = 'general';

/** The tool that writes each internal type: an agent filing one through kb_add is told which tool it wanted. */
const INTERNAL_TYPE_TOOLS: Record<string, string> = {
  [ACTIVITY_LOG_TYPE]: 'activity_log (what a session did)',
  [GUIDELINE_TYPE]: 'guideline_add (a standing instruction for delegated work)',
  [SKILL_TYPE]: 'skill_add / skill_update (a reusable procedure)',
  [SKILL_FILE_TYPE]: 'skill_add / skill_update (files belonging to a procedure)',
};

/** Words agents used for a type, mapped onto the list rather than refused. */
const TYPE_VARIANTS: Record<string, KnowledgeType> = {
  lib: 'library', libs: 'library', framework: 'library', package: 'library', module: 'library', sdk: 'library',
  cli: 'tool', command: 'tool', utility: 'tool', program: 'tool', tooling: 'tool',
  service: 'api', endpoint: 'api', protocol: 'api', interface: 'api',
  hw: 'hardware', gpu: 'hardware', npu: 'hardware', cpu: 'hardware', device: 'hardware',
  rule: 'convention', practice: 'convention', policy: 'convention', style: 'convention',
  repo: 'project', repository: 'project', codebase: 'project',
  data: 'dataset', corpus: 'dataset',
  benchmark: RECORD_TYPE, measurement: RECORD_TYPE, result: RECORD_TYPE, experiment: RECORD_TYPE,
  trial: RECORD_TYPE, run: RECORD_TYPE, decision: RECORD_TYPE,
};

const TYPE_LIST = KNOWLEDGE_TYPES.join(', ');

export interface ResolvedType {
  type: KnowledgeType;
  /** What the writer passed, normalised; differs from `type` when a variant was mapped. */
  asked: string;
  /** What followed a slash (`library/gpu` → `gpu`): kept as a tag rather than lost. */
  qualifier?: string;
}

/** A metadata key in the one form it is stored and matched in: trimmed, lowercase, dashes for spaces. */
export function filingKey(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, '-');
}

function isKnowledgeType(value: string): value is KnowledgeType {
  return (KNOWLEDGE_TYPES as readonly string[]).includes(value);
}

function variantOf(word: string): KnowledgeType | undefined {
  if (isKnowledgeType(word)) return word;
  if (Object.hasOwn(TYPE_VARIANTS, word)) return TYPE_VARIANTS[word];
  // Plurals: `libraries`, `tools`, `benchmarks`.
  const singular = word.endsWith('ies') ? `${word.slice(0, -3)}y` : word.endsWith('s') ? word.slice(0, -1) : undefined;
  if (singular && isKnowledgeType(singular)) return singular;
  if (singular && Object.hasOwn(TYPE_VARIANTS, singular)) return TYPE_VARIANTS[singular];
  return undefined;
}

/**
 * The type an agent's write is filed under: one of {@link KNOWLEDGE_TYPES},
 * an obvious variant mapped onto it (`library/gpu` → `library`,
 * `benchmark` → `record`), or a refusal listing the choices.
 */
export function resolveAgentType(value: string | undefined): ResolvedType {
  const asked = filingKey(value ?? '');
  if (!asked) throw invalidInput(`\`type\` is required: one of ${TYPE_LIST}.`);
  const [head, ...rest] = asked.split('/').filter(Boolean);
  if (head && Object.hasOwn(INTERNAL_TYPE_TOOLS, head)) {
    throw invalidInput(`\`type\` '${asked}' is written by its own tool: use ${INTERNAL_TYPE_TOOLS[head]}.`);
  }
  const type = variantOf(asked) ?? (head ? variantOf(head) : undefined);
  if (!type) {
    throw invalidInput(
      `\`type\` must be one of ${TYPE_LIST} (got '${asked}'). The subject goes in \`topic\`, and anything ` +
      "finer in `tags`; a dated measurement, a run's result or a decision at a commit is 'record'.",
    );
  }
  const qualifier = rest.length && !variantOf(asked) ? rest.join('/') : undefined;
  return { type, asked, ...(qualifier ? { qualifier } : {}) };
}

/**
 * A read's type filter: the agent types (variants mapped), plus the internal
 * ones, which an agent may ask for by name. Undefined when none was given.
 */
export function resolveReadType(value: string | undefined): string | undefined {
  const asked = filingKey(value ?? '');
  if (!asked) return undefined;
  if (INTERNAL_TYPES.has(asked)) return asked;
  const [head] = asked.split('/');
  const type = variantOf(asked) ?? (head ? variantOf(head) : undefined);
  if (type) return type;
  throw invalidInput(
    `\`type\` must be one of ${TYPE_LIST} (got '${asked}'). If that is a subject, pass it as \`topic\`, ` +
    'or ask kb_query a question.',
  );
}

// ---- size -----------------------------------------------------------------------

/**
 * The most an entry an agent writes may hold. A claim is a paragraph or two;
 * entries of several kilobytes documenting a repository file by file are a
 * wiki, not a claim.
 */
export const CLAIM_CONTENT_LIMIT = 4_000;
/** What to aim for. */
const CLAIM_CONTENT_TARGET = 1_500;
/** A title names the claim in a list; it is not a second content field. */
export const CLAIM_TITLE_LIMIT = 200;
/** Evidence is a pointer (file and symbol, command, URL), not a transcript. */
export const CLAIM_EVIDENCE_LIMIT = 2_000;

export function checkClaimContent(content: string): void {
  const length = content.trim().length;
  if (length <= CLAIM_CONTENT_LIMIT) return;
  throw invalidInput(
    `\`content\` is ${length.toLocaleString('en-US')} characters; an entry holds at most ` +
    `${CLAIM_CONTENT_LIMIT.toLocaleString('en-US')} (aim for ${CLAIM_CONTENT_TARGET.toLocaleString('en-US')} or less). ` +
    'Split it into separate claims, one kb_add each, or put the long text in a file and cite its path ' +
    '(in a project- or task-scoped entry; a global one may not name local paths).',
  );
}

/**
 * The size rules of an agent's write: {@link checkClaimContent}, and caps on
 * the title and the evidence, which would otherwise carry what the content
 * cap keeps out. Fields left undefined are not checked.
 */
export function checkClaimFields(fields: { title?: string; content?: string; evidence?: string }): void {
  if (fields.content !== undefined) checkClaimContent(fields.content);
  const title = fields.title?.trim().length ?? 0;
  if (title > CLAIM_TITLE_LIMIT) {
    throw invalidInput(
      `\`title\` is ${title.toLocaleString('en-US')} characters; a title holds at most ${CLAIM_TITLE_LIMIT}. ` +
      'Name the claim in a line and put the rest in `content`.',
    );
  }
  const evidence = fields.evidence?.trim().length ?? 0;
  if (evidence > CLAIM_EVIDENCE_LIMIT) {
    throw invalidInput(
      `\`evidence\` is ${evidence.toLocaleString('en-US')} characters; evidence holds at most ` +
      `${CLAIM_EVIDENCE_LIMIT.toLocaleString('en-US')}. Point at the source (file and symbol, command, URL or report path) ` +
      'rather than quoting it.',
    );
  }
}

// ---- records ----------------------------------------------------------------------

const ISO_DATE = /\b20\d\d-[01]\d-[0-3]\d\b/;
/** 7–40 hex digits with at least one digit and one letter: a commit, not a word or a number. */
const COMMIT = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/;
/** Words that make a title the account of a run. */
const HINT_RUN_WORDS = /\b(?:runs?|re-?runs?|trials?|attempts?|session|sweeps?|baseline)\b/i;

/**
 * The write-time hint: a claim that reads like a record is accepted, and the
 * writer told what it looks like and how to file it instead. It only
 * suggests: nothing is re-typed.
 */
export function recordHint(title: string, content: string): string | undefined {
  const date = ISO_DATE.exec(title)?.[0] ?? ISO_DATE.exec(content)?.[0];
  const commit = COMMIT.exec(title)?.[0];
  const pass = /\b(?:PASS(?:ED)?|FAIL(?:ED)?)\b/.exec(`${title}\n${content}`)?.[0];
  const run = HINT_RUN_WORDS.exec(title)?.[0];
  const why = [
    date ? `a date (${date})` : undefined,
    commit ? `a commit (${commit})` : undefined,
    pass,
    run ? `'${run}'` : undefined,
  ].filter((x): x is string => !!x);
  if (why.length === 0) return undefined;
  return `This reads like a record (${why.join(', ')}). If it is a dated measurement, a run's result or a decision ` +
    "at a commit, re-file it with kb_update type 'record' (and scope 'task'): records stay out of claim answers " +
    "and are returned when asked for by type. A claim should still be true next month without the date.";
}

// ---- topics -----------------------------------------------------------------------

function squash(topic: string): string {
  return topic.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length];
}

/**
 * Existing topics a new one is probably meant to be: the same name spelled
 * differently (`rocm-llama-cpp` / `rocm-llama.cpp`), a near-typo, or a
 * shortened form (`rocm-llama` / `rocm-llama.cpp`). Most used first.
 */
export function similarTopics(
  topic: string,
  known: Iterable<{ topic: string; count: number }>,
  max = 2,
): Array<{ topic: string; count: number }> {
  const mine = squash(topic);
  if (mine.length < 3) return [];
  const out: Array<{ topic: string; count: number }> = [];
  for (const k of known) {
    if (k.topic === topic) return [];
    const theirs = squash(k.topic);
    if (theirs.length < 3) continue;
    const [shorter, longer] = mine.length <= theirs.length ? [mine, theirs] : [theirs, mine];
    const close = mine === theirs
      || (shorter.length >= 5 && editDistance(mine, theirs) <= (longer.length >= 10 ? 2 : 1))
      || (shorter.length >= 5 && longer.startsWith(shorter) && shorter.length / longer.length >= 0.6);
    if (close) out.push(k);
  }
  return out.sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic)).slice(0, max);
}
