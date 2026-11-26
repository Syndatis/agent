/**
 * The Knowledge view's scope → type → topic → entry rows, as plain data.
 *
 * Deliberately free of any `vscode` import, for the same reason
 * `session-grouping.ts` is: the decisions here are about what the user is told
 * about their own knowledge base, and two of them are easy to get silently
 * wrong. An unreachable engine must not render as an empty base — "nothing on
 * file" and "could not ask" look identical in a tree and call for opposite
 * reactions — and a conflict or an orphaned scope must stay legible on the row
 * itself, since those are the only two states the user actually owes an action
 * on. None of that needs an extension host to be tested.
 */
import type {
  KnowledgeAvailability,
  KnowledgeEntry,
  KnowledgeScopeSummary,
  KnowledgeTopic,
} from '../api/types';

/** One fetch, with its failure kept rather than collapsed to an empty list. */
export interface KnowledgeFetch<T> {
  items: T[];
  error?: string;
}

export interface ScopeRow {
  kind: 'scope';
  key: string;
  summary: KnowledgeScopeSummary;
  label: string;
  description: string;
  /** Orphaned and conflict-carrying scopes are what the view should draw the eye to. */
  icon: IconSpec;
}

/**
 * One type within a scope. Agents file under a type from a short list and a
 * free topic, with no subtype any more, so a scope with seven hundred topics
 * reads as a handful of types first. Its topics come with it: they were
 * fetched for the scope, and expanding a type costs nothing.
 */
export interface TypeRow {
  kind: 'type';
  key: string;
  type: string;
  topics: KnowledgeTopic[];
  label: string;
  description: string;
  icon: IconSpec;
}

export interface TopicRow {
  kind: 'topic';
  key: string;
  topic: KnowledgeTopic;
  label: string;
  description: string;
  icon: IconSpec;
}

export interface EntryRow {
  kind: 'entry';
  key: string;
  entry: KnowledgeEntry;
  label: string;
  description: string;
  icon: IconSpec;
}

/** A row that explains why there is nothing else to show. */
export interface NoticeRow {
  kind: 'notice';
  message: string;
  detail?: string;
}

export type KnowledgeRow = ScopeRow | TypeRow | TopicRow | EntryRow | NoticeRow;

/** A VS Code theme-icon id with an optional theme colour id. */
export interface IconSpec {
  icon: string;
  color?: string;
}

const GLOBAL_SCOPE = 'global';

/** What an entry's subtype is when nobody chose one: core's DEFAULT_SUBTYPE. Not worth showing. */
const DEFAULT_SUBTYPE = 'general';

/**
 * Types that are not claims, listed after the ones that are. A copy of core's
 * `NON_CLAIM_TYPES` (`services/knowledge/taxonomy.ts`): the extension does not
 * bundle core, so keep the two in step.
 */
const NON_CLAIM_TYPES = new Set(['record', 'activity-log', 'guideline', 'skill', 'skill-file']);

const TYPE_ICONS: Record<string, string> = {
  library: 'library',
  tool: 'tools',
  api: 'plug',
  hardware: 'chip',
  convention: 'law',
  project: 'project',
  dataset: 'database',
  record: 'calendar',
  'activity-log': 'pulse',
  guideline: 'lightbulb',
};

/**
 * The root rows.
 *
 * `status` is consulted before `scopes`, because a 503 turns every other route
 * into a failure and only `/status` carries the engine's own explanation of
 * why. Rendering that explanation as a row is the whole point: an empty tree
 * would tell the user their knowledge base is empty, which is a different and
 * much more alarming claim than "the engine is not running".
 */
export function buildScopeRows(
  status: KnowledgeAvailability | undefined,
  scopes: KnowledgeFetch<KnowledgeScopeSummary>,
): KnowledgeRow[] {
  if (status && !status.available) {
    return [
      {
        kind: 'notice',
        message: status.error ?? 'The knowledge base is not available.',
        detail:
          'This is the engine being unreachable, not an empty base. Nothing has been lost; ' +
          'entries reappear once it starts.',
      },
    ];
  }
  if (scopes.error) {
    return [{ kind: 'notice', message: `Could not list the knowledge scopes: ${scopes.error}` }];
  }
  if (scopes.items.length === 0) {
    return [
      {
        kind: 'notice',
        message: 'Nothing is on file yet.',
        detail: 'Agents record what they verify; entries appear here as they do.',
      },
    ];
  }
  const items = [...scopes.items].sort(byScopeOrder);
  return items.map((summary) =>
    scopeRow(summary),
  );
}

/** The types of one scope, each carrying its topics. */
export function buildTypeRows(
  parentKey: string,
  topics: KnowledgeFetch<KnowledgeTopic>,
): KnowledgeRow[] {
  if (topics.error) {
    return [{ kind: 'notice', message: `Could not list topics: ${topics.error}` }];
  }
  if (topics.items.length === 0) {
    return [{ kind: 'notice', message: 'No topics in this scope.' }];
  }
  const byType = new Map<string, KnowledgeTopic[]>();
  for (const topic of topics.items) byType.set(topic.type, [...(byType.get(topic.type) ?? []), topic]);
  return [...byType.entries()]
    .map(([type, list]) => typeRow(parentKey, type, list))
    .sort(byTypeOrder);
}

