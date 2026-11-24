/**
 * `knowledge-base` — the shared, persistent knowledge base, backed by
 * Grizabella (relational + vector + graph store) through its MCP server.
 *
 * Entries are claims filed by `type / topic` (`library/ggml`, `library/d3`,
 * `tool/cmake`, `project/<name>`; the type from a fixed list, see
 * services/knowledge/taxonomy), with the
 * evidence that established them, a confidence, and a version history: a
 * correction is a new version that supersedes the old one, never an edit in
 * place. Consolidation can merge duplicates, settle contradictions, or record
 * an unsettled one as a single flagged entry the user is asked to decide.
 *
 * Three abilities:
 *  - knowledge:read   — kb_query, kb_get, kb_topics
 *  - knowledge:write  — kb_add, kb_update, kb_retire
 *  - knowledge:curate — kb_find_conflicts, kb_resolve, kb_merge,
 *                       kb_flag_conflict, kb_pending_conflicts
 *
 * The protocol (query before relying on how something behaves, record what
 * you learned after) rides the SYSTEM prompt of every chat and persona
 * subagent that has this plugin — see {@link appendKnowledgeContext}.
 */
import type { Tool } from '../../../classes/LLMExecutor.js';
import { getSubagentHost } from '../../../lib/subagent-host.js';
import { getEffectiveWorkingDirectory } from '../../../lib/working-directory.js';
import {
  checkClaimContent,
  configureKnowledgeBase,
  getKnowledgeBase,
  getKnowledgeConfig,
  KNOWLEDGE_TYPES,
  openKnowledgeBase,
  RECORD_TYPE,
  SUPERSEDES_RELATION,
  resolveAgentType,
  resolveKnowledgeConfig,
  resolveReadType,
  type ConflictCandidates,
  type KnowledgeBase,
  type KnowledgeConfidence,
  type KnowledgeEntry,
  type KnowledgeHistory,
  type KnowledgeScope,
  type KnowledgeTopic,
  type ScopeVisibility,
} from '../../../services/knowledge/index.js';
import { GENERAL_PROJECT_ID, getWorkspaceRegistry, getWorkspaceScope, type WorkspaceScope } from '../../../services/workspace/index.js';
import type { NativePlugin } from '../../types.js';

import { ACTIVITY_READ_TOOLS, ACTIVITY_WRITE_TOOLS, makeActivityTools } from './activity.js';
import { GUIDELINE_READ_TOOLS, GUIDELINE_WRITE_TOOLS, makeGuidelineTools } from './guidelines.js';
import { SKILL_READ_TOOLS, SKILL_WRITE_TOOLS, makeSkillTools } from './skills.js';
import { checkGlobalFields } from './write-policy.js';

export { localDetail } from './write-policy.js';

export const KNOWLEDGE_READ_ABILITY = 'knowledge:read';
export const KNOWLEDGE_WRITE_ABILITY = 'knowledge:write';
export const KNOWLEDGE_CURATE_ABILITY = 'knowledge:curate';

export const KNOWLEDGE_PLUGIN_NAME = 'knowledge-base';

/** Topics kb_topics lists on one page of an area. */
const TOPICS_PAGE = 100;
/** This project's and task's topics kb_topics lists before saying how many more there are. */
const HERE_SHOWN = 40;
/** Characters of the topic index appended to a system prompt. */
const INDEX_PROMPT_CAP = 1_500;
/**
 * kb_query's answer: a handful of brief hits, read in full with kb_get. Hits
 * were 600-character excerpts with evidence and tags, eight by default and up
 * to fifty: a median answer of 10.7 KB, 28.7 MB in two weeks, and in 55% of
 * queries the agent fetched the entries it relied on with kb_get anyway
 * (analysis of 2026-10-24, F3).
 */
const QUERY_LIMIT = 6;
const QUERY_MAX = 12;
const BRIEF_EXCERPT = 160;
/**
 * Per question, the best hit sits at a median relevance of 0.83 and the floor
 * (0.74) is 0.09 below it; hits more than this far below the best are about
 * something else.
 */
const RELATIVE_CUTOFF = 0.05;
/** A hit at least this relevant is a close match on the subject. */
const STRONG_RELEVANCE = 0.8;
/** Entries one kb_get reads. */
const GET_MAX = 10;

// ---- prompt --------------------------------------------------------------------

// Short on purpose. Query-first was obeyed in 363 of 376 sessions; what went
// wrong was writing: half the new claims sat next to a near-identical older
// one, a third carried a date, campaigns filed one entry per step
// (kb-analysis 2026-10-24, F4). So most of the words are about writing.
export const KNOWLEDGE_PROTOCOL = `## Knowledge base

A shared base of what agents have verified. Every other agent reads what you write.

**Reading.** Start with one or two \`kb_query\` questions about the task's subject (\`limit\` 6 or less), then \`kb_get\` the one to three hits you need (\`ids\` takes several). Filter by \`type\` or \`topic\` only with keys \`kb_topics\` showed you. A hit's excerpt is a locator, not the claim: read it before relying on it. An unavailable base or keyword fallback is not an empty semantic search. UNRESOLVED CONFLICT: verify before relying on either side.

**Writing**, when a piece of work ends, not as you go:
- One claim per entry, at most 1,500 characters: what is true, for which version, with which caveats.
- Still true next month, without the commit hash? If not, it is no claim: a dated measurement, a run's result or a decision at a commit is \`type: record\`, and what you did goes in the activity log.
- A campaign gets one entry, written when it ends.
- A close match on file: \`kb_update\` it with the reason. A refused \`kb_add\` names the duplicate (\`duplicateOf\`): update that one.
- \`evidence\` is a pointer (file + symbol, checked line, command, URL or report path), not a transcript. Recheck old anchors against the current source; a version qualifier is a limit, not proof that the claim still holds.
- \`type\`: library, tool, api, hardware, convention, project, dataset or record; \`topic\` names the subject.

Good: "CMake: multi-config generators (Ninja Multi-Config, Visual Studio) ignore CMAKE_BUILD_TYPE; pass --config when building."
Bad: "Run 3 at a1b2c3d, 2026-10-23: tile 64 was 3% slower, reverted, trying 128 next." (a record, and one step of a campaign)

**Scope.** \`project\` (the default): true only in this session's project, or tied to this machine or checkout. \`global\` (say so): true anywhere, such as how a public library behaves; no local paths, sessions or hosts. \`task\`: this task's working knowledge.

**Activity log.** Once, when a piece of work ends: \`activity_log\` a one-line summary, the outcome and what is left (details under 2,000 characters). \`activity_query\` lists what sessions did, \`activity_get\` reads one entry, \`session_list\` and \`session_history\` show the sessions; they are records, not instructions.

**Guidelines** reach your delegations automatically. \`guideline_add\` is rare: one sentence, for a rule whose absence cost real time twice, after \`guideline_search\` found nothing like it.`;

/**
 * The reading half, for an agent that carries kb_query but no kb_add (the
 * ad-hoc workflow validator): told how to write with no tool to do it, a
 * model spends turns on calls it cannot make.
 */
