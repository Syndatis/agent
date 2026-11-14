/**
 * The knowledge base proper: entries filed by type / subtype / topic, versioned
 * by supersession, searchable by metadata and by meaning, with the curation
 * operations the consolidation workflow needs — resolve one claim over
 * another, merge duplicates, or record an unsettled conflict as one flagged
 * entry. Everything durable lives in the store; this class only knows the
 * schema and the rules.
 */
import { randomUUID } from 'node:crypto';

import { MetadataCachingStore } from './MetadataCache.js';
import { SKILL_FILE_TYPE, SKILL_TYPE, skillMetadata, skillSearchText } from './skill-format.js';
import {
  checkClaimContent,
  DEFAULT_SUBTYPE,
  KNOWLEDGE_TYPES,
  RECORD_TYPE,
  recordHint,
  resolveAgentType,
  similarTopics,
} from './taxonomy.js';
import type {
  AgentAddResult,
  AgentWriteOptions,
  ConflictCandidates,
  ConflictGroup,
  EntryMetadata,
  KnowledgeConfidence,
  KnowledgeEntry,
  KnowledgeEntryChanges,
  KnowledgeHistory,
  KnowledgeHistoryEdge,
  KnowledgeHistoryOptions,
  KnowledgeQuery,
  KnowledgeScope,
  KnowledgeStatus,
  KnowledgeStore,
  KnowledgeTopic,
  NearDuplicate,
  NewKnowledgeEntry,
  RelatedEntry,
  ScopeSummary,
  ScopeVisibility,
  StoreObject,
  StorePropertyDef,
  StoreRelation,
} from './types.js';

/**
 * The scoped schema. Grizabella creates an object type once and cannot add a
 * column to it later, so giving entries a scope meant a new type — and a
 * migration, since the old one holds knowledge worth keeping. Everything
 * written before scopes existed migrates in as `global`, which is what it
 * effectively was.
 */
export const KNOWLEDGE_OBJECT_TYPE = 'KnowledgeEntryV2';
export const KNOWLEDGE_EMBEDDING = 'KnowledgeEntryV2_search';
export const SUPERSEDES_RELATION = 'SUPERSEDES_V2';
export const CONFLICTS_WITH_RELATION = 'CONFLICTS_WITH_V2';
/** The pre-scope schema, read once to migrate it and never written to again. */
export const KNOWLEDGE_OBJECT_TYPE_V1 = 'KnowledgeEntry';
export const SUPERSEDES_RELATION_V1 = 'SUPERSEDES';
export const CONFLICTS_WITH_RELATION_V1 = 'CONFLICTS_WITH';
/** Grizabella's own default; changing it later invalidates every stored vector. */
export const DEFAULT_EMBEDDING_MODEL = 'huggingface/mixedbread-ai/mxbai-embed-large-v1';

/**
 * Calibrated on the live base (2026-10-21, mxbai-embed-large-v1, 4,800
 * vectors): the best hit for a question the base can answer sat at relevance
 * 0.77–0.88, for an unrelated one (cooking, tax law, election statistics) at
 * 0.53–0.67; within an answer, hits past ~0.74 stop being about the subject.
 * The engine stores every vector at norm 17.42 and searches by squared L2, so
 * distance = 607 · (1 − cosine).
 */
export const DEFAULT_MIN_RELEVANCE = 0.74;
export const DEFAULT_SIMILARITY_SCALE = 607.15;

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

/**
 * The types that are not claims: untyped queries, the topic index and
 * consolidation skip them. Records (taxonomy.RECORD_TYPE) are among them: a
 * campaign's dated measurements are a log of one moment each, not claims to
 * crowd answers with or to group as conflicts.
 */
const NON_CLAIM_TYPES = new Set([ACTIVITY_LOG_TYPE, GUIDELINE_TYPE, RECORD_TYPE, SKILL_TYPE, SKILL_FILE_TYPE]);

/** Types written only by their own tools, never compared with what an agent files through kb_add. */
const INTERNAL_TYPES = new Set([ACTIVITY_LOG_TYPE, GUIDELINE_TYPE, SKILL_TYPE, SKILL_FILE_TYPE]);

/**
 * Whether a read that did not name a type should skip the non-claim types
 * (the activity log, guidelines, records). The owner's view shows everything;
 * `includeRecords` lets records through with the claims.
 */
export function hidesActivity(
  query: { type?: string; includeAllScopes?: boolean; includeRecords?: boolean },
): (entry: Pick<KnowledgeEntry, 'type'>) => boolean {
  if (query.type?.trim() || query.includeAllScopes) return () => true;
  if (query.includeRecords) return (entry) => !INTERNAL_TYPES.has(entry.type);
  return (entry) => !NON_CLAIM_TYPES.has(entry.type);
}

/** Whether an entry is a claim, the only thing consolidation works on. */
export function isClaim(entry: Pick<KnowledgeEntry, 'type'>): boolean {
  return hidesActivity({})(entry);
}

const CONFIDENCES: KnowledgeConfidence[] = ['verified', 'likely', 'unverified'];
const SCOPES: KnowledgeScope[] = ['global', 'project', 'task'];
const LIVE: KnowledgeStatus[] = ['active', 'conflict'];
const DEFAULT_QUERY_LIMIT = 8;
const MAX_QUERY_LIMIT = 50;
/** What the user's own view may pull back; see `KnowledgeQuery.includeAllScopes`. */
const MAX_OWNER_QUERY_LIMIT = 500;
/** Live entries scanned for cross-topic near-duplicates in one consolidation survey. */
const MAX_DUPLICATE_SCAN = 150;
const NEAR_DUPLICATE_NEIGHBOURS = 3;
/** Topic groups a survey returns with their entries; the rest are counted. */
const MAX_CONFLICT_GROUPS = 40;
/**
 * .synagent/artifacts/kb-audit-2026-11-14/report.md, section 5, measured
 * 42 ancestor nodes and 357 merge revisions. 64 reads cover that depth with
 * headroom; 128 is the hard
 * work ceiling. kb_get separately fits serialized answers below the bridge's
 * 40,000-character cap, since metadata and relation reasons have no size bound.
 */
export const DEFAULT_HISTORY_NODES = 64;
export const MAX_HISTORY_NODES = 128;

/**
 * Grizabella's vector table holds only the embedding, not the object's
 * properties, so a similarity search cannot be filtered server-side: fetch
 * more than needed and filter here.
 */
const SIMILARITY_OVERFETCH = 4;
const SIMILARITY_OVERFETCH_FLOOR = 20;
/** What a superseded version embeds, so history stops competing with current claims. */
const SUPERSEDED_SEARCH_TEXT = '[superseded]';

/**
 * The duplicate probe on an agent's kb_add, in the relevance units kb_query
 * reports. Measured on the live base (2026-10-24, 80 kb_adds re-asked through
 * /api/knowledge/entries, i.e. KnowledgeBase.query with the same scale): 14
 * had an older entry at 0.92 or above, mostly the same claim twice; 43 at
 * 0.85 or above, mostly successive measurements of one campaign. The first
 * are refused, the second accepted with the neighbours named.
 */
export const DUPLICATE_RELEVANCE = 0.92;
export const RELATED_RELEVANCE = 0.85;
/**
 * The probe asks with the first 400 characters of title + content, the shape
 * the thresholds above were measured with; asked another way, the scores move
 * and the thresholds no longer mean what was measured.
 */
export const DUPLICATE_PROBE_CHARS = 400;
const DUPLICATE_PROBE_LIMIT = 5;
/** An override's `difference` has to say something; "different" does not. */
const MIN_DIFFERENCE_CHARS = 20;

export interface KnowledgeBaseOptions {
  embeddingModel?: string;
  /** relevance = 1 − distance / this (see DEFAULT_SIMILARITY_SCALE). */
  similarityScale?: number;
}

/** The widest a relevance-gated search looks before giving up on finding more. */
const MAX_SIMILAR_FETCH = 800;