/** The topics of one type (or of one scope). */
export function buildTopicRows(
  parentKey: string,
  topics: KnowledgeFetch<KnowledgeTopic>,
): KnowledgeRow[] {
  if (topics.error) {
    return [{ kind: 'notice', message: `Could not list topics: ${topics.error}` }];
  }
  if (topics.items.length === 0) {
    // Reachable when a write lands between the two fetches, and harmless —
    // but a scope row promising twelve entries over an empty branch needs
    // saying, or it reads as a broken tree.
    return [{ kind: 'notice', message: 'No topics in this scope.' }];
  }
  const rows: KnowledgeRow[] = [...topics.items]
    .sort(byTopicOrder)
    .map((topic) => topicRow(parentKey, topic));
  return rows;
}

/** The entries of one topic, or of a search. */
export function buildEntryRows(
  parentKey: string,
  entries: KnowledgeFetch<KnowledgeEntry>,
): KnowledgeRow[] {
  if (entries.error) {
    return [{ kind: 'notice', message: `Could not list entries: ${entries.error}` }];
  }
  if (entries.items.length === 0) {
    return [{ kind: 'notice', message: 'No entries here.' }];
  }
  return [...entries.items].sort(byEntryOrder).map((entry) => entryRow(parentKey, entry));
}

// ---- rows ------------------------------------------------------------------

export function scopeKey(summary: KnowledgeScopeSummary): string {
  return summary.scope === GLOBAL_SCOPE
    ? 'scope:global'
    : `scope:${summary.scope}:${summary.scopeId ?? ''}`;
}

function scopeRow(summary: KnowledgeScopeSummary): ScopeRow {
  return {
    kind: 'scope',
    key: scopeKey(summary),
    summary,
    label: scopeLabel(summary),
    description: scopeDescription(summary),
    icon: scopeIcon(summary),
  };
}

/**
 * What the user calls this scope. The server supplies the name; the id is the
 * fallback, and it is the only useful thing left to show for a project whose
 * name the registry no longer knows.
 */
export function scopeLabel(summary: KnowledgeScopeSummary): string {
  const name = summary.name?.trim();
  if (name) return name;
  return summary.scopeId?.trim() || titleOf(summary.scope);
}

/**
 * Counts, then the two states that call for action.
 *
 * Conflicts come before "orphaned" because a conflict is a decision the user
 * owes on a live claim, while an orphaned scope is only housekeeping.
 */
export function scopeDescription(summary: KnowledgeScopeSummary): string {
  const bits = [plural(summary.entries, 'entry', 'entries')];
  if (summary.conflicts > 0) bits.push(`${summary.conflicts} conflict${summary.conflicts === 1 ? '' : 's'}`);
  if (summary.duplicates) bits.push(`${summary.duplicates} near-duplicate${summary.duplicates === 1 ? '' : 's'}`);
  if (summary.orphaned) bits.push('orphaned');
  return bits.join(' · ');
}

function scopeIcon(summary: KnowledgeScopeSummary): IconSpec {
  if (summary.conflicts > 0) return { icon: 'warning', color: 'charts.yellow' };
  // An orphaned scope is not broken, so it does not get an error colour — but
  // it is the one thing on this row a user can act on, so it gets its own.
  if (summary.orphaned) return { icon: 'unlink', color: 'charts.orange' };
  if (summary.scope === GLOBAL_SCOPE) return { icon: 'globe' };
  return { icon: summary.scope === 'project' ? 'folder-library' : 'checklist' };
}

function typeRow(parentKey: string, type: string, topics: KnowledgeTopic[]): TypeRow {
  const conflicts = topics.reduce((n, t) => n + t.conflicts, 0);
  return {
    kind: 'type',
    key: `${parentKey}/type:${type}`,
    type,
    topics,
    label: type,
    description: typeDescription(topics),
    icon: conflicts > 0
      ? { icon: 'warning', color: 'charts.yellow' }
      : { icon: TYPE_ICONS[type] ?? 'symbol-namespace' },
  };
}

export function typeDescription(topics: KnowledgeTopic[]): string {
  const entries = topics.reduce((n, t) => n + t.count, 0);
  const conflicts = topics.reduce((n, t) => n + t.conflicts, 0);
  const bits = [plural(topics.length, 'topic', 'topics'), plural(entries, 'entry', 'entries')];
  if (conflicts > 0) bits.push(`${conflicts} conflict${conflicts === 1 ? '' : 's'}`);
  return bits.join(' · ');
}

function topicRow(parentKey: string, topic: KnowledgeTopic): TopicRow {
  return {
    kind: 'topic',
    key: `${parentKey}/topic:${topicPath(topic)}`,
    topic,
    label: topicLabel(topic),
    description: topicDescription(topic),
    icon: topic.conflicts > 0 ? { icon: 'warning', color: 'charts.yellow' } : { icon: 'book' },
  };
}

/**
 * `library/ggml` — the keys an entry is filed by, in filing order. A subtype
 * appears only where it still says something: agents no longer choose one,
 * and what they write is stored under `general`.
 */
