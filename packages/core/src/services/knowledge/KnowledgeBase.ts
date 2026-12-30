/**
 * The knowledge base proper: entries filed by type / subtype / topic, versioned
 * by supersession, searchable by metadata and by meaning, with the curation
 * operations the consolidation workflow needs — resolve one claim over
 * another, merge duplicates, or record an unsettled conflict as one flagged
 * entry. Everything durable lives in the store; this class only knows the
 * schema and the rules.
 */
import { randomUUID } from 'node:crypto';

import { conflictError, invalidInput, notFoundError } from '../client-error.js';

import { MetadataCachingStore } from './MetadataCache.js';
import { SKILL_FILE_TYPE, SKILL_TYPE, skillMetadata, skillSearchText } from './skill-format.js';
import {
  checkClaimFields,
  DEFAULT_SUBTYPE,
  filingKey,
  INTERNAL_TYPES,
  KNOWLEDGE_TYPES,
  LIVE_STATUSES,
  NON_CLAIM_TYPES,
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
  StoreEmbeddingDef,
  StoreObject,
  StoreObjectTypeDef,
  StorePropertyDef,
  StoreRelation,
  StoreRelationTypeDef,
} from './types.js';

/**
 * The scoped schema. Grizabella creates an object type once and cannot add a
 * column to it later, so the schema that gave entries a scope is a type of
 * its own, `V2`; the names stay as they are, since a store holds them.
 */
export const KNOWLEDGE_OBJECT_TYPE = 'KnowledgeEntryV2';
export const KNOWLEDGE_EMBEDDING = 'KnowledgeEntryV2_search';
export const SUPERSEDES_RELATION = 'SUPERSEDES_V2';
export const CONFLICTS_WITH_RELATION = 'CONFLICTS_WITH_V2';
/** Grizabella's own default; changing it later invalidates every stored vector. */
export const DEFAULT_EMBEDDING_MODEL = 'huggingface/mixedbread-ai/mxbai-embed-large-v1';

/**
 * Calibrated for mxbai-embed-large-v1 on a base of a few thousand entries:
 * the best hit for a question the base can answer sits at relevance
 * 0.77–0.88, for an unrelated one (cooking, tax law, election statistics) at
 * 0.53–0.67; within an answer, hits past ~0.74 stop being about the subject.
 * The engine stores every vector at norm 17.42 and searches by squared L2, so
 * distance = 607 · (1 − cosine).
 */
export const DEFAULT_MIN_RELEVANCE = 0.74;
export const DEFAULT_SIMILARITY_SCALE = 607.15;

/**
 * Whether a read that did not name a type should skip the non-claim types
 * (the activity log, guidelines, records). The owner's view shows everything;
 * `includeRecords` lets records through with the claims.
 */