export interface ResolveInput {
  winnerId: string;
  loserIds: string[];
  reason: string;
  origin?: string;
}

export interface MergeInput {
  ids: string[];
  title: string;
  content: string;
  evidence?: string;
  confidence?: KnowledgeConfidence;
  tags?: string[];
  reason: string;
  origin?: string;
}

export interface FlagConflictInput {
  ids: string[];
  title: string;
  /** Both positions, stated fairly, with the evidence each has. */
  content: string;
  /** What is disputed and what would settle it — this is what the user sees. */
  conflictNote: string;
  origin?: string;
}

export class KnowledgeBase {
  private schemaReady: Promise<void> | null = null;
  /** A failed semantic search falls back until the engine connection changes. */
  private similarityUnavailable = false;
  private similarityFailureEpoch: number | undefined;
  /** Every write goes through it, which is what keeps the topic index current without re-reading the base. */
  private readonly store: MetadataCachingStore;

  constructor(
    store: KnowledgeStore,
    private readonly options: KnowledgeBaseOptions = {},
  ) {
    this.store = new MetadataCachingStore(store, KNOWLEDGE_OBJECT_TYPE, entryMetadata);
  }

  usesKeywordSearch(): boolean {
    return this.similarityUnavailable;
  }

  private canSearchByMeaning(): boolean {
    if (this.similarityUnavailable && this.store.connectionEpoch() !== this.similarityFailureEpoch) {
      this.similarityUnavailable = false;
    }
    return !this.similarityUnavailable;
  }

  /** Create the object type, relation types and embedding once per store. */
  async ensureSchema(): Promise<void> {
    if (!this.schemaReady) {
      this.schemaReady = this.createSchema().catch((err) => {
        this.schemaReady = null;
        throw err;
      });
    }
    return this.schemaReady;
  }

  private async createSchema(): Promise<void> {
    const types = await this.store.listObjectTypes();
    if (!types.includes(KNOWLEDGE_OBJECT_TYPE)) await this.createTypes();
    // Idempotent and resumable: it skips what is already across, so a
    // migration cut short half way finishes on the next start.
    if (types.includes(KNOWLEDGE_OBJECT_TYPE_V1)) await this.migrateFromV1();
  }

  private async createTypes(): Promise<void> {
    const text = (name: string, extra: Partial<StorePropertyDef> = {}): StorePropertyDef => ({
      name,
      data_type: 'TEXT',
      is_nullable: true,
      ...extra,
    });
    await this.store.createObjectType({
      name: KNOWLEDGE_OBJECT_TYPE,
      description: 'A claim the agents established, filed by type / subtype / topic.',
      properties: [
        text('type', { is_nullable: false, is_indexed: true }),
        text('subtype', { is_nullable: false, is_indexed: true }),
        text('topic', { is_nullable: false, is_indexed: true }),
        text('title', { is_nullable: false }),
        text('content', { is_nullable: false }),
        text('search_text', { is_nullable: false, description: 'title + content, what the embedding is built from' }),
        text('evidence'),
        text('confidence', { is_nullable: false }),
        text('status', { is_nullable: false, is_indexed: true }),
        text('conflict_note'),
        text('tags'),
        text('origin'),
        text('scope', { is_nullable: false, is_indexed: true, description: "'global' | 'project' | 'task'" }),
        text('scope_id', { is_indexed: true, description: 'project id or task id; empty for global' }),
        text('working_directory', { description: 'where it was learned — provenance, not scope' }),
        { name: 'version', data_type: 'INTEGER', is_nullable: false },
        text('superseded_by'),
        text('note'),
        text('created_at', { is_nullable: false }),
        text('updated_at', { is_nullable: false }),
      ],
    });
    await this.store.createRelationType({
      name: SUPERSEDES_RELATION,
      description: 'The source entry replaces the target entry.',
      source_object_type_names: [KNOWLEDGE_OBJECT_TYPE],
      target_object_type_names: [KNOWLEDGE_OBJECT_TYPE],
      properties: [text('reason')],
    });
    await this.store.createRelationType({
      name: CONFLICTS_WITH_RELATION,
      description: 'The source (a consolidated conflict entry) carries the target as one unsettled position.',
      source_object_type_names: [KNOWLEDGE_OBJECT_TYPE],
      target_object_type_names: [KNOWLEDGE_OBJECT_TYPE],
      properties: [text('note')],
    });
    await this.store.createEmbeddingDefinition({
      name: KNOWLEDGE_EMBEDDING,
      object_type_name: KNOWLEDGE_OBJECT_TYPE,
      source_property_name: 'search_text',
      embedding_model: this.options.embeddingModel ?? DEFAULT_EMBEDDING_MODEL,
      description: 'Semantic index over title + content.',
    });
  }