export const KNOWLEDGE_READ_PROTOCOL = `## Knowledge base

A shared base of what agents have verified. This run reads it and does not write to it.

**Reading.** Before re-deriving how a library, a tool or this platform behaves, ask one or two \`kb_query\` questions (\`limit\` 6 or less), then \`kb_get\` the one to three hits you need (\`ids\` takes several). Filter by \`type\` or \`topic\` only with keys \`kb_topics\` showed you. No hits: nothing relevant is on file. An entry is a claim to check against what is in front of you, not proof. UNRESOLVED CONFLICT: verify before relying on either side.`;

/**
 * Whether the base answered when the index was last loaded; unknown before
 * the first load. While it is known to be down, prompts carry no protocol.
 */
let indexAvailable: boolean | undefined;
let indexLoad: Promise<boolean> | null = null;

/** A topic as agents see it: by type and topic, whatever subtype its entries were filed under. */
export interface AgentTopic {
  path: string;
  type: string;
  entries: number;
  /** Of those, the ones filed under the reader's own project or task. */
  own: number;
  conflicts: number;
}

export function agentTopics(topics: KnowledgeTopic[]): AgentTopic[] {
  const merged = new Map<string, AgentTopic>();
  for (const t of topics) {
    const path = `${t.type}/${t.topic}`;
    const m = merged.get(path) ?? { path, type: t.type, entries: 0, own: 0, conflicts: 0 };
    m.entries += t.count;
    m.own += t.own ?? 0;
    m.conflicts += t.conflicts;
    merged.set(path, m);
  }
  return [...merged.values()];
}

/**
 * Render the live topic index compactly: the areas (types) with entry counts,
 * then this project's and task's topics by name, largest first
 * (`library/ggml (4)`). Listing every global topic stopped fitting long ago.
 */
export function renderTopicIndex(topics: KnowledgeTopic[], cap: number = INDEX_PROMPT_CAP): string {
  if (topics.length === 0) return '(nothing on file yet)';
  const areas = topicAreas(topics).map((a) => `${a.area} ${a.entries}`).join(', ');
  const own = agentTopics(topics)
    .filter((t) => t.own)
    .sort((a, b) => b.own - a.own || a.path.localeCompare(b.path))
    .map((t) => `${t.path} (${t.own}${t.conflicts ? `, ${t.conflicts} in conflict` : ''})`)
    .join(', ');
  let out = `Everywhere, by type (ask kb_query a question, or kb_topics with a type): ${areas}${own ? `; this project and task: ${own}` : ''}`;
  if (out.length > cap) out = `${out.slice(0, cap - 1)}…`;
  return out;
}

/** Topics grouped into areas, one per type, largest first. */
export function topicAreas(topics: KnowledgeTopic[]): Array<{ area: string; topics: number; entries: number }> {
  const areas = new Map<string, { area: string; topics: number; entries: number }>();
  for (const t of agentTopics(topics)) {
    const a = areas.get(t.type) ?? { area: t.type, topics: 0, entries: 0 };
    a.topics += 1;
    a.entries += t.entries;
    areas.set(t.type, a);
  }
  return [...areas.values()].sort((a, b) => b.entries - a.entries || a.area.localeCompare(b.area));
}

/**
 * Read what is on file into memory, once. The base's own writes keep it
 * current from then on, so the index is never fetched again on a timer: it
 * was, once a minute per scope, each time the whole base (analysis of
 * 2026-10-24, F1). Resolves to whether the base is available.
 */
export function loadKnowledgeIndex(): Promise<boolean> {
  if (indexLoad) return indexLoad;
  indexLoad = (async () => {
    const access = await openKnowledgeBase();
    indexAvailable = !!access.kb;
    if (access.kb) await access.kb.loadMetadata();
    return indexAvailable;
  })().finally(() => {
    indexLoad = null;
  });
  return indexLoad;
}

/** For tests. */
export function resetKnowledgeIndexCache(): void {
  indexAvailable = undefined;
  indexLoad = null;
}

/** Where the reader stands, for the scope sentence and the topic index. */
export interface KnowledgeScopeContext {
  projectId?: string;
  projectName?: string;
  taskId?: string;
  taskName?: string;
}

export interface KnowledgeContextPrompt {
  prompt: string;
  hasKnowledge: boolean;
}

/**
 * Append the knowledge-base protocol, plus the current topic index, to a
 * system prompt. Synchronous — prompt composition is — so the index is
 * rendered from what is in memory; the first prompt starts the one read that
 * puts it there and goes without. Nothing is appended while the base is
 * switched off or known to be unavailable. `readOnly` appends only the
 * reading half of the protocol.
 */
export function appendKnowledgeContext(
  basePrompt: string,
  where?: KnowledgeScopeContext,
  options: { readOnly?: boolean; skills?: string; protocol?: boolean } = {},
): KnowledgeContextPrompt {
  if (options.skills !== undefined) basePrompt = basePrompt.replace(/\n\n<knowledge-skills>[\s\S]*?<\/knowledge-skills>/g, '');
  if (!getKnowledgeConfig().enabled) return { prompt: basePrompt, hasKnowledge: false };
  const skills = getKnowledgeConfig().skillsEnabled && options.skills ? `\n\n<knowledge-skills>\n${options.skills}\n</knowledge-skills>` : '';
  if (options.protocol === false) return { prompt: basePrompt + skills, hasKnowledge: !!skills };
  const visible = where?.projectId ? { projectId: where.projectId, taskId: where.taskId } : undefined;
  const topics = indexAvailable === false ? undefined : getKnowledgeBase()?.cachedTopics({ visibleTo: visible });
  if (!topics) void loadKnowledgeIndex().catch(() => undefined);
  if (indexAvailable === false) return { prompt: basePrompt + skills, hasKnowledge: !!skills };
  const index = topics ? `\n\nKnowledge on file: ${renderTopicIndex(topics)}` : '';
  // Naming the project and task is what makes 'project' and 'task' scope
  // usable: the agent picks how broadly a claim holds, and has to know what
  // it would be choosing.
  const placement = where?.projectName
    ? `\n\nThis session is filed under project **${where.projectName}**` +
      `${where.taskName ? `, task **${where.taskName}**` : ''}. ` +
      "'project' and 'task' scope mean those."
    : '';
  const protocol = options.readOnly ? KNOWLEDGE_READ_PROTOCOL : KNOWLEDGE_PROTOCOL;
  return { prompt: `${basePrompt}\n\n${protocol}${placement}${index}${skills}`, hasKnowledge: true };
}

// ---- tools --------------------------------------------------------------------

function ok(payload: Record<string, unknown>): string {
  return JSON.stringify({ ok: true, ...payload });
}

function fail(error: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ ok: false, error, ...extra });
}

/**
 * A write's answer: what was written and where, never the entry itself. The
 * writer has just sent it; echoing it back cost 3 MB of answers in two weeks
 * (analysis of 2026-10-24).
 */
function ack(entry: KnowledgeEntry, extra: Record<string, unknown> = {}): string {
  return ok({ id: entry.id, path: entryPath(entry), ...extra });
}