export function topicPath(topic: { type: string; subtype: string; topic: string }): string {
  return [topic.type, meaningfulSubtype(topic.subtype), topic.topic].filter((part) => part && part.trim()).join('/');
}

/** A topic under its type's row: the topic itself, after any subtype that still means something. */
export function topicLabel(topic: { subtype: string; topic: string }): string {
  return [meaningfulSubtype(topic.subtype), topic.topic].filter((part) => part && part.trim()).join('/');
}

function meaningfulSubtype(subtype: string | undefined): string {
  return subtype && subtype.trim() !== DEFAULT_SUBTYPE ? subtype : '';
}

export function topicDescription(topic: KnowledgeTopic): string {
  const bits = [plural(topic.count, 'entry', 'entries')];
  if (topic.conflicts > 0) bits.push(`${topic.conflicts} conflict${topic.conflicts === 1 ? '' : 's'}`);
  return bits.join(' · ');
}

function entryRow(parentKey: string, entry: KnowledgeEntry): EntryRow {
  return {
    kind: 'entry',
    key: `${parentKey}/${entry.id}`,
    entry,
    label: entryLabel(entry),
    description: entryDescription(entry),
    icon: entryIcon(entry),
  };
}

/** The title, or the filing path when an entry was recorded without one. */
export function entryLabel(entry: KnowledgeEntry): string {
  return entry.title?.trim() || topicPath(entry);
}

/**
 * Status first when it is not the ordinary one, then how well the claim was
 * checked, then its version. A row that says only "verified" for an entry that
 * has been superseded would be actively misleading, which is why the status
 * leads rather than being left to the icon.
 */
export function entryDescription(entry: KnowledgeEntry): string {
  const bits: string[] = [];
  if (entry.status === 'conflict') bits.push('CONFLICT');
  else if (entry.status === 'superseded') bits.push('superseded');
  bits.push(entry.confidence);
  bits.push(`v${entry.version}`);
  return bits.join(' · ');
}

export function entryIcon(entry: KnowledgeEntry): IconSpec {
  if (entry.status === 'conflict') return { icon: 'warning', color: 'charts.yellow' };
  // Superseded entries only appear when the user asked for history, and they
  // must not be mistaken for current claims at a glance.
  if (entry.status === 'superseded') return { icon: 'history', color: 'disabledForeground' };
  const byConfidence: Record<KnowledgeEntry['confidence'], IconSpec> = {
    verified: { icon: 'pass', color: 'charts.green' },
    likely: { icon: 'circle-filled', color: 'charts.blue' },
    unverified: { icon: 'circle-outline' },
  };
  return byConfidence[entry.confidence] ?? { icon: 'circle-outline' };
}

// ---- ordering --------------------------------------------------------------

/**
 * Global first — it is what most claims are, and what a reader sees from any
 * project — then by name. Ties break on the scope id so refreshes do not
 * shuffle rows under the cursor.
 */
function byScopeOrder(a: KnowledgeScopeSummary, b: KnowledgeScopeSummary): number {
  return (
    Number(b.scope === GLOBAL_SCOPE) - Number(a.scope === GLOBAL_SCOPE) ||
    scopeLabel(a).localeCompare(scopeLabel(b)) ||
    (a.scopeId ?? '').localeCompare(b.scopeId ?? '')
  );
}

/** Types carrying a conflict first, then the claim types, then the rest; by name within each. */
function byTypeOrder(a: TypeRow, b: TypeRow): number {
  const conflicted = (row: TypeRow) => row.topics.some((t) => t.conflicts > 0);
  return (
    Number(conflicted(b)) - Number(conflicted(a)) ||
    Number(NON_CLAIM_TYPES.has(a.type)) - Number(NON_CLAIM_TYPES.has(b.type)) ||
    a.type.localeCompare(b.type)
  );
}

/** Topics carrying a conflict first, then by path. */
function byTopicOrder(a: KnowledgeTopic, b: KnowledgeTopic): number {
  return (
    Number(b.conflicts > 0) - Number(a.conflicts > 0) || topicPath(a).localeCompare(topicPath(b))
  );
}

/**
 * Conflicts first, then live entries, then history — and newest first within
 * each. A superseded entry sorting above the claim that replaced it is how a
 * history view comes to be read as the current state of the base.
 */
function byEntryOrder(a: KnowledgeEntry, b: KnowledgeEntry): number {
  return (
    statusRank(a) - statusRank(b) ||
    timeOf(b.updatedAt) - timeOf(a.updatedAt) ||
    a.id.localeCompare(b.id)
  );
}

function statusRank(entry: KnowledgeEntry): number {
  if (entry.status === 'conflict') return 0;
  return entry.status === 'superseded' ? 2 : 1;
}

/** An unparseable timestamp sorts last rather than throwing the order out. */
function timeOf(value: string | undefined): number {
  const parsed = Date.parse(value ?? '');
  return Number.isNaN(parsed) ? 0 : parsed;
}

function titleOf(scope: string): string {
  return scope.charAt(0).toUpperCase() + scope.slice(1);
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}