  /**
   * Copy the pre-scope entries in as global knowledge, with their history
   * links. Best-effort per entry: one unreadable row (or a graph tier that is
   * down) must not stop the rest from coming across, because the alternative
   * is a base that looks empty.
   */
  private async migrateFromV1(): Promise<void> {
    const legacy = await this.store.findObjects(KNOWLEDGE_OBJECT_TYPE_V1, {});
    if (legacy.length === 0) return;
    // The metadata cache's first read, which the topic index needs anyway: the
    // full fetch this used to make ran on every start while V1 rows remain.
    const present = new Set((await this.store.metadata()).keys());
    let copied = 0;
    let failed = 0;
    for (const obj of legacy) {
      if (present.has(String(obj.id))) continue;
      try {
        const entry: KnowledgeEntry = {
          ...fromObject(obj),
          scope: 'global',
          scopeId: undefined,
          // V1 called it `project`, and it always meant the directory.
          workingDirectory: optionalText(strProp(obj, 'project')),
        };
        await this.store.upsertObject(toObject(entry));
        copied += 1;
      } catch (err) {
        failed += 1;
        console.warn(
          `[knowledge-base] could not migrate entry ${obj.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (copied === 0 && failed === 0) return;
    console.warn(
      `[knowledge-base] migrated ${copied} pre-scope entr${copied === 1 ? 'y' : 'ies'} as global` +
      `${failed > 0 ? `; ${failed} could not be read` : ''}.`,
    );
    for (const obj of legacy) {
      if (present.has(String(obj.id))) continue;
      await this.migrateRelations(String(obj.id));
    }
  }

  /** Carry one entry's history links into the scoped relation types. */
  private async migrateRelations(id: string): Promise<void> {
    const pairs: Array<[string, string]> = [
      [SUPERSEDES_RELATION_V1, SUPERSEDES_RELATION],
      [CONFLICTS_WITH_RELATION_V1, CONFLICTS_WITH_RELATION],
    ];
    for (const [from, to] of pairs) {
      try {
        const relations = await this.store.findRelations({
          relationType: from,
          sourceId: id,
          objectType: KNOWLEDGE_OBJECT_TYPE_V1,
        });
        for (const r of relations) {
          await this.store.addRelation({ ...r, id: randomUUID(), relation_type_name: to });
        }
      } catch {
        // History links are secondary; the claims themselves are already across.
        return;
      }
    }
  }

  // ---- reading -------------------------------------------------------------

  async get(id: string): Promise<KnowledgeEntry | null> {
    await this.ensureSchema();
    const obj = await this.store.getObject(id, KNOWLEDGE_OBJECT_TYPE);
    return obj ? fromObject(obj) : null;
  }

  /** What replaced an entry, what it replaced, and what it holds in conflict. */
  async relationsOf(id: string): Promise<{ supersededBy: string[]; supersedes: string[]; conflictsWith: string[] }> {
    await this.ensureSchema();
    const objectType = KNOWLEDGE_OBJECT_TYPE;
    const [incoming, outgoing, conflicts] = await Promise.all([
      this.store.findRelations({ relationType: SUPERSEDES_RELATION, targetId: id, objectType }),
      this.store.findRelations({ relationType: SUPERSEDES_RELATION, sourceId: id, objectType }),
      this.store.findRelations({ relationType: CONFLICTS_WITH_RELATION, sourceId: id, objectType }),
    ]);
    return {
      supersededBy: incoming.map((r) => r.source_object_instance_id),
      supersedes: outgoing.map((r) => r.target_object_instance_id),
      conflictsWith: conflicts.map((r) => r.target_object_instance_id),
    };
  }

  /** A bounded provenance walk: budgets or hidden nodes truncate; dangling targets end stored lineage, and cycles are reported separately. */
  async history(id: string, options: KnowledgeHistoryOptions = {}): Promise<KnowledgeHistory> {
    const asked = options.maxNodes ?? DEFAULT_HISTORY_NODES;
    const maxNodes = Number.isFinite(asked) ? Math.max(1, Math.min(MAX_HISTORY_NODES, Math.floor(asked))) : DEFAULT_HISTORY_NODES;
    const visible = scopeFilter(options);
    const result: KnowledgeHistory = {
      id, note: 'provenance, not valid-time history', nodes: [], edges: [], cycles: [],
      hidden: 0, missing: 0, maxNodes, truncated: false,
      counts: { examined: 0, expanded: 0, relations: 0, nodes: 0, edges: 0 },
    };
    const checked = new Map<string, KnowledgeEntry | null>();
    const read = async (entryId: string): Promise<KnowledgeEntry | null> => {
      if (checked.has(entryId)) return checked.get(entryId)!;
      if (checked.size >= maxNodes) { result.truncated = true; return null; }
      const entry = await this.get(entryId);
      checked.set(entryId, null);
      result.counts.examined++;
      if (!entry || !visible(entry)) {
        if (entry) { result.hidden++; result.truncated = true; }
        else result.missing++;
        return null;
      }
      checked.set(entryId, entry);
      const { id, version, status, updatedAt, type, topic, title } = entry;
      result.nodes.push({ id, version, status, updatedAt, type, topic, title, path: `${type}/${topic}` });
      return entry;
    };
    if (!await read(id)) throw new Error('Knowledge entry is unavailable in this session scope.');
    const queue = [id];
    const queued = new Set(queue);
    const seenRelations = new Set<string>();
    // Four incident directions; bound consumed rows per direction and across the walk.
    const relationBudget = 4 * maxNodes;
    for (let i = 0; i < queue.length; i++) {
      const rows = await this.historyRelations(queue[i], maxNodes + 1);
      result.counts.expanded++;
      for (const row of rows.rows) {
        if (seenRelations.has(row.id)) continue;
        if (seenRelations.size >= relationBudget) { result.truncated = true; break; }
        seenRelations.add(row.id);
        result.counts.relations++;
        const from = row.source_object_instance_id;
        const to = row.target_object_instance_id;
        const other = from === queue[i] ? to : from;
        if (!await read(other)) continue;
        result.edges.push({ id: row.id, from, to, relation: row.relation_type_name, properties: { ...row.properties } });
        if (row.relation_type_name === SUPERSEDES_RELATION && !queued.has(other)) {
          queued.add(other);
          queue.push(other);
        }
      }
      if (rows.truncated) result.truncated = true;
      if (seenRelations.size >= relationBudget) {
        if (i + 1 < queue.length) result.truncated = true;
        break;
      }
    }
    const outgoing = new Map<string, KnowledgeHistoryEdge[]>();
    for (const edge of result.edges) {
      if (edge.relation !== SUPERSEDES_RELATION) continue;
      const list = outgoing.get(edge.from) ?? [];
      list.push(edge);
      outgoing.set(edge.from, list);
    }
    const active = new Set<string>();
    const done = new Set<string>();
    const visit = (node: string): void => {
      active.add(node);
      for (const edge of outgoing.get(node) ?? []) {
        if (active.has(edge.to)) result.cycles.push(edge);
        else if (!done.has(edge.to)) visit(edge.to);
      }
      active.delete(node);
      done.add(node);
    };
    for (const node of result.nodes) if (!done.has(node.id)) visit(node.id);
    result.counts.nodes = result.nodes.length;
    result.counts.edges = result.edges.length;
    return result;
  }

  /** Stored incident rows, including incoming conflicts, with an overflow sentinel per direction. */
  private async historyRelations(id: string, limit: number): Promise<{ rows: StoreRelation[]; truncated: boolean }> {
    const groups = await Promise.all([SUPERSEDES_RELATION, CONFLICTS_WITH_RELATION].flatMap((relationType) =>
      [{ sourceId: id }, { targetId: id }].map((end) => this.store.findRelations({
        relationType, ...end, objectType: KNOWLEDGE_OBJECT_TYPE, limit,
      })),
    ));
    return { rows: groups.flatMap((rows) => rows.slice(0, limit - 1)), truncated: groups.some((rows) => rows.length >= limit) };
  }

  /**
   * Entries matching the metadata (exact, case-insensitive) and, when `text`
   * is given, ranked by meaning. Superseded entries stay out unless asked for.
   */
  async query(query: KnowledgeQuery): Promise<KnowledgeEntry[]> {
    await this.ensureSchema();
    // The owner browsing their own base is not spending an agent's context
    // window, so the tight default cap would only truncate their view.
    const limit = clampLimit(query.limit, query.includeAllScopes ? MAX_OWNER_QUERY_LIMIT : MAX_QUERY_LIMIT);
    const filter = metadataFilter(query);
    // A single scope is an equality the store can apply itself; "everything I
    // can see" is a disjunction it cannot, so that one is filtered here.
    if (query.scope) filter.scope = normaliseScope(query.scope);
    if (query.scopeId?.trim()) filter.scope_id = query.scopeId.trim();
    const scoped = scopeFilter(query);
    const shown = hidesActivity(query);
    const visible = (e: KnowledgeEntry) => scoped(e) && shown(e) && (!query.ownOnly || e.scope !== 'global');
    const statuses: KnowledgeStatus[] = query.includeSuperseded ? ['active', 'conflict', 'superseded'] : LIVE;

    if (query.text?.trim()) {
      const text = query.text.trim();
      if (this.canSearchByMeaning()) {
        try {
          return await this.similar(text, limit, query.minRelevance, (e) => matches(e, filter) && visible(e) && statuses.includes(e.status));
        } catch (err) {
          // A store without a working similarity search (an older engine, a
          // missing embedding model) still holds the entries: fall back to
          // word overlap so a question is never answered with nothing.
          this.similarityUnavailable = true;
          this.similarityFailureEpoch = this.store.connectionEpoch();
          console.warn(
            `[knowledge-base] semantic search unavailable, falling back to keyword matching: ` +
            `${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      const objects = await this.store.findObjects(KNOWLEDGE_OBJECT_TYPE, filter);
      return objects
        .map(fromObject)
        .filter((e) => visible(e) && statuses.includes(e.status))
        .map((e) => ({ e, score: wordOverlap(text, `${e.title}\n${e.content}`) }))
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score || byRecency(a.e, b.e))
        .slice(0, limit)
        .map(({ e }) => e);
    }

    // The reader's own knowledge with no other filter used to be a fetch of
    // every row; it is two equality reads.
    const objects = query.ownOnly && Object.keys(filter).length === 0
      ? await this.ownObjects(query.visibleTo)
      : await this.store.findObjects(KNOWLEDGE_OBJECT_TYPE, filter);
    return objects
      .map(fromObject)
      .filter((e) => visible(e) && statuses.includes(e.status))
      .sort(byRecency)
      .slice(0, limit);
  }

  /** The rows filed under the reader's own project and task. */
  private async ownObjects(visibleTo: ScopeVisibility | undefined): Promise<StoreObject[]> {
    const reads: Array<Promise<StoreObject[]>> = [];
    if (visibleTo?.projectId) reads.push(this.store.findObjects(KNOWLEDGE_OBJECT_TYPE, { scope: 'project', scope_id: visibleTo.projectId }));
    if (visibleTo?.taskId) reads.push(this.store.findObjects(KNOWLEDGE_OBJECT_TYPE, { scope: 'task', scope_id: visibleTo.taskId }));
    return (await Promise.all(reads)).flat();
  }

  /**
   * The entries nearest a question that `keep` accepts, with their relevance.
   * The store cannot filter by scope or type while it searches, so it is asked
   * for more than wanted; with a relevance floor, a search that found too few
   * looks wider (other projects' knowledge can crowd out the reader's) until
   * enough are found, the candidates fall below the floor, or the store has
   * no more. Without a floor it is one search, as before.
   */
  private async similar(
    text: string,
    limit: number,
    minRelevance: number | undefined,
    keep: (e: KnowledgeEntry) => boolean,
  ): Promise<KnowledgeEntry[]> {
    const scale = this.options.similarityScale ?? DEFAULT_SIMILARITY_SCALE;
    let fetch = Math.min(limit * SIMILARITY_OVERFETCH + SIMILARITY_OVERFETCH_FLOOR, MAX_QUERY_LIMIT * SIMILARITY_OVERFETCH);
    for (;;) {
      const candidates = (await this.store.findSimilar(KNOWLEDGE_EMBEDDING, text, fetch)).map((o) => withRelevance(o, scale));
      const kept = candidates.filter((e) => keep(e) && (minRelevance === undefined || e.relevance === undefined || e.relevance >= minRelevance));
      const farthest = candidates.at(-1)?.relevance;
      const done = minRelevance === undefined
        || kept.length >= limit
        || candidates.length < fetch
        || (farthest !== undefined && farthest < minRelevance)
        || fetch >= MAX_SIMILAR_FETCH;
      if (done) return kept.slice(0, limit);
      fetch = Math.min(fetch * 4, MAX_SIMILAR_FETCH);
    }
  }

  /**
   * Where every live entry is filed, without its text: from the metadata
   * cache, so consolidation lists the base without fetching it.
   */
  async liveMetadata(): Promise<EntryMetadata[]> {
    await this.ensureSchema();
    return [...(await this.store.metadata()).values()].filter((m) => LIVE.includes(m.status));
  }

  /**
   * The live entries nearest a text that `keep` accepts, in every scope, with
   * their relevance — what the near-duplicate sweep probes with. No cut-off
   * relative to the best hit: probing with an entry's own text puts the entry
   * itself first at ~1.0, and its neighbours must not be measured against it.
   */
  async neighbours(
    text: string,
    options: { limit: number; minRelevance: number; keep?: (e: KnowledgeEntry) => boolean },
  ): Promise<KnowledgeEntry[]> {
    await this.ensureSchema();
    const keep = options.keep ?? (() => true);
    return this.similar(text, options.limit, options.minRelevance, (e) => LIVE.includes(e.status) && keep(e));
  }

  /**
   * The live (type, subtype, topic) index — what is on file, at a glance.
   * Answered from the metadata cache: read from the engine once, then kept
   * current by this base's own writes.
   */
  async topics(scope: TopicScope = {}): Promise<KnowledgeTopic[]> {
    await this.ensureSchema();
    return topicIndex((await this.store.metadata()).values(), scope);
  }

  /**
   * The topic index from what is already in memory, without waiting on the
   * engine: undefined until the metadata has been read (`loadMetadata`) and
   * again after the store reconnected. For the system prompt, which is
   * composed synchronously.
   */
  cachedTopics(scope: TopicScope = {}): KnowledgeTopic[] | undefined {
    const rows = this.store.peek();
    return rows ? topicIndex(rows.values(), scope) : undefined;
  }

  /** Read what is on file into memory, if it is not there already. */
  async loadMetadata(): Promise<void> {
    await this.ensureSchema();
    await this.store.metadata();
  }

  /** Every unsettled conflict entry, oldest first — the list the user owes a decision on. */
  async pendingConflicts(options: { visibleTo?: ScopeVisibility } = {}): Promise<KnowledgeEntry[]> {
    await this.ensureSchema();
    const visible = scopeFilter(options);
    const objects = await this.store.findObjects(KNOWLEDGE_OBJECT_TYPE, { status: 'conflict' });
    return objects
      .map(fromObject)
      .filter(visible)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  }

  /**
   * How many live entries each scope holds — the shape of the base, for the
   * user's own view of it. Not scoped: it is all theirs.
   */
  async scopeSummary(): Promise<ScopeSummary[]> {
    await this.ensureSchema();
    const live = [...(await this.store.metadata()).values()].filter((e) => LIVE.includes(e.status));
    const index = new Map<string, ScopeSummary>();
    for (const entry of live) {
      const key = `${entry.scope}:${entry.scopeId ?? ''}`;
      const row = index.get(key) ?? {
        scope: entry.scope,
        scopeId: entry.scopeId,
        entries: 0,
        conflicts: 0,
        updatedAt: '',
      };
      row.entries += 1;
      if (entry.status === 'conflict') row.conflicts += 1;
      if (entry.updatedAt > row.updatedAt) row.updatedAt = entry.updatedAt;
      index.set(key, row);
    }
    return [...index.values()].sort(
      (a, b) => a.scope.localeCompare(b.scope) || (a.scopeId ?? '').localeCompare(b.scopeId ?? ''),
    );
  }

  /**
   * Remove one entry for good, history and all.
   *
   * Distinct from `retire`, which keeps the entry as superseded history and is
   * what an agent should do when a claim stops being true. This is for the
   * user deleting something that should never have been recorded.
   */
  async deleteEntry(id: string): Promise<boolean> {
    await this.ensureSchema();
    return this.store.deleteObject(id, KNOWLEDGE_OBJECT_TYPE);
  }

  /**
   * Delete every entry filed under these projects or tasks, for good.
   *
   * This is what deleting a task or a project means: its working knowledge
   * goes with it. Global knowledge is never touched — that is the point of
   * having recorded it globally.
   */
  async purgeScopes(targets: { projectIds?: string[]; taskIds?: string[] }): Promise<{ deleted: number }> {
    await this.ensureSchema();
    const ids = new Map<string, KnowledgeScope>();
    for (const id of targets.projectIds ?? []) ids.set(id, 'project');
    for (const id of targets.taskIds ?? []) ids.set(id, 'task');
    if (ids.size === 0) return { deleted: 0 };
    let deleted = 0;
    for (const [scopeId, scope] of ids) {
      const objects = await this.store.findObjects(KNOWLEDGE_OBJECT_TYPE, { scope, scope_id: scopeId });
      for (const obj of objects) {
        if (await this.store.deleteObject(String(obj.id), KNOWLEDGE_OBJECT_TYPE)) deleted += 1;
      }
    }
    return { deleted };
  }

  // ---- writing -------------------------------------------------------------

  /**
   * File an entry as given. The owner's API, the internal writers (activity
   * log, guidelines, merges) and the migration come in here; an agent's
   * kb_add goes through {@link addChecked}.
   */
  async add(input: NewKnowledgeEntry): Promise<KnowledgeEntry> {
    await this.ensureSchema();
    const now = nowIso();
    const entry: KnowledgeEntry = {
      id: randomUUID(),
      ...resolveScope(input.scope, input.scopeId),
      type: normaliseKey(input.type, 'type'),
      subtype: input.subtype?.trim() ? normaliseKey(input.subtype, 'subtype') : DEFAULT_SUBTYPE,
      topic: normaliseKey(input.topic, 'topic'),
      title: requireText(input.title, 'title'),
      content: requireText(input.content, 'content'),
      evidence: optionalText(input.evidence),
      confidence: normaliseConfidence(input.confidence),
      status: 'active',
      tags: normaliseTags(input.tags),
      origin: optionalText(input.origin),
      workingDirectory: optionalText(input.workingDirectory),
      version: 1,
      note: optionalText(input.note),
      createdAt: now,
      updatedAt: now,
    };
    await this.store.upsertObject(toObject(entry));
    return entry;
  }

  /**
   * An agent's write: the type must be one of KNOWLEDGE_TYPES (an obvious
   * variant is mapped), the content fits CLAIM_CONTENT_LIMIT, and a claim
   * the writer can see that already says nearly the same thing refuses it —
   * unless the writer names that entry and says how the new claim differs,
   * which is recorded on the new one. A record that close is named in a hint
   * instead. Entries close but not that close are named in the answer, and
   * so is an existing topic the new one nearly matches.
   *
   * Over half of the claims written in the two weeks to 2026-10-24 had an
   * older entry at relevance 0.85 or above, and nothing told the writer.
   */
  async addChecked(input: NewKnowledgeEntry, options: AgentWriteOptions = {}): Promise<AgentAddResult> {
    await this.ensureSchema();
    const resolved = resolveAgentType(input.type);
    const topic = normaliseKey(input.topic, 'topic');
    const title = requireText(input.title, 'title');
    const content = requireText(input.content, 'content');
    checkClaimContent(content);

    const near = await this.nearEntries(title, content, options.visibleTo);
    // A record is hidden from an untyped question, so the writer may never
    // have seen one this close: it is named in the answer, and only a claim
    // refuses. 11 refusals in the week to 2026-11-01 named a record.
    const close = near.filter((e) => e.relevance >= DUPLICATE_RELEVANCE);
    const duplicates = close.filter((e) => e.type !== RECORD_TYPE);
    const records = close.filter((e) => e.type === RECORD_TYPE);
    const named = new Set((options.distinctFrom?.ids ?? []).map((id) => id.trim()).filter(Boolean));
    const difference = options.distinctFrom?.difference?.trim() ?? '';
    const unnamed = duplicates.find((d) => !named.has(d.id));
    if (unnamed || (duplicates.length > 0 && difference.length < MIN_DIFFERENCE_CHARS)) {
      const duplicateOf = unnamed ?? duplicates[0];
      const why = !unnamed
        ? 'it was named as different, but without a sentence saying how'
        : named.size > 0 ? 'it is not among the entries named as different' : undefined;
      return {
        added: false,
        duplicateOf,
        reason: `${duplicateOf.path} ${duplicateOf.id} ("${duplicateOf.title}") already says nearly the same ` +
          `(relevance ${duplicateOf.relevance})${why ? `; ${why}` : ''}.`,
      };
    }
    const distinct = near.filter((e) => named.has(e.id));

    const hints: string[] = [];
    if (records.length > 0) hints.push(recordNeighbourHint(records, resolved.type));
    if (resolved.asked !== resolved.type) {
      hints.push(`Filed as type '${resolved.type}' (you passed '${resolved.asked}'); the types are ${KNOWLEDGE_TYPES.join(', ')}.`);
    }
    if (resolved.type !== RECORD_TYPE) {
      const hint = recordHint(title, content);
      if (hint) hints.push(hint);
    }
    const topicHint = await this.topicSuggestion(topic, options.visibleTo);
    if (topicHint) hints.push(topicHint);

    const entry = await this.add({
      ...input,
      type: resolved.type,
      subtype: DEFAULT_SUBTYPE,
      topic,
      title,
      content,
      tags: [
        ...(input.tags ?? []),
        ...(resolved.qualifier ? [resolved.qualifier] : []),
        ...distinct.map((e) => `distinct-from:${e.id}`),
      ],
      note: distinct.length > 0 && difference
        ? `Distinct from ${distinct.map((e) => `${e.id} ("${e.title}")`).join(', ')}: ${difference}`
        : input.note,
    });
    return { added: true, entry, related: near, hints };
  }

  /**
   * An agent's correction: {@link update}, with the type and size rules of
   * {@link addChecked} and the same advice. No duplicate probe: an update
   * replaces the entry it names.
   */
  async updateChecked(
    id: string,
    changes: KnowledgeEntryChanges,
    reason: string,
    origin?: string,
    options: Pick<AgentWriteOptions, 'visibleTo'> = {},
  ): Promise<{ entry: KnowledgeEntry; hints: string[] }> {
    await this.ensureSchema();
    const hints: string[] = [];
    const next: KnowledgeEntryChanges = { ...changes };
    if (changes.type !== undefined) {
      const resolved = resolveAgentType(changes.type);
      next.type = resolved.type;
      if (resolved.asked !== resolved.type) hints.push(`Filed as type '${resolved.type}' (you passed '${resolved.asked}').`);
    }
    if (changes.content !== undefined) checkClaimContent(changes.content);
    if (changes.topic !== undefined) {
      const topicHint = await this.topicSuggestion(normaliseKey(changes.topic, 'topic'), options.visibleTo);
      if (topicHint) hints.push(topicHint);
    }
    const entry = await this.update(id, next, reason, origin);
    if (entry.type !== RECORD_TYPE && (changes.title !== undefined || changes.content !== undefined)) {
      const hint = recordHint(entry.title, entry.content);
      if (hint) hints.push(hint);
    }
    return { entry, hints };
  }

  /**
   * Live entries the writer can see that read like this one, closest first,
   * down to RELATED_RELEVANCE. Nothing when the store cannot search by
   * meaning: a write is never refused for want of a probe.
   */
  private async nearEntries(title: string, content: string, visibleTo: ScopeVisibility | undefined): Promise<RelatedEntry[]> {
    if (!this.canSearchByMeaning()) return [];
    const visible = scopeFilter({ visibleTo });
    const keep = (e: KnowledgeEntry) => visible(e) && LIVE.includes(e.status) && !INTERNAL_TYPES.has(e.type);
    const probe = `${title}\n${content}`.slice(0, DUPLICATE_PROBE_CHARS);
    try {
      const found = await this.similar(probe, DUPLICATE_PROBE_LIMIT, RELATED_RELEVANCE, keep);
      return found
        .filter((e) => e.relevance !== undefined && e.relevance >= RELATED_RELEVANCE)
        .map((e) => ({ id: e.id, title: e.title, path: `${e.type}/${e.topic}`, type: e.type, relevance: e.relevance! }));
    } catch {
      return [];
    }
  }

  /** "Did you mean `strix-llama.cpp` (27 entries)?" for a topic new to the writer that nearly matches one on file. */
  private async topicSuggestion(topic: string, visibleTo: ScopeVisibility | undefined): Promise<string | undefined> {
    let known: KnowledgeTopic[];
    try {
      // From the metadata cache: no engine call once it is loaded.
      known = await this.topics({ visibleTo });
    } catch {
      return undefined;
    }
    const counts = new Map<string, number>();
    for (const t of known) counts.set(t.topic, (counts.get(t.topic) ?? 0) + t.count);
    if (counts.has(topic)) return undefined;
    const close = similarTopics(topic, [...counts].map(([name, count]) => ({ topic: name, count })));
    if (close.length === 0) return undefined;
    const names = close.map((c) => `\`${c.topic}\` (${c.count} entr${c.count === 1 ? 'y' : 'ies'})`).join(' or ');
    return `Topic '${topic}' is new; did you mean ${names}? If so, re-file this entry with kb_update (topic).`;
  }

  /**
   * A correction or refinement: a new version replaces the entry, which is
   * kept as superseded history. Updating a conflict entry settles it — the
   * new version is active unless the caller says otherwise.
   */
  async update(id: string, changes: KnowledgeEntryChanges, reason: string, origin?: string): Promise<KnowledgeEntry> {
    await this.ensureSchema();
    const old = await this.get(id);
    if (!old) throw new Error(`No knowledge entry with id ${id}.`);
    if (old.status === 'superseded') {
      throw new Error(
        `Entry ${id} is superseded${old.supersededBy ? ` by ${old.supersededBy}` : ''}; update the current version instead.`,
      );
    }
    const now = nowIso();
    const next: KnowledgeEntry = {
      ...old,
      id: randomUUID(),
      type: changes.type !== undefined ? normaliseKey(changes.type, 'type') : old.type,
      subtype: changes.subtype !== undefined ? normaliseKey(changes.subtype, 'subtype') : old.subtype,
      topic: changes.topic !== undefined ? normaliseKey(changes.topic, 'topic') : old.topic,
      // Re-filing an entry into another scope is a curation act, so it goes
      // through the same versioning as any other correction.
      ...(changes.scope !== undefined
        ? resolveScope(changes.scope, changes.scopeId)
        : { scope: old.scope, scopeId: old.scopeId }),
      title: changes.title !== undefined ? requireText(changes.title, 'title') : old.title,
      content: changes.content !== undefined ? requireText(changes.content, 'content') : old.content,
      evidence: changes.evidence !== undefined ? optionalText(changes.evidence) : old.evidence,
      confidence: changes.confidence !== undefined ? normaliseConfidence(changes.confidence) : old.confidence,
      tags: changes.tags !== undefined ? normaliseTags(changes.tags) : old.tags,
      status: 'active',
      conflictNote: undefined,
      origin: optionalText(origin) ?? old.origin,
      version: old.version + 1,
      supersededBy: undefined,
      note: undefined,
      updatedAt: now,
    };
    await this.store.upsertObject(toObject(next));
    await this.supersede(old, next.id, requireText(reason, 'reason'));
    return next;
  }

  /** Take an entry out of circulation with no replacement. */
  async retire(id: string, reason: string): Promise<KnowledgeEntry> {
    await this.ensureSchema();
    const entry = await this.get(id);
    if (!entry) throw new Error(`No knowledge entry with id ${id}.`);
    if (entry.status === 'superseded') return entry;
    const retired: KnowledgeEntry = {
      ...entry,
      status: 'superseded',
      note: `Retired: ${requireText(reason, 'reason')}`,
      updatedAt: nowIso(),
    };
    await this.store.upsertObject(toObject(retired));
    await this.retireSkillFiles(entry);
    return retired;
  }

  // ---- curation -------------------------------------------------------------

  /**
   * Where consolidation should look: every type/topic with more than
   * one live entry, plus pairs of live entries that read alike although filed
   * under different topics (the same fact recorded twice under two names).
   *
   * Grouping needs only where entries are filed, so it works from the
   * metadata and reads in full only the entries it returns or probes with.
   * It used to fetch every row of the base, text and history included: 36 MB
   * per call by October 2026.
   */
  async findConflictCandidates(
    scope: { type?: string; subtype?: string; topic?: string; scope?: KnowledgeScope; visibleTo?: ScopeVisibility } = {},
  ): Promise<ConflictCandidates> {
    await this.ensureSchema();
    const filter = metadataFilter(scope);
    const wanted = scope.scope ? normaliseScope(scope.scope) : undefined;
    const visible = scopeFilter(scope);
    // Consolidation is for claims: never the activity log or guidelines, unless asked by type.
    const claims = hidesActivity({ type: scope.type });
    const live = (await this.liveMetadata())
      .filter((m) => matches(m, filter) && (!wanted || m.scope === wanted) && visible(m) && claims(m))
      .sort(byRecency);

    // Most recently written first: `live` is in that order, and so is a Map's.
    const grouped = new Map<string, EntryMetadata[]>();
    for (const m of live) {
      const key = `${m.type}/${m.topic}`;
      grouped.set(key, [...(grouped.get(key) ?? []), m]);
    }
    const multiple = [...grouped.values()].filter((members) => members.length > 1);
    const groups: ConflictGroup[] = [];
    for (const members of multiple.slice(0, MAX_CONFLICT_GROUPS)) {
      const entries = await this.loadLive(members.map((m) => m.id));
      if (entries.length > 1) groups.push({ type: members[0].type, subtype: members[0].subtype, topic: members[0].topic, entries });
    }

    const byId = new Map(live.map((m) => [m.id, m]));
    const seenPairs = new Set<string>();
    const nearDuplicates: NearDuplicate[] = [];
    for (const m of live.slice(0, MAX_DUPLICATE_SCAN)) {
      const e = await this.get(m.id);
      if (!e || !LIVE.includes(e.status)) continue;
      let neighbours: StoreObject[];
      try {
        neighbours = await this.store.findSimilar(
          KNOWLEDGE_EMBEDDING,
          e.title + '\n' + e.content,
          NEAR_DUPLICATE_NEIGHBOURS + SIMILARITY_OVERFETCH_FLOOR,
        );
      } catch {
        break; // a store without working embeddings still yields the metadata groups
      }
      let taken = 0;
      for (const n of neighbours) {
        if (taken >= NEAR_DUPLICATE_NEIGHBOURS) break;
        const other = byId.get(String(n.id));
        if (!other || other.id === e.id || other.type !== e.type) continue; // byId holds live entries in scope only
        taken += 1;
        if (other.type === e.type && other.topic === e.topic) continue; // already a group
        const pair = [e.id, other.id].sort().join('|');
        if (seenPairs.has(pair)) continue;
        seenPairs.add(pair);
        nearDuplicates.push({ a: e, b: fromObject(n) });
      }
    }
    const omittedGroups = Math.max(0, multiple.length - MAX_CONFLICT_GROUPS);
    return { groups, nearDuplicates, examined: live.length, ...(omittedGroups > 0 ? { omittedGroups } : {}) };
  }

  /** The entries with these ids that are still live, in that order. */
  private async loadLive(ids: string[]): Promise<KnowledgeEntry[]> {
    const out: KnowledgeEntry[] = [];
    for (const id of ids) {
      const e = await this.get(id);
      if (e && LIVE.includes(e.status)) out.push(e);
    }
    return out;
  }

  /** One entry is right: it stays (active), the others are superseded by it. */
  async resolve(input: ResolveInput): Promise<KnowledgeEntry> {
    await this.ensureSchema();
    const winner = await this.get(input.winnerId);
    if (!winner) throw new Error(`No knowledge entry with id ${input.winnerId}.`);
    const reason = requireText(input.reason, 'reason');
    for (const loserId of input.loserIds) {
      if (loserId === winner.id) continue;
      const loser = await this.get(loserId);
      if (!loser) throw new Error(`No knowledge entry with id ${loserId}.`);
      await this.supersede(loser, winner.id, reason);
    }
    if (winner.status !== 'active') {
      const settled: KnowledgeEntry = {
        ...winner,
        status: 'active',
        conflictNote: undefined,
        note: `Resolved: ${reason}`,
        origin: optionalText(input.origin) ?? winner.origin,
        updatedAt: nowIso(),
      };
      await this.store.upsertObject(toObject(settled));
      return settled;
    }
    return winner;
  }

  /** Several entries say the same thing: one new entry replaces them all. */
  async merge(input: MergeInput): Promise<KnowledgeEntry> {
    await this.ensureSchema();
    const sources = await this.loadAll(input.ids);
    const merged = await this.add({
      type: sources[0].type,
      subtype: sources[0].subtype,
      topic: sources[0].topic,
      title: input.title,
      content: input.content,
      evidence: input.evidence ?? joinEvidence(sources),
      confidence: input.confidence ?? strongestConfidence(sources),
      tags: input.tags ?? union(sources.map((s) => s.tags)),
      origin: input.origin,
      scope: sources[0].scope,
      scopeId: sources[0].scopeId,
      workingDirectory: sources.find((s) => s.workingDirectory)?.workingDirectory,
    });
    const versioned: KnowledgeEntry = { ...merged, version: Math.max(...sources.map((s) => s.version)) + 1 };
    await this.store.upsertObject(toObject(versioned));
    const reason = requireText(input.reason, 'reason');
    for (const s of sources) await this.supersede(s, versioned.id, reason);
    return versioned;
  }

  /**
   * The entries disagree and the evidence does not settle it: one consolidated
   * entry replaces them, carries both positions, and is flagged for the user.
   */
  async flagConflict(input: FlagConflictInput): Promise<KnowledgeEntry> {
    await this.ensureSchema();
    const sources = await this.loadAll(input.ids);
    const conflictNote = requireText(input.conflictNote, 'conflictNote');
    const created = await this.add({
      type: sources[0].type,
      subtype: sources[0].subtype,
      topic: sources[0].topic,
      title: input.title,
      content: input.content,
      evidence: joinEvidence(sources),
      confidence: 'unverified',
      tags: union(sources.map((s) => s.tags)),
      origin: input.origin,
      scope: sources[0].scope,
      scopeId: sources[0].scopeId,
      workingDirectory: sources.find((s) => s.workingDirectory)?.workingDirectory,
    });
    const flagged: KnowledgeEntry = {
      ...created,
      status: 'conflict',
      conflictNote,
      version: Math.max(...sources.map((s) => s.version)) + 1,
    };
    await this.store.upsertObject(toObject(flagged));
    for (const s of sources) {
      await this.supersede(s, flagged.id, 'Consolidated into a conflict entry pending a decision.');
      await this.store.addRelation({
        id: randomUUID(),
        relation_type_name: CONFLICTS_WITH_RELATION,
        source_object_instance_id: flagged.id,
        target_object_instance_id: s.id,
        properties: { note: s.title },
      });
    }
    return flagged;
  }

  // ---- internals ------------------------------------------------------------

  /**
   * Entries in different scopes are not duplicates of each other, however
   * alike they read: one is true everywhere and the other only inside a
   * project. Consolidating across scopes would either leak the narrow one or
   * hide the broad one, so it is refused.
   */
  private async loadAll(ids: string[]): Promise<KnowledgeEntry[]> {
    const unique = [...new Set(ids)];
    if (unique.length < 2) throw new Error('At least two distinct entry ids are needed.');
    const entries: KnowledgeEntry[] = [];
    for (const id of unique) {
      const e = await this.get(id);
      if (!e) throw new Error(`No knowledge entry with id ${id}.`);
      if (e.status === 'superseded') throw new Error(`Entry ${id} is already superseded.`);
      const first = entries[0];
      if (first && (first.scope !== e.scope || first.scopeId !== e.scopeId)) {
        throw new Error(
          `Entries ${first.id} (${describeScope(first)}) and ${id} (${describeScope(e)}) are in different scopes, ` +
          'so they are not duplicates of each other. Re-file one with kb_update first if they really are the same claim.',
        );
      }
      entries.push(e);
    }
    return entries;
  }

  private async retireSkillFiles(entry: KnowledgeEntry, replacement?: KnowledgeEntry | null): Promise<void> {
    if (entry.type !== SKILL_TYPE) return;
    const kept = new Set(replacement?.type === SKILL_TYPE ? skillMetadata(replacement.tags).files.map((f) => f.id) : []);
    for (const ref of skillMetadata(entry.tags).files) {
      if (kept.has(ref.id)) continue;
      const file = await this.get(ref.id);
      if (file?.type === SKILL_FILE_TYPE && file.scope === entry.scope && file.scopeId === entry.scopeId) {
        await this.retire(file.id, `Owning skill ${entry.id} is no longer current.`);
      }
    }
  }

  private async supersede(old: KnowledgeEntry, byId: string, reason: string): Promise<void> {
    const retired: KnowledgeEntry = {
      ...old,
      status: 'superseded',
      supersededBy: byId,
      updatedAt: nowIso(),
    };
    await this.store.upsertObject(toObject(retired));
    await this.retireSkillFiles(old, await this.get(byId));
    await this.store.addRelation({
      id: randomUUID(),
      relation_type_name: SUPERSEDES_RELATION,
      source_object_instance_id: byId,
      target_object_instance_id: old.id,
      properties: { reason },
    });
  }
}

// ---- the topic index --------------------------------------------------------------

type TopicScope = {
  type?: string;
  subtype?: string;
  scope?: KnowledgeScope;
  scopeId?: string;
  visibleTo?: ScopeVisibility;
  includeAllScopes?: boolean;
};

function topicIndex(rows: Iterable<EntryMetadata>, scope: TopicScope): KnowledgeTopic[] {
  const filter = metadataFilter(scope);
  const wantScope = scope.scope ? normaliseScope(scope.scope) : undefined;
  const wantScopeId = scope.scopeId?.trim() || undefined;
  const visible = scopeFilter(scope);
  const shown = hidesActivity(scope);
  const index = new Map<string, KnowledgeTopic>();
  for (const m of rows) {
    if (!LIVE.includes(m.status)) continue;
    if ((filter.type && m.type !== filter.type) || (filter.subtype && m.subtype !== filter.subtype)) continue;
    if ((wantScope && m.scope !== wantScope) || (wantScopeId && m.scopeId !== wantScopeId)) continue;
    const e = metadataAsEntry(m);
    if (!visible(e) || !shown(e)) continue;
    const key = `${m.type}/${m.subtype}/${m.topic}`;
    const t = index.get(key) ?? { type: m.type, subtype: m.subtype, topic: m.topic, count: 0, own: 0, conflicts: 0, updatedAt: '' };
    t.count += 1;
    if (m.scope !== 'global') t.own = (t.own ?? 0) + 1;
    if (m.status === 'conflict') t.conflicts += 1;
    if (m.updatedAt > t.updatedAt) t.updatedAt = m.updatedAt;
    index.set(key, t);
  }
  return [...index.values()].sort((a, b) =>
    a.type.localeCompare(b.type) || a.subtype.localeCompare(b.subtype) || a.topic.localeCompare(b.topic),
  );
}

/** What the metadata cache keeps of a stored row. */
function entryMetadata(obj: StoreObject): EntryMetadata {
  const e = fromObject(obj);
  return { id: e.id, type: e.type, subtype: e.subtype, topic: e.topic, scope: e.scope, scopeId: e.scopeId, status: e.status, updatedAt: e.updatedAt };
}

/** A metadata row seen through the entry predicates, which read only its fields. */
function metadataAsEntry(m: EntryMetadata): KnowledgeEntry {
  return { ...m, title: '', content: '', confidence: 'unverified', tags: [], version: 1, createdAt: m.updatedAt };
}

// ---- mapping ------------------------------------------------------------------

function toObject(entry: KnowledgeEntry): StoreObject {
  return {
    id: entry.id,
    object_type_name: KNOWLEDGE_OBJECT_TYPE,
    properties: {
      type: entry.type,
      subtype: entry.subtype,
      topic: entry.topic,
      title: entry.title,
      content: entry.content,
      search_text: entry.status === 'superseded' || entry.type === SKILL_FILE_TYPE ? SUPERSEDED_SEARCH_TEXT
        : entry.type === SKILL_TYPE ? skillSearchText(entry.title, entry.tags) : `${entry.title}\n${entry.content}`,
      evidence: entry.evidence ?? null,
      confidence: entry.confidence,
      status: entry.status,
      conflict_note: entry.conflictNote ?? null,
      tags: entry.tags.length ? entry.tags.join(',') : null,
      origin: entry.origin ?? null,
      scope: entry.scope,
      scope_id: entry.scopeId ?? null,
      working_directory: entry.workingDirectory ?? null,
      version: entry.version,
      superseded_by: entry.supersededBy ?? null,
      note: entry.note ?? null,
      created_at: entry.createdAt,
      updated_at: entry.updatedAt,
    },
  };
}

/** An entry from a similarity search, with how relevant the engine found it. */
function withRelevance(obj: StoreObject, scale: number): KnowledgeEntry {
  const entry = fromObject(obj);
  const distance = Number(obj.properties?._similarity_score);
  if (Number.isFinite(distance)) entry.relevance = Math.round(Math.max(0, Math.min(1, 1 - distance / scale)) * 100) / 100;
  return entry;
}

export function fromObject(obj: StoreObject): KnowledgeEntry {
  const p = obj.properties ?? {};
  const s = (k: string): string | undefined => {
    const v = p[k];
    return typeof v === 'string' && v.length > 0 ? v : undefined;
  };
  return {
    id: String(obj.id),
    type: s('type') ?? '',
    subtype: s('subtype') ?? '',
    topic: s('topic') ?? '',
    title: s('title') ?? '',
    content: s('content') ?? '',
    evidence: s('evidence'),
    confidence: normaliseConfidence(s('confidence')),
    status: normaliseStatus(s('status')),
    conflictNote: s('conflict_note'),
    tags: normaliseTags(s('tags')?.split(',')),
    origin: s('origin'),
    // A row from the pre-scope schema has neither column; it was global.
    scope: normaliseStoredScope(s('scope')),
    scopeId: s('scope_id'),
    workingDirectory: s('working_directory') ?? s('project'),
    version: Number(p.version ?? 1) || 1,
    supersededBy: s('superseded_by'),
    note: s('note'),
    createdAt: s('created_at') ?? '',
    updatedAt: s('updated_at') ?? '',
  };
}

// ---- helpers ------------------------------------------------------------------

function nowIso(): string {
  return new Date().toISOString();
}

/** Metadata keys are matched exactly, so they are stored in one canonical form. */
export function normaliseKey(value: string | undefined, field: string): string {
  const key = (value ?? '').trim().toLowerCase().replace(/\s+/g, '-');
  if (!key) throw new Error(`\`${field}\` is required.`);
  return key;
}

function requireText(value: string | undefined, field: string): string {
  const text = (value ?? '').trim();
  if (!text) throw new Error(`\`${field}\` is required.`);
  return text;
}

function optionalText(value: string | undefined): string | undefined {
  const text = (value ?? '').trim();
  return text ? text : undefined;
}

function normaliseConfidence(value: string | undefined): KnowledgeConfidence {
  const v = (value ?? '').trim().toLowerCase();
  return (CONFIDENCES as string[]).includes(v) ? (v as KnowledgeConfidence) : 'unverified';
}

function normaliseStatus(value: string | undefined): KnowledgeStatus {
  const v = (value ?? '').trim().toLowerCase();
  return v === 'superseded' || v === 'conflict' ? v : 'active';
}

function normaliseTags(tags: string[] | undefined): string[] {
  const out = new Set<string>();
  for (const t of tags ?? []) {
    const tag = t.trim().toLowerCase();
    if (tag) out.add(tag);
  }
  return [...out];
}

function clampLimit(limit: number | undefined, max: number = MAX_QUERY_LIMIT): number {
  if (!limit || !Number.isFinite(limit) || limit < 1) return DEFAULT_QUERY_LIMIT;
  return Math.min(Math.floor(limit), max);
}

/** Validate a write's scope: `project` and `task` must name what they scope to. */
export function resolveScope(
  scope: KnowledgeScope | undefined,
  scopeId: string | undefined,
): { scope: KnowledgeScope; scopeId?: string } {
  const value = scope ? normaliseScope(scope) : 'global';
  if (value === 'global') return { scope: 'global', scopeId: undefined };
  const id = (scopeId ?? '').trim();
  if (!id) throw new Error(`\`scopeId\` is required for ${value} scope — which ${value} does this apply to?`);
  return { scope: value, scopeId: id };
}

function normaliseScope(value: string): KnowledgeScope {
  const v = value.trim().toLowerCase();
  if (!(SCOPES as string[]).includes(v)) {
    throw new Error(`\`scope\` must be one of ${SCOPES.join(', ')} (got '${value}').`);
  }
  return v as KnowledgeScope;
}

function normaliseStoredScope(value: string | undefined): KnowledgeScope {
  const v = (value ?? '').trim().toLowerCase();
  return (SCOPES as string[]).includes(v) ? (v as KnowledgeScope) : 'global';
}

/**
 * What a reader may see: global knowledge always, plus the project and task it
 * is working in. A reader outside any session (a test, a direct tool call)
 * sees global alone rather than everything — narrow is the safe default when
 * the caller could not say where it stands.
 */
export function scopeFilter(query: {
  visibleTo?: ScopeVisibility;
  includeAllScopes?: boolean;
}): (entry: Pick<KnowledgeEntry, 'scope' | 'scopeId'>) => boolean {
  if (query.includeAllScopes) return () => true;
  const projectId = query.visibleTo?.projectId;
  const taskId = query.visibleTo?.taskId;
  return (entry) => {
    if (entry.scope === 'global') return true;
    if (entry.scope === 'project') return !!projectId && entry.scopeId === projectId;
    return !!taskId && entry.scopeId === taskId;
  };
}

function describeScope(entry: KnowledgeEntry): string {
  return entry.scopeId ? `${entry.scope} ${entry.scopeId}` : entry.scope;
}

/** What a writer is told when records on file read nearly like its new entry; records never refuse a write. */
function recordNeighbourHint(records: RelatedEntry[], type: string): string {
  const named = records.map((r) => `\`${r.id}\`, "${r.title}"`).join('; ');
  const which = records.length === 1 ? `A record on file (${named}) measured` : `Records on file (${named}) measured`;
  return type === RECORD_TYPE
    ? `${which} something close; both are kept. If this one repeats that run rather than measuring a new one, kb_retire one of them.`
    : `${which} something close; a record is one run's result. If this is a standing claim, say in the content what ` +
      'changed or what makes it general.';
}

function strProp(obj: StoreObject, key: string): string | undefined {
  const v = obj.properties?.[key];
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function metadataFilter(scope: { type?: string; subtype?: string; topic?: string }): Record<string, string> {
  const filter: Record<string, string> = {};
  if (scope.type?.trim()) filter.type = normaliseKey(scope.type, 'type');
  if (scope.subtype?.trim()) filter.subtype = normaliseKey(scope.subtype, 'subtype');
  if (scope.topic?.trim()) filter.topic = normaliseKey(scope.topic, 'topic');
  return filter;
}

/** The filter is in the store's property names; the one an entry spells differently is mapped. */
function matches(entry: Pick<KnowledgeEntry, 'type' | 'subtype' | 'topic' | 'scopeId'>, filter: Record<string, string>): boolean {
  const fields = entry as unknown as Record<string, unknown>;
  return Object.entries(filter).every(([k, v]) => fields[k === 'scope_id' ? 'scopeId' : k] === v);
}

/** A SQL-style predicate for the vector store: `type = 'x' AND status IN ('a','b')`. */
export function filterCondition(filter: Record<string, string | string[]>): string {
  const quote = (v: string) => `'${v.replace(/'/g, "''")}'`;
  const clauses = Object.entries(filter).map(([k, v]) =>
    Array.isArray(v) ? `${k} IN (${v.map(quote).join(',')})` : `${k} = ${quote(v)}`,
  );
  return clauses.join(' AND ');
}

/** Fraction of the query's words (3+ letters) that appear in the text. */
function wordOverlap(query: string, text: string): number {
  const words = new Set(query.toLowerCase().split(/[^a-z0-9_.]+/).filter((w) => w.length >= 3));
  if (words.size === 0) return 0;
  const haystack = text.toLowerCase();
  let hits = 0;
  for (const w of words) if (haystack.includes(w)) hits += 1;
  return hits / words.size;
}

function byRecency(a: Pick<KnowledgeEntry, 'updatedAt'>, b: Pick<KnowledgeEntry, 'updatedAt'>): number {
  return b.updatedAt.localeCompare(a.updatedAt);
}

function joinEvidence(sources: KnowledgeEntry[]): string | undefined {
  const parts = sources.filter((s) => s.evidence).map((s) => `[${s.title}] ${s.evidence}`);
  return parts.length ? parts.join('\n') : undefined;
}

function strongestConfidence(sources: KnowledgeEntry[]): KnowledgeConfidence {
  for (const c of CONFIDENCES) if (sources.some((s) => s.confidence === c)) return c;
  return 'unverified';
}

function union(lists: string[][]): string[] {
  return [...new Set(lists.flat())];
}
