/**
 * The keys entries are filed by, and the rules agents' writes are held to.
 *
 * Until October 2026 `type`, `subtype` and `topic` were all free text, and
 * they indexed nothing: 2,685 live claims sat under 1,059 paths, 749 of them
 * holding one entry, 217 subtypes that were sometimes an area (`ml`, `gpu`)
 * and sometimes a project name, and `library/gpu` was used as a type. An
 * agent querying by key missed (it asked for a topic as a type). Now an
 * agent picks a type from a short list, the subtype is no longer asked for
 * (it stays stored, as `general`), and the topic stays free but a new one
 * that nearly matches an existing one is pointed at it.
 *
 * Pure functions only: the base applies them (KnowledgeBase.addChecked) and
 * the migration of the existing entries reuses them (migrate-taxonomy).
 */

/**
 * Dated measurements, run results and decisions at a commit. Not claims: a
 * record is true of one moment, and a dozen of them on one campaign crowded
 * every answer about its subject (a thousand of 2,685 live claims carried a date). Kept,
 * like the activity log, out of untyped queries and the topic index; asking
 * for the type returns them.
 */
export const RECORD_TYPE = 'record';

/** What an agent may file an entry as. */
export const KNOWLEDGE_TYPES = ['library', 'tool', 'api', 'hardware', 'convention', 'project', 'dataset', RECORD_TYPE] as const;
export type KnowledgeType = (typeof KNOWLEDGE_TYPES)[number];

/** The subtype every entry an agent writes is stored under; agents no longer choose one. */
export const DEFAULT_SUBTYPE = 'general';

/** How an entry's area reads: its type, with the subtype only where one still means something. */
export function filingArea(type: string, subtype: string | undefined): string {
  return subtype && subtype !== DEFAULT_SUBTYPE ? `${type}/${subtype}` : type;
}

/**
 * The internal types, written only by their own tools: an agent filing one
 * through kb_add is told which tool it wanted. (KnowledgeBase's
 * ACTIVITY_LOG_TYPE and GUIDELINE_TYPE; named here to keep this module free
 * of the base.)
 */