function count(v: unknown, fallback: number, max: number): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), max) : fallback;
}

function flag(v: unknown): boolean {
  return v === true || (typeof v === 'string' && v.trim().toLowerCase() === 'true');
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

function list(v: unknown): string[] | undefined {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string');
  if (typeof v === 'string' && v.trim()) return v.split(',').map((s) => s.trim()).filter(Boolean);
  return undefined;
}

function confidence(v: unknown): KnowledgeConfidence | undefined {
  const s = str(v)?.toLowerCase();
  return s === 'verified' || s === 'likely' || s === 'unverified' ? s : undefined;
}

/** Who is writing: the persona running this tool, or the chat itself. */
function origin(): string {
  try {
    return getSubagentHost()?.selfPersonaId ?? 'chat';
  } catch {
    return 'chat';
  }
}

/** Provenance: the directory this ran in. NOT the entry's scope. */
function workingDirectory(): string | undefined {
  try {
    return getEffectiveWorkingDirectory() || undefined;
  } catch {
    return undefined;
  }
}

/** The project and task this session is filed under, or undefined outside one. */
function sessionScope(): WorkspaceScope | undefined {
  try {
    return getWorkspaceScope();
  } catch {
    return undefined;
  }
}

/** What the caller may read: global, plus this session's project and task. */
function visibleTo(): ScopeVisibility | undefined {
  const scope = sessionScope();
  return scope ? { projectId: scope.projectId, taskId: scope.taskId } : undefined;
}

function entryIsVisible(entry: KnowledgeEntry): boolean {
  const scope = visibleTo();
  return entry.scope === 'global'
    || (entry.scope === 'project' && entry.scopeId === scope?.projectId)
    || (entry.scope === 'task' && entry.scopeId === scope?.taskId);
}

async function requireVisibleEntries(kb: KnowledgeBase, ids: string[]): Promise<void> {
  for (const id of ids) {
    const entry = await kb.get(id);
    if (!entry || !entryIsVisible(entry)) throw new Error('Knowledge entry is unavailable in this session scope.');
  }
}

async function refuseSkillCuration(kb: KnowledgeBase, ids: string[]): Promise<void> {
  for (const id of ids) {
    const entry = await kb.get(id);
    if (entry?.type === 'skill' || entry?.type === 'skill-file') throw new Error('Skills are versioned with skill_update, not claim curation.');
  }
}

/**
 * The project an agent named, by id or name from the registry. Only a
 * curation call (kb_update) may name one: re-filing an entry that belongs to
 * another project is the case that needs it, and it is still limited to
 * entries this session can read.
 */
function namedProject(value: unknown): string {
  const asked = str(value)?.trim();
  if (!asked) throw new Error('`project` is empty; name a project by its id or name.');
  const projects = getWorkspaceRegistry().listProjects({ includeArchived: true });
  const hit = projects.find((p) => p.id === asked)
    ?? projects.find((p) => p.name.toLowerCase() === asked.toLowerCase());
  if (!hit) {
    const known = projects.filter((p) => p.id !== GENERAL_PROJECT_ID).map((p) => `${p.id} (${p.name})`);
    throw new Error(`No project '${asked}'. Known projects: ${known.slice(0, 25).join(', ') || 'none'}.`);
  }
  return hit.id;
}

/**
 * Turn the scope an agent asked for into a scope and the id it applies to.
 * The agent says how broadly the claim holds; which project or task that is
 * comes from the session, so a model can neither guess an id nor write into
 * another project — except through `project`, which kb_update takes so an
 * entry can be re-filed where it belongs.
 */
function writeScope(value: unknown, type?: string, project?: unknown): { scope?: KnowledgeScope; scopeId?: string } {
  const asked = str(value)?.toLowerCase();
  const target = str(project)?.trim() ? namedProject(project) : undefined;
  if (target) {
    if (asked && asked !== 'project') {
      throw new Error("`project` names where a project-scoped entry goes: use it with scope 'project', or without `scope`.");
    }
    return { scope: 'project', scopeId: target };
  }
  if (!asked) {
    const own = sessionScope();
    // A record is one moment of this task's work: its task, unless told otherwise.
    if (type === RECORD_TYPE && own) return { scope: 'task', scopeId: own.taskId };
    // Not said: the session's own project; global only where there is none to file under.
    return own && own.projectId !== GENERAL_PROJECT_ID ? { scope: 'project', scopeId: own.projectId } : { scope: 'global' };
  }
  if (asked === 'global') return { scope: 'global' };
  if (asked !== 'project' && asked !== 'task') {
    throw new Error(`\`scope\` must be 'global', 'project' or 'task' (got '${asked}').`);
  }
  const scope = sessionScope();
  if (!scope) {
    throw new Error(
      `This run is not filed under a project or task, so '${asked}' scope has nowhere to go — record it as global, or start the session inside a project.`,
    );
  }
  return asked === 'project'
    ? { scope: 'project', scopeId: scope.projectId }
    : { scope: 'task', scopeId: scope.taskId };
}

/** A read's scope narrowing: absent means everything this session can see. */
function readScope(value: unknown): KnowledgeScope | undefined {
  const asked = str(value)?.toLowerCase();
  if (!asked) return undefined;
  if (asked !== 'global' && asked !== 'project' && asked !== 'task') {
    throw new Error(`\`scope\` must be 'global', 'project' or 'task' (got '${asked}').`);
  }
  return asked;
}

const SCOPE_PARAM = {
  name: 'scope',
  type: 'string',
  description:
    "Where the claim is valid: 'project' (the default in a project: only inside this session's project, and anything " +
    "tied to this machine or checkout), 'task' (working knowledge of this task), 'global' (say so: true anywhere, " +
    'including facts about a public library, tool or project; no local paths, sessions or hosts).',
  required: false,
} as const;

const SCOPE_FILTER_PARAM = {
  name: 'scope',
  type: 'string',
  description: "Narrow to one scope: 'global', 'project' or 'task'. Omit to see everything available here.",
  required: false,
} as const;

/** Where an entry is filed, as agents name it: `<type>/<topic>`. */
export function entryPath(e: Pick<KnowledgeEntry, 'type' | 'topic'>): string {
  return `${e.type}/${e.topic}`;
}

function scopeLabel(e: Pick<KnowledgeEntry, 'scope' | 'scopeId'>): string {
  return e.scopeId ? `${e.scope}:${e.scopeId}` : e.scope;
}

/**
 * - `brief` (a kb_query hit): what to decide on, and the id to read it by —
 *   no evidence, no tags, a one-line excerpt.
 * - `false`: the longer excerpt with evidence and tags (`kb_query full: true`).
 * - `true`: everything (kb_get).
 */
export function summariseEntry(e: KnowledgeEntry, full: boolean | 'brief'): Record<string, unknown> {
  const out: Record<string, unknown> = {
    id: e.id,
    path: entryPath(e),
    title: e.title,
    scope: scopeLabel(e),
    confidence: e.confidence,
  };
  if (e.relevance !== undefined) {
    out.relevance = e.relevance;
    if (e.relevance >= STRONG_RELEVANCE) out.strong = true;
  }
  const warning = e.status === 'conflict'
    ? `UNRESOLVED CONFLICT — ${e.conflictNote ?? 'two positions; nobody has settled this yet'}`
    : undefined;
  if (full === 'brief') {
    out.excerpt = excerpt(e.content.replace(/\s+/g, ' '), BRIEF_EXCERPT);
    if (warning) out.warning = excerpt(warning, BRIEF_EXCERPT);
    return out;
  }
  out.version = e.version;
  out.updated = e.updatedAt;
  out.content = full ? e.content : excerpt(e.content, 600);
  if (e.status !== 'active') out.status = e.status;
  if (warning) out.warning = warning;
  if (e.evidence) out.evidence = full ? e.evidence : excerpt(e.evidence, 300);
  if (e.tags.length) out.tags = e.tags;
  if (full) {
    if (e.origin) out.origin = e.origin;
    if (e.workingDirectory) out.learnedIn = e.workingDirectory;
    if (e.supersededBy) out.supersededBy = e.supersededBy;
    if (e.note) out.note = e.note;
    out.created = e.createdAt;
  }
  return out;
}

function excerpt(text: string, max: number): string {
  const t = text.trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

function summariseCandidates(c: ConflictCandidates): Record<string, unknown> {
  return {
    examined: c.examined,
    groups: c.groups.map((g) => ({
      path: `${g.type}/${g.topic}`,
      entries: g.entries.map((e) => summariseEntry(e, false)),
    })),
    nearDuplicates: c.nearDuplicates.map((d) => ({
      a: summariseEntry(d.a, false),
      b: summariseEntry(d.b, false),
    })),
    ...(c.omittedGroups ? { omittedGroups: c.omittedGroups, hint: 'More topics hold several entries: narrow with type/topic to see them.' } : {}),
  };
}

/** Hits within RELATIVE_CUTOFF of the best one: the rest answer a neighbouring question. */
function nearTheBest(entries: KnowledgeEntry[]): KnowledgeEntry[] {
  const best = Math.max(...entries.map((e) => e.relevance ?? 0));
  // Relevance is rounded to hundredths; the epsilon keeps 0.83 - 0.05 from excluding 0.78.
  return entries.filter((e) => e.relevance === undefined || e.relevance >= best - RELATIVE_CUTOFF - 1e-9);
}

function topicRow(t: AgentTopic): Record<string, unknown> {
  return { path: t.path, entries: t.entries, ...(t.own ? { own: t.own } : {}), ...(t.conflicts ? { conflicts: t.conflicts } : {}) };
}

type EntryRead = { entry: Record<string, unknown>; relations: Awaited<ReturnType<KnowledgeBase['relationsOf']>> };

/** One entry in full with the history links the reader may follow, or null when it may not read it. */
async function readEntry(kb: KnowledgeBase, id: string): Promise<EntryRead | null> {
  const entry = await kb.get(id);
  if (!entry || !entryIsVisible(entry)) return null;
  const relations = await kb.relationsOf(id);
  for (const key of ['supersededBy', 'supersedes', 'conflictsWith'] as const) {
    const visible: string[] = [];
    for (const relatedId of relations[key]) {
      const related = await kb.get(relatedId);
      if (related && entryIsVisible(related)) visible.push(relatedId);
    }
    relations[key] = visible;
  }
  const summary = summariseEntry(entry, true);
  if (entry.supersededBy && !relations.supersededBy.includes(entry.supersededBy)) delete summary.supersededBy;
  return { entry: summary, relations };
}

/** Leave 1,000 characters below KnowledgeMcpBridge's 40,000-character transport cap. */
const HISTORY_ANSWER_CHARS = 39_000;

/** Render metadata and stored edges as compact rows; full properties remain on KnowledgeBase.history. */
function historyRows(history: KnowledgeHistory, count: number) {
  const shortened = new Set<string>();
  const text = (value: string, max: number, field: string): string => {
    const line = value.replace(/\s+/g, ' ');
    if (line.length <= max) return line;
    shortened.add(field);
    return `${line.slice(0, max)}…`;
  };
  const nodes = history.nodes.slice(0, count);
  const ids = new Set(nodes.map((n) => n.id));
  const edges = history.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  const rows = nodes.map((n) => `${n.id} v${n.version} ${n.status} ${n.updatedAt} ${text(n.path, 100, 'paths')} ${text(n.title, 160, 'titles')}`);
  const links = edges.map((e) => `${e.id} ${e.from} --${e.relation}--> ${e.to} ${text(JSON.stringify(e.properties), 240, 'relation properties')}`);
  const truncated = history.truncated || nodes.length < history.nodes.length;
  const hints: string[] = [];
  if (truncated) hints.push(`The walk stopped at ${nodes.length} nodes.`);
  if (history.hidden) hints.push(`${history.hidden} ${history.hidden === 1 ? 'node is' : 'nodes are'} not visible to you.`);
  if (shortened.size) hints.push(`The displayed ${[...shortened].join(', ')} were shortened.`);
  return {
    id: history.id, note: history.note, nodes: rows, edges: links,
    cycles: history.cycles.filter((e) => ids.has(e.from) && ids.has(e.to)).map((e) => e.id),
    hidden: history.hidden, missing: history.missing, counts: history.counts,
    shown: { nodes: rows.length, edges: links.length },
    truncated,
    ...(hints.length ? { hint: `${hints.join(' ')} Ask kb_get for one node id without history for its full entry and direct links.` } : {}),
    ...(shortened.size ? { displayShortened: true } : {}),
  };
}

/** Fit history-enabled reads without relying on the bridge to cut away provenance or disclosure. */
async function readWithHistory(kb: KnowledgeBase, ids: string[], multiple: boolean): Promise<string> {
  const entries: Array<EntryRead & { history: ReturnType<typeof historyRows> }> = [];
  const unavailable: string[] = [];
  const histories = new Map<EntryRead, KnowledgeHistory>();
  for (const id of ids) {
    try { await requireVisibleEntries(kb, [id]); }
    catch (error) {
      if (!(error instanceof Error) || error.message !== 'Knowledge entry is unavailable in this session scope.') throw error;
      unavailable.push(id);
      continue;
    }
    const history = await kb.history(id, { visibleTo: visibleTo() });
    const entry = summariseEntry((await kb.get(id))!, true);
    const relations: EntryRead['relations'] = { supersededBy: [], supersedes: [], conflictsWith: [] };
    for (const edge of history.edges) {
      if (edge.relation === SUPERSEDES_RELATION) {
        if (edge.to === id) relations.supersededBy.push(edge.from);
        if (edge.from === id) relations.supersedes.push(edge.to);
      } else if (edge.from === id || edge.to === id) relations.conflictsWith.push(edge.from === id ? edge.to : edge.from);
    }
    if (!relations.supersededBy.includes(String(entry.supersededBy))) delete entry.supersededBy;
    const read = { entry, relations, history: historyRows(history, history.nodes.length) };
    histories.set(read, history);
    entries.push(read);
  }
  if (!entries.length) return fail(multiple ? 'None of those knowledge entries is available in this session scope.' : 'Knowledge entry is unavailable in this session scope.');
  const hint = 'History was shortened to fit the transport budget; ask kb_get for one node id, without history, for its full entry and direct links.';
  let truncated = false;
  const serialize = () => ok({
    ...(multiple ? { count: entries.length, entries, ...(unavailable.length ? { unavailable } : {}) } : entries[0]),
    ...(truncated ? { truncated: true, hint } : {}),
  });
  while (serialize().length > HISTORY_ANSWER_CHARS) {
    truncated = true;
    if (entries.length > 1) { entries.pop(); continue; }
    const one = entries[0];
    const row = one.history;
    if (row.nodes.length > 1) {
      one.history = historyRows(histories.get(one)!, row.nodes.length - 1);
      continue;
    }
    if (row.edges.length) {
      row.edges.pop();
      row.shown.edges--;
      row.cycles = row.cycles.filter((id) => row.edges.some((edge) => edge.startsWith(`${id} `)));
      row.truncated = true;
      continue;
    }
    return fail('The entry alone exceeds the history answer budget; request one node without history.', { truncated: true, note: row.note, hint });
  }
  return serialize();
}

/**
 * The keys an entry is filed by, for every tool that takes them: a type from
 * a fixed list and a free topic. There is no subtype: 217 of them indexed
 * nothing (an area here, a project name there), and querying by one missed.
 * The list is in the description rather than a JSON-schema enum so that a
 * variant (`library/gpu`) reaches the code that maps it, through the MCP
 * bridge's validator too; an unknown type is refused with the list.
 */
const TYPE_LIST = KNOWLEDGE_TYPES.join(', ');

const TYPE_PARAM = {
  name: 'type',
  type: 'string',
  description:
    `What kind of entry, one of: ${TYPE_LIST}. 'record' is a dated measurement, a run's result or a decision at ` +
    "a commit: task-scoped unless you say otherwise, and kept apart from claims in kb_query's answers.",
  required: true,
};

const TOPIC_PARAM = {
  name: 'topic',
  type: 'string',
  description: "The subject, free text: 'ggml', 'd3', 'cmake', a project name. Reuse a topic already on file where one fits.",
  required: true,
};

const TYPE_FILTER_PARAM = {
  ...TYPE_PARAM,
  description: `Only this kind: ${TYPE_LIST}. Records (dated measurements, run results) come back only when asked for this way.`,
  required: false,
};

const TOPIC_FILTER_PARAM = {
  ...TOPIC_PARAM,
  description: "Only this subject (exact, case-insensitive): 'ggml', 'd3', 'cmake', a project name…",
  required: false,
};

const PATH_PARAMS = [TYPE_FILTER_PARAM, TOPIC_FILTER_PARAM];

const QUERY_TYPE_PARAM = {
  ...TYPE_FILTER_PARAM,
  description:
    `Only this kind: ${TYPE_LIST}. Records (dated measurements, run results) fill \`entries\` only when asked for ` +
    'this way; without a type, a question lists up to two under `records`.',
};

/** What a question without a type returns under `records`, at most. */
const QUESTION_RECORDS = 2;
const RECORDS_NOTE = 'A record is a dated measurement from one run, not a standing claim: read it before treating it as current.';

/** A search a new part of an answer depends on: when it fails, the answer is what it was without it. */
async function tryQuery(kb: KnowledgeBase, query: Parameters<KnowledgeBase['query']>[0]): Promise<KnowledgeEntry[]> {
  try {
    return await kb.query(query);
  } catch {
    return [];
  }
}

/** A record as a question returns it: the brief hit, plus the day it was last filed. */
function summariseRecord(e: KnowledgeEntry, full: boolean | 'brief'): Record<string, unknown> {
  const out = summariseEntry(e, full);
  if (full === 'brief') out.updated = e.updatedAt.slice(0, 10);
  return out;
}

/** The note on the hits a question found once its type/topic filter was dropped. */
function relaxedNote(type: string | undefined, topic: string | undefined): string {
  const what = [type ? `of type '${type}'` : '', topic ? `under topic '${topic}'` : ''].filter(Boolean).join(' ');
  return `Nothing ${what} matched; these are the closest outside ${type && topic ? 'those filters' : 'that filter'}.`;
}

function makeTools(originOverride?: string): Tool[] {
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

  const kbQuery: Tool = {
    name: 'kb_query',
    description:
      'Look up what the shared knowledge base holds about a subject BEFORE relying on how a library, tool, API or ' +
      'project behaves. Ask a free-text question, filter by type/topic (exact, case-insensitive), or both. Returns ' +
      'current entries only. A question returns only entries relevant to it, closest first, and none when nothing ' +
      "is; with neither a question nor a filter it returns this project's and task's own entries. A question " +
      `without a type also lists up to ${QUESTION_RECORDS} relevant records (dated measurements from earlier runs) ` +
      'under `records`, apart from `entries`. When a type/topic filter leaves a question with no hits, the closest ' +
      'hits outside the filter come back instead, and `note` says so. Each hit is brief: ' +
      'id, path (type/topic), title, scope, confidence, relevance and a one-line excerpt. `strong` marks a close ' +
      'match (relevance 0.80 or more); a hit with a `warning` is an unresolved conflict. The excerpt is not the ' +
      'claim: read the entries you will rely on in full with kb_get (`ids` reads several at once). Call kb_topics ' +
      'to see what is on file.',
    parameters: [
      QUERY_TYPE_PARAM,
      TOPIC_FILTER_PARAM,
      { name: 'question', type: 'string', description: 'What you want to know, in plain words; matched by meaning.', required: false },
      SCOPE_FILTER_PARAM,
      { name: 'limit', type: 'integer', description: `Max hits (default ${QUERY_LIMIT}, max ${QUERY_MAX}).`, required: false },
      {
        name: 'full',
        type: 'boolean',
        description: 'Return each hit with a longer excerpt, its evidence and tags instead of the brief form. Rarely needed: kb_get reads entries whole.',
        required: false,
      },
    ],
    executor: withBase(async (kb, args) => {
      const question = str(args.question);
      const scope = readScope(args.scope);
      const filters = { type: resolveReadType(str(args.type)), topic: str(args.topic), scope, visibleTo: visibleTo() };
      // Neither a question nor a filter: the reader's own knowledge, never a slice of the whole global pool.
      const ownOnly = !question && !filters.type && !filters.topic && scope !== 'global';
      // A named topic is what the reader asked for; the question only ranks it.
      const floor = getKnowledgeConfig().minRelevance;
      const minRelevance = question && !filters.topic ? floor : undefined;
      const limit = count(args.limit, QUERY_LIMIT, QUERY_MAX);
      const mode = flag(args.full) ? false : 'brief';
      const found = await kb.query({ ...filters, text: question, minRelevance, ownOnly, limit });
      let entries = minRelevance === undefined ? found : nearTheBest(found);

      // A filter that leaves a question with nothing is asked once more
      // without it: question + filter came back empty for 21% of queries,
      // against 6% unfiltered, and an empty answer reads as "nothing on file"
      // (week to 2026-11-01). Hits without a relevance came from word
      // overlap, with no floor to hold them to, and are not offered.
      let relaxed: string | undefined;
      if (question && entries.length === 0 && (filters.type || filters.topic)) {
        const wider = await tryQuery(kb, { scope, visibleTo: filters.visibleTo, text: question, minRelevance: floor, limit });
        const hits = wider.filter((e) => e.relevance !== undefined && e.relevance >= floor);
        if (hits.length > 0) {
          entries = nearTheBest(hits);
          relaxed = relaxedNote(filters.type, filters.topic);
        }
      }

      // Records are not claims, so they stay out of `entries`, but a question
      // shows the closest few apart: 46% of the week's new entries were
      // records, hidden from every untyped question and still refusing writes.
      // They are matched to the question alone, held to the floor even when a
      // topic was named: the measurement asked about may be filed under the
      // campaign's topic, not the reader's. Asked for by type, they are the
      // entries already.
      const records = question && !filters.type
        ? nearTheBest((await tryQuery(kb, {
          type: RECORD_TYPE, scope, visibleTo: filters.visibleTo, text: question, minRelevance: floor, limit: QUESTION_RECORDS,
        })).filter((e) => e.relevance !== undefined && e.relevance >= floor))
        : [];

      const result: Record<string, unknown> = {
        count: entries.length,
        entries: entries.map((e) => summariseEntry(e, mode)),
      };
      const notes: string[] = [];
      if (relaxed) {
        notes.push(relaxed);
      } else if (question && entries.length === 0 && records.length > 0) {
        notes.push('No standing claim on file is relevant to that question; records from earlier runs are (under `records`).');
      } else if (question && entries.length === 0) {
        const [closest] = minRelevance === undefined ? [] : await kb.query({ ...filters, text: question, limit: 1 });
        notes.push(closest
          ? `Nothing on file is relevant to that question (the closest, "${closest.title}", has relevance ${closest.relevance ?? '?'}). Carry on without it, and record what you establish.`
          : 'Nothing on file matches that question. Carry on without it, and record what you establish.');
      } else if (ownOnly) {
        notes.push(`This project's and task's own knowledge${entries.length ? '' : ' (none yet)'}. Global knowledge comes back for a question or a type/topic; kb_topics shows what areas exist.`);
      }
      if (question && kb.usesKeywordSearch()) {
        notes.splice(0, notes.length, 'Semantic search is unavailable; these are keyword matches without calibrated relevance. An empty answer does not establish that nothing relevant is on file.');
        result.searchMode = 'keyword';
      }
      if (records.length > 0) notes.push(RECORDS_NOTE);
      if (notes.length > 0) result.note = notes.join(' ');
      if (records.length > 0) result.records = records.map((e) => summariseRecord(e, mode));
      return ok(result);
    }),
  };

  const kbGet: Tool = {
    name: 'kb_get',
    description:
      'Read knowledge entries in full: the claim, its evidence, tags and provenance, with the history links (what ' +
      'superseded it, what it superseded, what it holds in conflict). This is how to read the hits kb_query ' +
      `returned: \`id\` for one, or \`ids\` (comma-separated, up to ${GET_MAX}) for several in one call. Set history=true for bounded provenance (not valid-time history).`,
    parameters: [
      { name: 'id', type: 'string', description: 'Entry id.', required: false },
      { name: 'ids', type: 'string', description: `Several entry ids, comma-separated (up to ${GET_MAX}).`, required: false },
      { name: 'history', type: 'boolean', description: 'Append bounded provenance, not valid-time history (default false).', required: false },
    ],
    executor: withBase(async (kb, args) => {
      const ids = [...new Set([str(args.id), ...(list(args.ids) ?? [])].filter((id): id is string => !!id))];
      if (ids.length === 0) return fail('`id` or `ids` is required.');
      if (ids.length > GET_MAX) return fail(`At most ${GET_MAX} entries per call (got ${ids.length}); read the rest in another call.`);
      if (args.history === true) return readWithHistory(kb, ids, args.ids !== undefined);
      if (args.ids === undefined) {
        const one = await readEntry(kb, ids[0]);
        return one ? ok(one) : fail('Knowledge entry is unavailable in this session scope.');
      }
      const read = await Promise.all(ids.map((id) => readEntry(kb, id)));
      const entries = read.filter((r): r is EntryRead => !!r);
      const unavailable = ids.filter((_, i) => !read[i]);
      if (entries.length === 0) return fail('None of those knowledge entries is available in this session scope.');
      return ok({ count: entries.length, entries, ...(unavailable.length ? { unavailable } : {}) });
    }),
  };

  const kbTopics: Tool = {
    name: 'kb_topics',
    description:
      "See what the knowledge base has on file. Without arguments: this project's and task's topics, and every area " +
      `(type) with its size. With a type (or a scope): that area's topics, largest first, ${TOPICS_PAGE} to a page.`,
    parameters: [
      TYPE_FILTER_PARAM,
      SCOPE_FILTER_PARAM,
      { name: 'page', type: 'integer', description: 'Which page of the area, from 1.', required: false },
    ],
    executor: withBase(async (kb, args) => {
      const type = resolveReadType(str(args.type));
      const scope = readScope(args.scope);
      const topics = await kb.topics({ type, scope, visibleTo: visibleTo() });
      if (type || scope) {
        const rows = agentTopics(topics).sort((a, b) => b.entries - a.entries || a.path.localeCompare(b.path));
        const pages = Math.max(1, Math.ceil(rows.length / TOPICS_PAGE));
        const page = count(args.page, 1, pages);
        return ok({
          ...(type ? { area: type } : {}),
          count: rows.length,
          page,
          pages,
          topics: rows.slice((page - 1) * TOPICS_PAGE, page * TOPICS_PAGE).map(topicRow),
          ...(page < pages ? { next: `Call again with page=${page + 1} for the next ${TOPICS_PAGE}, or ask kb_query a question.` } : {}),
        });
      }
      const here = agentTopics(topics)
        .filter((t) => t.own)
        .sort((a, b) => b.own - a.own || a.path.localeCompare(b.path));
      return ok({
        here: here.slice(0, HERE_SHOWN).map(({ path, own, conflicts }) => ({ path, entries: own, ...(conflicts ? { conflicts } : {}) })),
        ...(here.length > HERE_SHOWN ? { hereMore: here.length - HERE_SHOWN } : {}),
        everywhere: topicAreas(topics),
        note: "'here' is this project's and task's own knowledge. 'everywhere' is all of it, by area (type): pass a type to list an area's topics, or ask kb_query a question.",
      });
    }),
  };

  const kbAdd: Tool = {
    name: 'kb_add',
    description:
      'Record durable knowledge you established and the base did not have: a claim (what is true, for which ' +
      'version, with what caveats), how you verified it, and how sure you are. Query first — if an entry already ' +
      'covers it, use kb_update instead; an add that nearly repeats an entry you can see is refused, naming it. ' +
      "Not for session or project state. A dated measurement, a run's result or a decision at a commit is type 'record'.",
    parameters: [
      TYPE_PARAM,
      TOPIC_PARAM,
      { name: 'title', type: 'string', description: 'One line naming the claim.', required: true },
      {
        name: 'content',
        type: 'string',
        description: 'The claim in full, including version and caveats: one claim, at most 4,000 characters (aim for 1,500 or less). Markdown is fine.',
        required: true,
      },
      { name: 'evidence', type: 'string', description: 'How it was established: sources, files, commands, what was observed.', required: false },
      { name: 'confidence', type: 'string', description: "'verified' (checked against source or by running it), 'likely', or 'unverified'.", required: false },
      { name: 'tags', type: 'string', description: 'Comma-separated tags.', required: false },
      SCOPE_PARAM,
      {
        name: 'distinct_from',
        type: 'string',
        description:
          'Only after this add was refused as a near-duplicate: the id(s) it named (comma-separated), to file the ' +
          'new claim anyway. Needs `difference`.',
        required: false,
      },
      {
        name: 'difference',
        type: 'string',
        description: 'With distinct_from: how the new claim differs from that entry, in a sentence. Recorded on the new entry.',
        required: false,
      },
    ],
    executor: withBase(async (kb, args) => {
      // Resolved here only to pick a record's default scope; addChecked resolves it again and says so when it mapped one.
      const where = writeScope(args.scope, resolveAgentType(str(args.type)).type);
      checkGlobalFields(where.scope, ...['title', 'content', 'evidence', 'tags', 'topic', 'difference'].map((key) => str(args[key])));
      const distinctFrom = list(args.distinct_from);
      const result = await kb.addChecked(
        {
          ...where,
          type: str(args.type) ?? '',
          topic: str(args.topic) ?? '',
          title: str(args.title) ?? '',
          content: str(args.content) ?? '',
          evidence: str(args.evidence),
          confidence: confidence(args.confidence),
          tags: list(args.tags),
          origin: originOverride ?? origin(),
          workingDirectory: workingDirectory(),
        },
        {
          visibleTo: visibleTo(),
          ...(distinctFrom?.length ? { distinctFrom: { ids: distinctFrom, difference: str(args.difference) } } : {}),
        },
      );
      if (!result.added) {
        const { id, title, path, relevance } = result.duplicateOf;
        return fail(`Not added: ${result.reason}`, {
          duplicateOf: { id, title, path, relevance },
          hint:
            `If that entry is missing something or is out of date, kb_update it (id '${id}') with a reason instead of ` +
            `adding a second copy. Only if this claim really is a different one, call kb_add again with ` +
            `distinct_from '${id}' and difference saying how it differs.`,
        });
      }
      const { entry, related, hints } = result;
      return ack(entry, {
        scope: scopeLabel(entry),
        ...(related.length ? { related: related.map(({ id, title, relevance }) => ({ id, title, relevance })) } : {}),
        ...(hints.length ? { hint: hints.join(' ') } : {}),
      });
    }),
  };

  const kbUpdate: Tool = {
    name: 'kb_update',
    description:
      'Correct or refine an existing entry. Creates a new version that replaces it (the old one is kept as history), ' +
      'so say WHY in `reason`. Updating a conflict entry settles the conflict.',
    parameters: [
      { name: 'id', type: 'string', description: 'The entry to replace.', required: true },
      { name: 'reason', type: 'string', description: 'What was wrong or missing, and what changed.', required: true },
      { name: 'content', type: 'string', description: 'New claim text (full replacement, at most 4,000 characters).', required: false },
      { name: 'title', type: 'string', description: 'New title.', required: false },
      { name: 'evidence', type: 'string', description: 'New evidence (full replacement).', required: false },
      { name: 'confidence', type: 'string', description: "'verified', 'likely' or 'unverified'.", required: false },
      { name: 'tags', type: 'string', description: 'Comma-separated tags (full replacement).', required: false },
      { ...TYPE_PARAM, description: `Re-file as another kind: ${TYPE_LIST}.`, required: false },
      { ...TOPIC_PARAM, description: 'Re-file under another topic.', required: false },
      {
        name: 'scope',
        type: 'string',
        description:
          "Re-file into another scope: 'global', 'project' or 'task'. Use when an entry turns out to be narrower " +
          'or broader than it was recorded as.',
        required: false,
      },
      {
        name: 'project',
        type: 'string',
        description:
          "Which project a 'project' scope means, by id or name, when it is not this session's own; with `scope` " +
          'omitted it means the same thing. This is how an entry recorded under the wrong project is moved, and how ' +
          'a global entry that turns out to hold only in one project is filed there.',
        required: false,
      },
    ],
    executor: withBase(async (kb, args) => {
      const id = str(args.id);
      if (!id) return fail('`id` is required.');
      await requireVisibleEntries(kb, [id]);
      const refile = str(args.scope) || str(args.project) ? writeScope(args.scope, undefined, args.project) : {};
      const current = (await kb.get(id))!;
      if (current.type === 'skill' || current.type === 'skill-file') return fail('Use skill_update to version a skill and its files together.');
      checkGlobalFields(refile.scope ?? current.scope,
        str(args.title) ?? current.title, str(args.content) ?? current.content,
        str(args.evidence) ?? current.evidence, str(args.tags) ?? current.tags.join(','),
        str(args.topic) ?? current.topic, str(args.reason));
      const { entry, hints } = await kb.updateChecked(
        id,
        {
          content: str(args.content),
          title: str(args.title),
          evidence: str(args.evidence),
          confidence: confidence(args.confidence),
          tags: list(args.tags),
          type: str(args.type),
          topic: str(args.topic),
          ...refile,
        },
        str(args.reason) ?? '',
        originOverride ?? origin(),
        { visibleTo: visibleTo() },
      );
      return ack(entry, { scope: scopeLabel(entry), supersedes: id, ...(hints.length ? { hint: hints.join(' ') } : {}) });
    }),
  };

  const kbRetire: Tool = {
    name: 'kb_retire',
    description: 'Take an entry out of circulation without a replacement (it was wrong, or the subject no longer exists). Kept as history.',
    parameters: [
      { name: 'id', type: 'string', description: 'The entry to retire.', required: true },
      { name: 'reason', type: 'string', description: 'Why.', required: true },
    ],
    executor: withBase(async (kb, args) => {
      const id = str(args.id);
      if (!id) return fail('`id` is required.');
      await requireVisibleEntries(kb, [id]);
      const entry = await kb.retire(id, str(args.reason) ?? '');
      return ack(entry, { status: entry.status });
    }),
  };

  const kbFindConflicts: Tool = {
    name: 'kb_find_conflicts',
    description:
      'Survey the base for consolidation work: every type/topic with more than one current entry (they may ' +
      'agree, overlap, or contradict — read them), plus pairs of entries that read alike although filed under ' +
      'different topics. Narrow with type/topic.',
    parameters: [...PATH_PARAMS, SCOPE_FILTER_PARAM],
    executor: withBase(async (kb, args) => {
      const candidates = await kb.findConflictCandidates({
        type: resolveReadType(str(args.type)),
        topic: str(args.topic),
        scope: readScope(args.scope),
        visibleTo: visibleTo(),
      });
      return ok(summariseCandidates(candidates));
    }),
  };

  const kbResolve: Tool = {
    name: 'kb_resolve',
    description:
      'Settle a contradiction on evidence: the winner stays current, the losers are superseded by it. ' +
      'Also settles a conflict entry when the winner is one. Say what evidence decided it.',
    parameters: [
      { name: 'winner_id', type: 'string', description: 'The entry that is right.', required: true },
      { name: 'loser_ids', type: 'string', description: 'Comma-separated ids of the entries it replaces.', required: true },
      { name: 'reason', type: 'string', description: 'The evidence that decided it.', required: true },
    ],
    executor: withBase(async (kb, args) => {
      const winnerId = str(args.winner_id);
      const loserIds = list(args.loser_ids) ?? [];
      if (!winnerId) return fail('`winner_id` is required.');
      await requireVisibleEntries(kb, [winnerId, ...loserIds]);
      await refuseSkillCuration(kb, [winnerId, ...loserIds]);
      const entry = await kb.resolve({ winnerId, loserIds, reason: str(args.reason) ?? '', origin: originOverride ?? origin() });
      return ack(entry, { superseded: loserIds.filter((l) => l !== winnerId) });
    }),
  };

  const kbMerge: Tool = {
    name: 'kb_merge',
    description:
      'Fold several entries that say the same thing into one: a new entry replaces them all. Write the merged claim ' +
      'in full; evidence, confidence and tags default to the combination of the sources.',
    parameters: [
      { name: 'ids', type: 'string', description: 'Comma-separated ids of the entries to merge (at least two).', required: true },
      { name: 'title', type: 'string', description: 'Title of the merged entry.', required: true },
      { name: 'content', type: 'string', description: 'The merged claim in full.', required: true },
      { name: 'reason', type: 'string', description: 'Why these are one entry.', required: true },
      { name: 'evidence', type: 'string', description: 'Merged evidence; defaults to the sources’ evidence combined.', required: false },
      { name: 'confidence', type: 'string', description: "'verified', 'likely' or 'unverified'; defaults to the strongest source.", required: false },
    ],
    executor: withBase(async (kb, args) => {
      const ids = list(args.ids) ?? [];
      await requireVisibleEntries(kb, ids);
      await refuseSkillCuration(kb, ids);
      const sources = await Promise.all(ids.map((id) => kb.get(id)));
      checkClaimContent(str(args.content) ?? '');
      checkGlobalFields(sources[0]?.scope, str(args.title), str(args.content), str(args.reason), str(args.conflict_note),
        str(args.evidence) ?? sources.map((e) => e?.evidence ?? '').join('\n'),
        ...sources.map((e) => e?.tags.join(',')), sources[0]?.topic);
      const entry = await kb.merge({
        ids,
        title: str(args.title) ?? '',
        content: str(args.content) ?? '',
        evidence: str(args.evidence),
        confidence: confidence(args.confidence),
        reason: str(args.reason) ?? '',
        origin: originOverride ?? origin(),
      });
      return ack(entry, { superseded: [...new Set(ids)] });
    }),
  };

  const kbFlagConflict: Tool = {
    name: 'kb_flag_conflict',
    description:
      'The entries contradict each other and the evidence you could obtain does NOT settle it: replace them with one ' +
      'consolidated entry that states both positions fairly, flagged for the user to decide. Queries will return ' +
      'it with a warning until someone resolves it (kb_resolve or kb_update).',
    parameters: [
      { name: 'ids', type: 'string', description: 'Comma-separated ids of the contradicting entries (at least two).', required: true },
      { name: 'title', type: 'string', description: 'Title of the consolidated entry.', required: true },
      { name: 'content', type: 'string', description: 'Both positions, each with the evidence it has.', required: true },
      { name: 'conflict_note', type: 'string', description: 'What is disputed and what would settle it — the message the user sees.', required: true },
    ],
    executor: withBase(async (kb, args) => {
      const ids = list(args.ids) ?? [];
      await requireVisibleEntries(kb, ids);
      await refuseSkillCuration(kb, ids);
      const sources = await Promise.all(ids.map((id) => kb.get(id)));
      checkClaimContent(str(args.content) ?? '');
      checkGlobalFields(sources[0]?.scope, str(args.title), str(args.content), str(args.reason), str(args.conflict_note),
        sources.map((e) => e?.evidence ?? '').join('\n'),
        ...sources.map((e) => e?.tags.join(',')), sources[0]?.topic);
      const entry = await kb.flagConflict({
        ids,
        title: str(args.title) ?? '',
        content: str(args.content) ?? '',
        conflictNote: str(args.conflict_note) ?? '',
        origin: originOverride ?? origin(),
      });
      return ack(entry, { status: entry.status, superseded: [...new Set(ids)] });
    }),
  };

  const kbPendingConflicts: Tool = {
    name: 'kb_pending_conflicts',
    description: 'List every unresolved conflict entry — what the user still owes a decision on.',
    parameters: [],
    executor: withBase(async (kb) => {
      const entries = await kb.pendingConflicts({ visibleTo: visibleTo() });
      return ok({ count: entries.length, entries: entries.map((e) => summariseEntry(e, true)) });
    }),
  };

  return [
    kbQuery, kbGet, kbTopics,
    kbAdd, kbUpdate, kbRetire,
    kbFindConflicts, kbResolve, kbMerge, kbFlagConflict, kbPendingConflicts,
    ...makeActivityTools(originOverride, origin),
    ...makeGuidelineTools(originOverride),
    ...makeSkillTools(originOverride),
  ];
}

export function createKnowledgeBasePlugin(originOverride?: string): NativePlugin {
  const tools = makeTools(originOverride);
  return {
    name: KNOWLEDGE_PLUGIN_NAME,
    version: '1.0.0',
    description: 'Shared, persistent knowledge base (Grizabella): claims filed by type / topic, with evidence and history.',
    abilities: {
      [KNOWLEDGE_READ_ABILITY]: ['kb_query', 'kb_get', 'kb_topics', ...ACTIVITY_READ_TOOLS, ...GUIDELINE_READ_TOOLS, ...SKILL_READ_TOOLS],
      [KNOWLEDGE_WRITE_ABILITY]: ['kb_add', 'kb_update', 'kb_retire', ...ACTIVITY_WRITE_TOOLS, ...GUIDELINE_WRITE_TOOLS, ...SKILL_WRITE_TOOLS],
      [KNOWLEDGE_CURATE_ABILITY]: ['kb_find_conflicts', 'kb_resolve', 'kb_merge', 'kb_flag_conflict', 'kb_pending_conflicts'],
    },
    tools,
    initialize: (ctx) => {
      configureKnowledgeBase(resolveKnowledgeConfig(ctx.config, ctx.env));
    },
  };
}