function hidesActivity(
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
const LIVE = LIVE_STATUSES;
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
 * Entries read by one provenance walk. A long-lived claim that has been merged
 * and corrected many times reaches a few dozen ancestors; 64 reads cover that
 * with headroom, and 128 is the hard ceiling. kb_get separately fits its
 * answers below the bridge's 40,000-character cap, since metadata and
 * relation reasons have no size bound.
 */
const DEFAULT_HISTORY_NODES = 64;
const MAX_HISTORY_NODES = 128;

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
 * reports. An older entry at 0.92 or above is almost always the same claim
 * written twice, and the write is refused; from 0.85 it is mostly another
 * measurement of the same campaign, and the write is accepted with the
 * neighbours named.
 */
const DUPLICATE_RELEVANCE = 0.92;
const RELATED_RELEVANCE = 0.85;
/**
 * The probe asks with the first 400 characters of title + content, the shape
 * the thresholds above were measured with; asked another way, the scores move
 * and the thresholds no longer mean what was measured.
 */
const DUPLICATE_PROBE_CHARS = 400;
const DUPLICATE_PROBE_LIMIT = 5;
/** An override's `difference` has to say something; "different" does not. */
const MIN_DIFFERENCE_CHARS = 20;

const textProperty = (name: string, extra: Partial<StorePropertyDef> = {}): StorePropertyDef => ({
  name,
  data_type: 'TEXT',
  is_nullable: true,
  ...extra,
});

const OBJECT_TYPE_DEFINITION: StoreObjectTypeDef = {
  name: KNOWLEDGE_OBJECT_TYPE,
  description: 'A claim the agents established, filed by type / subtype / topic.',
  properties: [
    textProperty('type', { is_nullable: false, is_indexed: true }),
    textProperty('subtype', { is_nullable: false, is_indexed: true }),
    textProperty('topic', { is_nullable: false, is_indexed: true }),
    textProperty('title', { is_nullable: false }),
    textProperty('content', { is_nullable: false }),
    textProperty('search_text', { is_nullable: false, description: 'title + content, what the embedding is built from' }),
    textProperty('evidence'),
    textProperty('confidence', { is_nullable: false }),
    textProperty('status', { is_nullable: false, is_indexed: true }),
    textProperty('conflict_note'),
    textProperty('tags'),
    textProperty('origin'),
    textProperty('scope', { is_nullable: false, is_indexed: true, description: "'global' | 'project' | 'task'" }),
    textProperty('scope_id', { is_indexed: true, description: 'project id or task id; empty for global' }),
    textProperty('working_directory', { description: 'where it was learned — provenance, not scope' }),
    { name: 'version', data_type: 'INTEGER', is_nullable: false },
    textProperty('superseded_by'),
    textProperty('note'),
    textProperty('created_at', { is_nullable: false }),
    textProperty('updated_at', { is_nullable: false }),
  ],
};

const RELATION_TYPE_DEFINITIONS: StoreRelationTypeDef[] = [
  {
    name: SUPERSEDES_RELATION,
    description: 'The source entry replaces the target entry.',
    source_object_type_names: [KNOWLEDGE_OBJECT_TYPE],
    target_object_type_names: [KNOWLEDGE_OBJECT_TYPE],
    properties: [textProperty('reason')],
  },
  {
    name: CONFLICTS_WITH_RELATION,
    description: 'The source (a consolidated conflict entry) carries the target as one unsettled position.',
    source_object_type_names: [KNOWLEDGE_OBJECT_TYPE],
    target_object_type_names: [KNOWLEDGE_OBJECT_TYPE],
    properties: [textProperty('note')],
  },
];

export interface KnowledgeBaseOptions {
  embeddingModel?: string;
  /** relevance = 1 − distance / this (see DEFAULT_SIMILARITY_SCALE). */
  similarityScale?: number;
}

/** The widest a relevance-gated search looks before giving up on finding more. */
const MAX_SIMILAR_FETCH = 800;
/** How long a failed semantic search keeps the base on keyword matching before it is tried again. */
const SIMILARITY_RETRY_MS = 5 * 60_000;
/**
 * Rows a keyword fallback reads per scope and status: it ranks by word
 * overlap, so it needs the text, and without a bound one question would
 * read every row of the base.
 */
const MAX_KEYWORD_SCAN = 1_000;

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

/** Searches by meaning that have failed since the last one that worked. */
export interface SearchFailure {
  /** Epoch ms of the first of them. */
  since: number;
  /** What the engine said to the latest. */
  message: string;
}

export class KnowledgeBase {
  private schemaReady: Promise<void> | null = null;
  /**
   * A failed semantic search falls back to keyword matching until the engine
   * connection changes or SIMILARITY_RETRY_MS have passed. A transient
   * failure (a timeout, a locked database) does not set it.
   */
  private similarityUnavailable = false;
  private similarityFailureEpoch: number | undefined;
  private similarityRetryAt = 0;
  /** Kept until a search works again; the flag above is lifted every few minutes to try one. */
  private searchFailure: (SearchFailure & { lastAt: number; transient: boolean }) | null = null;
  private searchProbe: Promise<void> | null = null;
  /** Creating an embedding definition the store turned out to lack; reset when it fails, so a later search tries again. */
  private embeddingRepair: Promise<boolean> | null = null;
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

  /**
   * Why searches by meaning fail, or null while they work. Timeouts count once they have gone on
   * for SIMILARITY_RETRY_MS. While there is a failure, asking also tries a search in the
   * background when one is due, so the answer clears without anybody querying the base.
   */
  searchHealth(): SearchFailure | null {
    const failure = this.searchFailure;
    if (!failure) return null;
    if (this.canSearchByMeaning()) void this.probeSearch();
    if (failure.transient && failure.lastAt - failure.since < SIMILARITY_RETRY_MS) return null;
    return { since: failure.since, message: failure.message };
  }

  /** Try one search by meaning now, whatever failed before. */
  probeSearch(): Promise<void> {
    this.searchProbe ??= this.findSimilar('knowledge base', 1)
      .then(() => { this.similarityUnavailable = false; }, (err: unknown) => this.similarityFailed(err))
      .finally(() => { this.searchProbe = null; });
    return this.searchProbe;
  }

  private canSearchByMeaning(): boolean {
    if (
      this.similarityUnavailable &&
      (this.store.connectionEpoch() !== this.similarityFailureEpoch || Date.now() >= this.similarityRetryAt)
    ) {
      this.similarityUnavailable = false;
    }
    return !this.similarityUnavailable;
  }

  /** A semantic search failed: this question falls back, and unless the failure was transient, so do the next ones for a while. */
  private similarityFailed(err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    const transient = isTransientStoreError(message);
    console.warn(
      `[knowledge-base] semantic search failed${transient ? '' : ', falling back to keyword matching for a while'}: ${message}`,
    );
    if (transient) return;
    this.similarityUnavailable = true;
    this.similarityFailureEpoch = this.store.connectionEpoch();
    this.similarityRetryAt = Date.now() + SIMILARITY_RETRY_MS;
  }

  /**
   * The store's nearest objects to a text. A store found to lack the
   * embedding definition (a first start that failed after creating the
   * object type) is given it, and asked once more.
   */
  private async findSimilar(text: string, limit: number): Promise<StoreObject[]> {
    try {
      const found = await this.askSimilar(text, limit);
      this.searchFailure = null;
      return found;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const now = Date.now();
      this.searchFailure = { since: this.searchFailure?.since ?? now, lastAt: now, message, transient: isTransientStoreError(message) };
      throw err;
    }
  }

  private async askSimilar(text: string, limit: number): Promise<StoreObject[]> {
    try {
      return await this.store.findSimilar(KNOWLEDGE_EMBEDDING, text, limit);
    } catch (err) {
      if (!isMissingEmbedding(err) || !(await this.repairEmbedding())) throw err;
      return this.store.findSimilar(KNOWLEDGE_EMBEDDING, text, limit);
    }
  }

  private repairEmbedding(): Promise<boolean> {
    this.embeddingRepair ??= this.store.createEmbeddingDefinition(this.embeddingDefinition()).then(
      () => {
        console.warn(
          `[knowledge-base] created the missing embedding definition ${KNOWLEDGE_EMBEDDING}; ` +
          'entries are searchable by meaning once they are written again.',
        );
        return true;
      },
      (err: unknown) => {
        this.embeddingRepair = null;
        console.warn(
          `[knowledge-base] could not create the embedding definition ${KNOWLEDGE_EMBEDDING}: ` +
          `${err instanceof Error ? err.message : String(err)}`,
        );
        return false;
      },
    );
    return this.embeddingRepair;
  }

  /**
   * Create what the schema lacks: the object type, the relation types and the
   * embedding definition. Each start checks the relation types again, so a
   * first start cut short after the object type is finished by the next one;
   * an embedding definition cannot be listed, so a missing one is created
   * when a search finds it missing.
   */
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
    const fresh = !types.includes(KNOWLEDGE_OBJECT_TYPE);
    if (fresh) await this.store.createObjectType(OBJECT_TYPE_DEFINITION);
    await this.ensureRelationTypes();
    if (fresh) await this.store.createEmbeddingDefinition(this.embeddingDefinition());
  }

  private async ensureRelationTypes(): Promise<void> {
    const known = await this.store.listRelationTypes?.().catch(() => undefined);
    for (const def of RELATION_TYPE_DEFINITIONS) {
      if (known?.includes(def.name)) continue;
      try {
        await this.store.createRelationType(def);
      } catch (err) {
        // Another process created it first, or the store could not list them.
        if (!/already exists/i.test(err instanceof Error ? err.message : String(err))) throw err;
      }
    }
  }

  private embeddingDefinition(): StoreEmbeddingDef {
    return {
      name: KNOWLEDGE_EMBEDDING,
      object_type_name: KNOWLEDGE_OBJECT_TYPE,
      source_property_name: 'search_text',
      embedding_model: this.options.embeddingModel ?? DEFAULT_EMBEDDING_MODEL,
      description: 'Semantic index over title + content.',
    };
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
    const inWindow = (e: KnowledgeEntry) => (!query.createdFrom || e.createdAt >= query.createdFrom)
      && (!query.createdTo || e.createdAt <= query.createdTo) && (!query.tag || e.tags.includes(query.tag));
    const visible = (e: KnowledgeEntry) => scoped(e) && shown(e) && (!query.ownOnly || e.scope !== 'global') && inWindow(e);
    const statuses: readonly KnowledgeStatus[] = query.includeSuperseded ? ['active', 'conflict', 'superseded'] : LIVE;

    if (query.text?.trim()) {
      const text = query.text.trim();
      if (this.canSearchByMeaning()) {
        try {
          return await this.similar(text, limit, query.minRelevance, (e) => matches(e, filter) && visible(e) && statuses.includes(e.status));
        } catch (err) {
          // A store without a working similarity search (an older engine, a
          // missing embedding model) still holds the entries: fall back to
          // word overlap so a question is never answered with nothing.
          this.similarityFailed(err);
        }
      }
      const objects = await this.keywordCandidates(query, filter, statuses);
      return objects
        .map(fromObject)
        .filter((e) => visible(e) && statuses.includes(e.status))
        .map((e) => ({ e, score: wordOverlap(text, `${e.title}\n${e.content}`) }))
        .filter(({ score }) => score > 0)
        .sort((a, b) => b.score - a.score || byRecency(a.e, b.e))
        .slice(0, limit)
        .map(({ e }) => e);
    }

    // The reader's own knowledge with no other filter is two equality reads,
    // not a fetch of every row.
    const objects = query.ownOnly && Object.keys(filter).length === 0
      ? await this.ownObjects(query.visibleTo)
      : await this.store.findObjects(KNOWLEDGE_OBJECT_TYPE, filter);
    return objects
      .map(fromObject)
      .filter((e) => visible(e) && statuses.includes(e.status))
      .sort(byRecency)
      .slice(0, limit);
  }

  /**
   * The rows a keyword fallback ranks: the statuses asked for, in the scopes
   * the reader can see (or the one the query names), at most MAX_KEYWORD_SCAN
   * per scope and status.
   */
  private async keywordCandidates(
    query: KnowledgeQuery,
    filter: Record<string, string>,
    statuses: readonly KnowledgeStatus[],
  ): Promise<StoreObject[]> {
    const wheres: Array<Record<string, string>> = [];
    if (filter.scope || filter.scope_id || query.includeAllScopes) {
      wheres.push({});
    } else {
      if (!query.ownOnly) wheres.push({ scope: 'global' });
      if (query.visibleTo?.projectId) wheres.push({ scope: 'project', scope_id: query.visibleTo.projectId });
      if (query.visibleTo?.taskId) wheres.push({ scope: 'task', scope_id: query.visibleTo.taskId });
    }
    const reads = wheres.flatMap((where) =>
      statuses.map((status) => this.store.findObjects(KNOWLEDGE_OBJECT_TYPE, { ...filter, ...where, status }, MAX_KEYWORD_SCAN)),
    );
    return (await Promise.all(reads)).flat();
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
      const candidates = (await this.findSimilar(text, fetch)).map((o) => withRelevance(o, scale));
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
   * File an entry as given. The owner's API and the internal writers
   * (activity log, guidelines, merges) come in here; an agent's kb_add goes
   * through {@link addChecked}.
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
   * so is an existing topic the new one nearly matches: without that, agents
   * file the same claim again and again without being told.
   */
  async addChecked(input: NewKnowledgeEntry, options: AgentWriteOptions = {}): Promise<AgentAddResult> {
    await this.ensureSchema();
    const resolved = resolveAgentType(input.type);
    const topic = normaliseKey(input.topic, 'topic');
    const title = requireText(input.title, 'title');
    const content = requireText(input.content, 'content');
    checkClaimFields({ title, content, evidence: input.evidence });

    const near = await this.nearEntries(title, content, options.visibleTo);
    // A record is hidden from an untyped question, so the writer may never
    // have seen one this close: it is named in the answer, and only a claim
    // refuses.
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
    checkClaimFields({ title: changes.title, content: changes.content, evidence: changes.evidence });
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

  /** "Did you mean `rocm-llama.cpp` (27 entries)?" for a topic new to the writer that nearly matches one on file. */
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
    if (!old) throw notFoundError(`No knowledge entry with id ${id}.`);
    if (old.status === 'superseded') {
      throw conflictError(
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
    if (!entry) throw notFoundError(`No knowledge entry with id ${id}.`);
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
   * metadata and reads in full only the entries it returns or probes with,
   * never every row of the base.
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
        neighbours = await this.findSimilar(e.title + '\n' + e.content, NEAR_DUPLICATE_NEIGHBOURS + SIMILARITY_OVERFETCH_FLOOR);
      } catch {
        break; // a store without working embeddings still yields the metadata groups
      }
      let taken = 0;
      for (const n of neighbours) {
        if (taken >= NEAR_DUPLICATE_NEIGHBOURS) break;
        const other = byId.get(String(n.id));
        if (!other || other.id === e.id || other.type !== e.type) continue; // byId holds live entries in scope only
        taken += 1;
        if (other.topic === e.topic) continue; // already a group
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

  /**
   * One entry is right: it stays (active), the others are superseded by it.
   * Everything is checked before anything is written: the winner and every
   * loser must be live, and a loser may only be replaced by a winner its
   * readers can see (a project's claim cannot supersede a global one, or
   * every other project would lose it).
   */
  async resolve(input: ResolveInput): Promise<KnowledgeEntry> {
    await this.ensureSchema();
    const winner = await this.get(input.winnerId);
    if (!winner) throw notFoundError(`No knowledge entry with id ${input.winnerId}.`);
    if (winner.status === 'superseded') {
      throw new Error(
        `Entry ${winner.id} is already superseded${winner.supersededBy ? ` by ${winner.supersededBy}` : ''}; ` +
        'resolve with the current version.',
      );
    }
    const reason = requireText(input.reason, 'reason');
    const losers: KnowledgeEntry[] = [];
    for (const loserId of new Set(input.loserIds)) {
      if (loserId === winner.id) continue;
      const loser = await this.get(loserId);
      if (!loser) throw notFoundError(`No knowledge entry with id ${loserId}.`);
      if (loser.status === 'superseded') throw new Error(`Entry ${loserId} is already superseded.`);
      if (!reachesReadersOf(winner, loser)) {
        throw new Error(
          `Entry ${loserId} (${scopeLabel(loser)}) is read where ${winner.id} (${scopeLabel(winner)}) is not, ` +
          'so it cannot be superseded by it: those readers would lose the claim. Pick a winner at least as widely ' +
          'visible, or re-file one of them with kb_update first.',
        );
      }
      losers.push(loser);
    }
    for (const loser of losers) await this.supersede(loser, winner.id, reason);
    if (winner.status === 'conflict') {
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
      if (!e) throw notFoundError(`No knowledge entry with id ${id}.`);
      if (e.status === 'superseded') throw new Error(`Entry ${id} is already superseded.`);
      const first = entries[0];
      if (first && (first.scope !== e.scope || first.scopeId !== e.scopeId)) {
        throw new Error(
          `Entries ${first.id} (${scopeLabel(first)}) and ${id} (${scopeLabel(e)}) are in different scopes, ` +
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
    // A row with no readable scope is treated as global, the widest reading.
    scope: normaliseStoredScope(s('scope')),
    scopeId: s('scope_id'),
    workingDirectory: s('working_directory'),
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
function normaliseKey(value: string | undefined, field: string): string {
  const key = filingKey(value ?? '');
  if (!key) throw invalidInput(`\`${field}\` is required.`);
  return key;
}

function requireText(value: string | undefined, field: string): string {
  const text = (value ?? '').trim();
  if (!text) throw invalidInput(`\`${field}\` is required.`);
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
  if (!id) throw invalidInput(`\`scopeId\` is required for ${value} scope — which ${value} does this apply to?`);
  return { scope: value, scopeId: id };
}

function normaliseScope(value: string): KnowledgeScope {
  const v = value.trim().toLowerCase();
  if (!(SCOPES as string[]).includes(v)) {
    throw invalidInput(`\`scope\` must be one of ${SCOPES.join(', ')} (got '${value}').`);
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

/** Where an entry is filed, for a person: `project my-rpg-engine`, `global` (`sep` ':' gives `project:my-rpg-engine`). */
export function scopeLabel(entry: Pick<KnowledgeEntry, 'scope' | 'scopeId'>, sep = ' '): string {
  return entry.scopeId ? `${entry.scope}${sep}${entry.scopeId}` : entry.scope;
}

/**
 * Whether every reader of `loser` can also read `winner`. A global winner
 * reaches everyone; a project's reaches that project and its tasks; a task's
 * reaches that task alone.
 */
function reachesReadersOf(winner: Pick<KnowledgeEntry, 'scope' | 'scopeId'>, loser: Pick<KnowledgeEntry, 'scope' | 'scopeId'>): boolean {
  if (winner.scope === 'global') return true;
  if (winner.scope === 'project') {
    if (loser.scope === 'project') return loser.scopeId === winner.scopeId;
    return loser.scope === 'task' && !!winner.scopeId && (loser.scopeId ?? '').startsWith(`${winner.scopeId}:`);
  }
  return loser.scope === 'task' && loser.scopeId === winner.scopeId;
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

/** A store error that says nothing about whether it can search: the next question should try again. */
function isTransientStoreError(message: string): boolean {
  return /timed? ?out|timeout|locked|busy|ECONNRESET|EPIPE|temporarily/i.test(message);
}

/** The store has no embedding definition by that name (Grizabella: "EmbeddingDefinition '<name>' not found"). */
function isMissingEmbedding(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err);
  return /EmbeddingDefinition\b.*\bnot found|unknown embedding/i.test(message);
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