const INTERNAL_TYPES: Record<string, string> = {
  'activity-log': 'activity_log (what a session did)',
  guideline: 'guideline_add (a standing instruction for delegated work)',
  skill: 'skill_add / skill_update (a reusable procedure)',
  'skill-file': 'skill_add / skill_update (files belonging to a procedure)',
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

function keyOf(value: string): string {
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
  const asked = keyOf(value ?? '');
  if (!asked) throw new Error(`\`type\` is required: one of ${TYPE_LIST}.`);
  const [head, ...rest] = asked.split('/').filter(Boolean);
  if (head && Object.hasOwn(INTERNAL_TYPES, head)) {
    throw new Error(`\`type\` '${asked}' is written by its own tool: use ${INTERNAL_TYPES[head]}.`);
  }
  const type = variantOf(asked) ?? (head ? variantOf(head) : undefined);
  if (!type) {
    throw new Error(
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
  const asked = keyOf(value ?? '');
  if (!asked) return undefined;
  if (Object.hasOwn(INTERNAL_TYPES, asked)) return asked;
  const [head] = asked.split('/');
  const type = variantOf(asked) ?? (head ? variantOf(head) : undefined);
  if (type) return type;
  throw new Error(
    `\`type\` must be one of ${TYPE_LIST} (got '${asked}'). If that is a subject, pass it as \`topic\`, ` +
    'or ask kb_query a question.',
  );
}

// ---- size -----------------------------------------------------------------------

/**
 * The most an entry an agent writes may hold. Live claims had a median of
 * 1.8 KB; one session filed 60 entries of 2–11 KB documenting a repository
 * file by file, which is a wiki, not a claim.
 */
export const CLAIM_CONTENT_LIMIT = 4_000;
/** What to aim for. */
export const CLAIM_CONTENT_TARGET = 1_500;

export function checkClaimContent(content: string): void {
  const length = content.trim().length;
  if (length <= CLAIM_CONTENT_LIMIT) return;
  throw new Error(
    `\`content\` is ${length.toLocaleString('en-US')} characters; an entry holds at most ` +
    `${CLAIM_CONTENT_LIMIT.toLocaleString('en-US')} (aim for ${CLAIM_CONTENT_TARGET.toLocaleString('en-US')} or less). ` +
    'Split it into separate claims, one kb_add each, or put the long text in a file and cite its path ' +
    '(in a project- or task-scoped entry; a global one may not name local paths).',
  );
}

// ---- records ----------------------------------------------------------------------

const ISO_DATE = /\b20\d\d-[01]\d-[0-3]\d\b/;
const LEADING_DATE = /^\W*20\d\d-[01]\d-[0-3]\d\b/;
/** A title date that dates a fact rather than an event: "fixed 2026-10-23", "as of 2026-10-16". */
const AS_OF = /\b(?:fixed|since|as of|until|before|after|from|through|landed|merged)\b[^.;:]{0,25}$/i;
/** 7–40 hex digits with at least one digit and one letter: a commit, not a word or a number. */
const COMMIT = /\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/;
const VERDICT = /\b(?:PASS(?:ED|ES)?|FAIL(?:ED|S)?|NO-GO|GO|QUALIFIED|REJECTED|ACCEPTED|SUPERSEDED)\b/;
const MEASUREMENT = /[-+~]?\d+(?:\.\d+)?\s?(?:%|tok\/s|t\/s|tps\b|ms\b|µs|GB\/s|GiB\/s|MB\/s)/i;
/** Words that make a title the account of a run. Bare "run(s)" is too often a verb ("runs on gfx1151"). */
const RUN_WORDS = /\b(?:re-?runs?|re-?measured|trials?|attempts?|sweeps?|baseline|repro(?:duced|duction)?|survey|watch|harvest|stage [a-z0-9]+)\b/i;
/** For the write-time hint, which only suggests: "run" and "session" too. */
const HINT_RUN_WORDS = /\b(?:runs?|re-?runs?|trials?|attempts?|session|sweeps?|baseline)\b/i;

export interface RecordSignals {
  /** The first ISO date in the title. */
  titleDate?: string;
  /** The title starts with the date: a log line ("2026-10-23 XDNA host watch: …"). */
  leadingDate: boolean;
  /** The title's date dates a fact ("fixed 2026-10-23"), not an event. */
  asOfDate: boolean;
  contentDate?: string;
  /** A commit in the title. */
  commit?: string;
  /** PASS / FAIL / QUALIFIED … in the title. */
  verdict?: string;
  runWord?: string;
  /** A number with a unit in the title: 29.97 tok/s, -46%, 13.7 ms. */
  measurement?: string;
}

export function recordSignals(title: string, content: string): RecordSignals {
  const titleDate = ISO_DATE.exec(title);
  const found: Partial<RecordSignals> = {
    titleDate: titleDate?.[0],
    contentDate: ISO_DATE.exec(content)?.[0],
    commit: COMMIT.exec(title)?.[0],
    verdict: VERDICT.exec(title)?.[0],
    runWord: RUN_WORDS.exec(title)?.[0],
    measurement: MEASUREMENT.exec(title)?.[0],
  };
  return {
    ...Object.fromEntries(Object.entries(found).filter(([, v]) => v !== undefined)),
    leadingDate: LEADING_DATE.test(title),
    asOfDate: !!titleDate && AS_OF.test(title.slice(0, titleDate.index)),
  };
}

/** The signals, as words for a person reading a list. */
export function describeSignals(s: RecordSignals): string[] {
  return [
    s.titleDate ? `title date ${s.titleDate}${s.leadingDate ? ' (leading)' : s.asOfDate ? ' (as-of)' : ''}` : undefined,
    s.contentDate && !s.titleDate ? `content date ${s.contentDate}` : undefined,
    s.commit ? `commit ${s.commit}` : undefined,
    s.verdict ? `verdict ${s.verdict}` : undefined,
    s.runWord ? `'${s.runWord}'` : undefined,
    s.measurement ? `measurement ${s.measurement}` : undefined,
  ].filter((x): x is string => !!x);
}

/**
 * Whether an existing claim is confidently a record, borderline, or neither —
 * for the migration, which re-types only the confident ones.
 *
 * Calibrated by reading the live base (2026-10-24): a date leading the title
 * is a log line; a dated title with a run word, verdict, commit or measurement
 * is a run's account; without a title date, a verdict with a commit,
 * measurement or run word, or a measurement with a commit or run word, is a
 * result. A global entry is re-typed only when its title leads with a date:
 * it is knowledge about something public, and hiding a durable claim from
 * untyped questions costs more than leaving a record among the claims.
 * Everything else that carries a date and one signal is borderline, and left
 * for a person.
 */
export function classifyRecord(entry: { title: string; content: string; scope?: string }): 'record' | 'borderline' | undefined {
  const s = recordSignals(entry.title, entry.content);
  if (!s.titleDate && !s.contentDate) return undefined;
  const titleSignals = [s.commit, s.verdict, s.runWord, s.measurement].filter(Boolean).length;
  const datedTitle = !!s.titleDate && !s.asOfDate;
  const confident = s.leadingDate
    || (datedTitle && titleSignals >= 1)
    || (!!s.verdict && !!(s.commit || s.measurement || s.runWord))
    || (!!s.measurement && !!(s.commit || s.runWord));
  if (confident && (entry.scope !== 'global' || s.leadingDate)) return 'record';
  if (confident || s.titleDate || titleSignals >= 1) return 'borderline';
  return undefined;
}

/**
 * The write-time hint: a claim that reads like a record is accepted, and the
 * writer told what it looks like and how to file it instead. Looser than
 * {@link classifyRecord} — it only suggests.
 */
export function recordHint(title: string, content: string): string | undefined {
  const s = recordSignals(title, content);
  const date = s.titleDate ?? s.contentDate;
  const pass = /\b(?:PASS(?:ED)?|FAIL(?:ED)?)\b/.exec(`${title}\n${content}`)?.[0];
  const run = HINT_RUN_WORDS.exec(title)?.[0];
  const why = [
    date ? `a date (${date})` : undefined,
    s.commit ? `a commit (${s.commit})` : undefined,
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
 * differently (`strix-llama-cpp` / `strix-llama.cpp`), a near-typo, or a
 * shortened form (`strix-llama` / `strix-llama.cpp`). Most used first.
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
